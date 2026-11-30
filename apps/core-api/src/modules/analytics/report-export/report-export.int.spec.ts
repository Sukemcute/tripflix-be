import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createDb, createPool } from '@tripflix/db';
import { InMemoryObjectStorage } from '@tripflix/storage';
import { migrateModule, startPostgres, type PostgresFixture } from '@tripflix/testing';
import type pg from 'pg';
import type { CoreEnv } from '../../../platform/env.js';
import { RequestExportUseCase } from './application/request-export.use-case.js';
import { RunExportUseCase } from './application/run-export.use-case.js';
import type { ExportLimits, ExportMetrics } from './application/ports.js';
import { EXPORT_LEASE_MS } from './domain/report-export.js';
import { DrizzleReportExportStore } from './infra/drizzle-report-export.store.js';
import { createExportSources } from './infra/export-sources.js';
import { ReportExportCleanupJob } from './jobs/report-export-cleanup.job.js';
import { ReportExportWorker } from './jobs/report-export.worker.js';

const noMetrics: ExportMetrics = { recordRequest: () => undefined, recordRun: () => undefined };
const limits: ExportLimits = { concurrency: 2, maxQueued: 500, maxActivePerUser: 5, isSyntheticEnabled: true };
const env = { APP_ROLE: 'api' } as CoreEnv;
const user = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

describe('Xuất báo cáo chạy nền trên PostgreSQL thật (TF123)', () => {
  let postgres: PostgresFixture | undefined;
  let pool: pg.Pool | undefined;
  let store: DrizzleReportExportStore;
  let storage: InMemoryObjectStorage;
  let requester: RequestExportUseCase;
  let worker: ReportExportWorker;

  beforeAll(async () => {
    postgres = await startPostgres();
    const url = postgres.buildModuleUrl('analytics');
    await migrateModule({
      url,
      module: 'analytics',
      migrationsFolder: fileURLToPath(new URL('../db/migrations', import.meta.url)),
    });
    // Đủ kết nối để 200 yêu cầu song song thật sự tranh nhau ở database.
    pool = createPool({ url, max: 20, applicationName: 'analytics-export-test' });
    const db = createDb(pool);
    store = new DrizzleReportExportStore(db);
    storage = new InMemoryObjectStorage({ keyPrefix: 'dev/test/' });
    requester = new RequestExportUseCase(store, limits, noMetrics);
    worker = new ReportExportWorker(env, limits, store, new RunExportUseCase(store, createExportSources(db), storage), noMetrics, null);
  });
  afterAll(async () => {
    await pool?.end();
    await postgres?.stop();
  });
  beforeEach(async () => {
    await pool!.query('truncate analytics.report_export_requests, analytics.report_exports, analytics.booking_funnel_events');
  });

  it('200 người xin cùng báo cáo cùng lúc: đúng 1 job, 200 dòng người xin', async () => {
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        requester.request(user(i), { kind: 'booking_funnel', from: '2026-11-01', to: '2026-11-29' }),
      ),
    );

    const jobs = await pool!.query('select count(*)::int as n from analytics.report_exports');
    const requests = await pool!.query('select count(*)::int as n from analytics.report_export_requests');
    expect(jobs.rows[0].n).toBe(1);
    expect(requests.rows[0].n).toBe(200);
    expect(new Set(results.map((r) => r.export.id)).size).toBe(1);
  });

  it('hai worker giành việc cùng lúc không lấy trùng job (SKIP LOCKED)', async () => {
    for (let rows = 1; rows <= 6; rows += 1) await requester.request(user(rows), { kind: 'synthetic', rows });

    const claimed = await Promise.all(Array.from({ length: 6 }, () => store.claimNext(EXPORT_LEASE_MS)));

    const ids = claimed.map((c) => c?.id);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(6);
    expect(await store.claimNext(EXPORT_LEASE_MS)).toBeNull();
  });

  it('lease hết hạn: worker khác nhận lại với mã mới, lệnh ghi của worker cũ bị bỏ qua', async () => {
    await requester.request(user(1), { kind: 'synthetic', rows: 10 });
    const stale = (await store.claimNext(EXPORT_LEASE_MS))!;
    await pool!.query(`update analytics.report_exports set lease_until = now() - interval '1 second' where id = $1`, [stale.id]);

    const fresh = (await store.claimNext(EXPORT_LEASE_MS))!;

    expect(fresh.id).toBe(stale.id);
    expect(fresh.attempts).toBe(2);
    expect(await store.heartbeat(stale.id, stale.leaseId, 5, EXPORT_LEASE_MS)).toBe(false);
    expect(await store.heartbeat(fresh.id, fresh.leaseId, 5, EXPORT_LEASE_MS)).toBe(true);
  });

  it('xuất phễu từ bảng thật theo keyset: đủ dòng trong khoảng, bỏ dòng ghi sau mốc snapshot', async () => {
    // 12.000 dòng trong khoảng, nhiều dòng trùng thời điểm để keyset phải dùng cả id; 1 dòng ngoài khoảng.
    await pool!.query(`
      insert into analytics.booking_funnel_events (id, stage, occurred_at, post_id, created_at)
      select gen_random_uuid(), 'view', timestamptz '2026-11-10 00:00:00+07' + (n / 7) * interval '1 second', 'post-' || n, now()
      from generate_series(1, 12000) as n`);
    await pool!.query(`
      insert into analytics.booking_funnel_events (id, stage, occurred_at, post_id) values
      (gen_random_uuid(), 'view', timestamptz '2026-12-05 00:00:00+07', 'outside')`);
    const { export: created } = await requester.request(user(1), { kind: 'booking_funnel', from: '2026-11-01', to: '2026-11-29' });
    // Ghi sau mốc snapshot: không được vào file.
    await pool!.query(`
      insert into analytics.booking_funnel_events (id, stage, occurred_at, post_id, created_at) values
      (gen_random_uuid(), 'click', timestamptz '2026-11-15 00:00:00+07', 'late', now() + interval '1 minute')`);

    await worker.process((await store.claimNext(EXPORT_LEASE_MS))!);

    const row = (await store.findForUser(created.id, user(1)))!;
    expect(row).toMatchObject({ status: 'succeeded', rowCount: 12_000 });
    const csv = gunzipSync(Buffer.from(storage.getStoredObjectForTest(row.fileKey!)!.body)).toString('utf8');
    const lines = csv.trimEnd().split('\r\n');
    expect(lines).toHaveLength(12_001);
    expect(new Set(lines.slice(1).map((l) => l.split(',')[2])).size).toBe(12_000);
    expect(csv).not.toContain('outside');
    expect(csv).not.toContain('late');
  });

  it('synthetic 50.000 dòng sinh trong Postgres, rồi dọn file khi hết hạn', async () => {
    const { export: created } = await requester.request(user(1), { kind: 'synthetic', rows: 50_000 });

    await worker.process((await store.claimNext(EXPORT_LEASE_MS))!);

    const row = (await store.findForUser(created.id, user(1)))!;
    expect(row.rowCount).toBe(50_000);
    expect(row.fileBytes).toBeGreaterThan(0);
    const cleanup = new ReportExportCleanupJob(env, store, storage);
    expect(await cleanup.runOnce(new Date(row.expiresAt!.getTime() + 1000))).toBe(1);
    expect((await store.findForUser(created.id, user(1)))!.status).toBe('expired');
    // Hết hạn thì thôi gộp: yêu cầu mới tạo job mới.
    expect((await requester.request(user(2), { kind: 'synthetic', rows: 50_000 })).isDeduplicated).toBe(false);
  });

  it('một người quá giới hạn: 429; job dùng chung vẫn gộp được', async () => {
    for (let rows = 1; rows <= 5; rows += 1) await requester.request(user(9), { kind: 'synthetic', rows });
    await expect(requester.request(user(9), { kind: 'synthetic', rows: 99 })).rejects.toMatchObject({ reason: 'user_limit' });
    expect((await requester.request(user(9), { kind: 'synthetic', rows: 1 })).isDeduplicated).toBe(true);
  });
});
