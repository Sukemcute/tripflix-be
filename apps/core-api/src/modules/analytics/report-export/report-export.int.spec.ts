import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createDb, createPool } from '@tripflix/db';
import { InMemoryObjectStorage } from '@tripflix/storage';
import { migrateModule, startPostgres, type PostgresFixture } from '@tripflix/testing';
import type pg from 'pg';
import type { CoreEnv } from '../../../platform/env.js';
import { RequestExportUseCase } from './application/request-export.use-case.js';
import { RunExportUseCase } from './application/run-export.use-case.js';
import type { ExportLimits, ExportMetrics, UserContactLookup } from './application/ports.js';
import { EXPORT_LEASE_MS } from './domain/report-export.js';
import { DrizzleReportExportStore } from './infra/drizzle-report-export.store.js';
import { createExportSources } from './infra/export-sources.js';
import { ReportExportCleanupJob } from './jobs/report-export-cleanup.job.js';
import { ReportExportWorker } from './jobs/report-export.worker.js';

const noMetrics: ExportMetrics = { recordRequest: () => undefined, recordRun: () => undefined };
const limits: ExportLimits = { concurrency: 2, maxQueued: 500, maxActivePerUser: 5, isSyntheticEnabled: true };
const env = { APP_ROLE: 'api' } as CoreEnv;
const user = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
// Hai người có tên, email; người còn lại (tài khoản đã xoá) không tra ra.
const knownContacts = new Map([
  [user(1), { displayName: 'Nguyễn Văn A', email: 'a@example.com' }],
  [user(2), { displayName: 'Trần Thị B', email: '=evil@example.com' }],
]);
const contacts: UserContactLookup = {
  getContacts: (ids) => Promise.resolve(new Map(ids.flatMap((id) => (knownContacts.has(id) ? [[id, knownContacts.get(id)!] as const] : [])))),
};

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
    worker = new ReportExportWorker(env, limits, store, new RunExportUseCase(store, createExportSources(db, contacts), storage), noMetrics, null);
  });
  afterAll(async () => {
    await pool?.end();
    await postgres?.stop();
  });
  beforeEach(async () => {
    await pool!.query('truncate analytics.report_export_requests, analytics.report_exports, analytics.booking_funnel_events, analytics.user_activity_events, analytics.ai_usage_events');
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

  async function exportCsv(params: Parameters<RequestExportUseCase['request']>[1]): Promise<string[]> {
    // Báo cáo chỉ lấy dòng có created_at <= snapshotAt của job, mà snapshotAt làm tròn xuống mili giây: dòng vừa chèn
    // (created_at = now(), micro giây) có thể lớn hơn mốc và bị loại, test lúc qua lúc rớt. Lùi created_at về quá khứ như
    // dữ liệu thật (sự kiện luôn có trước yêu cầu xuất rất lâu).
    for (const table of ['booking_funnel_events', 'user_activity_events', 'ai_usage_events']) {
      await pool!.query(`update analytics.${table} set created_at = created_at - interval '1 hour'`);
    }
    const { export: created } = await requester.request(user(1), params);
    await worker.process((await store.claimNext(EXPORT_LEASE_MS))!);
    const row = (await store.findForUser(created.id, user(1)))!;
    expect(row.status).toBe('succeeded');
    const csv = gunzipSync(Buffer.from(storage.getStoredObjectForTest(row.fileKey!)!.body)).toString('utf8');
    return csv.replace(/^﻿/, '').trimEnd().split('\r\n');
  }
  const range = { from: '2026-11-01', to: '2026-11-29' } as const;

  it('hành vi thô có tên, email; người không tra ra để trống; email bắt đầu bằng = bị vô hiệu', async () => {
    await pool!.query(`
      insert into analytics.user_activity_events (id, user_id, kind, occurred_at) values
      (gen_random_uuid(), '${user(1)}', 'chat', timestamptz '2026-11-10 10:00:00+07'),
      (gen_random_uuid(), '${user(2)}', 'comment', timestamptz '2026-11-10 11:00:00+07'),
      (gen_random_uuid(), '${user(3)}', 'chat', timestamptz '2026-11-10 12:00:00+07')`);

    const lines = await exportCsv({ kind: 'user_activity', ...range });

    expect(lines[0]).toContain('Tên hiển thị,Email');
    expect(lines[1]).toBe(`2026-11-10 10:00:00,${user(1)},Nguyễn Văn A,a@example.com,chat,`);
    expect(lines[2]).toContain(`'=evil@example.com`);
    expect(lines[3]).toBe(`2026-11-10 12:00:00,${user(3)},,,chat,`);
  });

  it('hành vi tổng hợp: một dòng mỗi người, qua nhiều lô, tổng khớp số sự kiện', async () => {
    // 5.500 người (hơn một lô 5.000) mỗi người 2 chat; riêng user(1) thêm 1 comment.
    await pool!.query(`
      insert into analytics.user_activity_events (id, user_id, kind, occurred_at)
      select gen_random_uuid(), md5(n::text)::uuid, 'chat', timestamptz '2026-11-10 10:00:00+07' + k * interval '1 minute'
      from generate_series(1, 5500) as n, generate_series(1, 2) as k`);
    await pool!.query(`
      insert into analytics.user_activity_events (id, user_id, kind, occurred_at) values
      (gen_random_uuid(), '${user(1)}', 'chat', timestamptz '2026-11-10 09:00:00+07'),
      (gen_random_uuid(), '${user(1)}', 'comment', timestamptz '2026-11-12 09:00:00+07')`);

    const lines = await exportCsv({ kind: 'user_activity_summary', ...range });

    expect(lines[0]).toBe('Mã người dùng,Tên hiển thị,Email,Cảm xúc,Bình luận,Chia sẻ,Lượt xem,Chat với AI,Đăng bài,Tổng,Lần đầu,Lần cuối');
    expect(lines).toHaveLength(5_502);
    const ids = lines.slice(1).map((l) => l.split(',')[0]);
    expect(new Set(ids).size).toBe(5_501);
    expect(lines.find((l) => l.startsWith(user(1)))).toBe(
      `${user(1)},Nguyễn Văn A,a@example.com,0,1,0,0,1,0,2,2026-11-10 09:00:00,2026-11-12 09:00:00`,
    );
  });

  it('phễu tổng hợp: số theo ngày giờ Việt Nam, dòng TỔNG bằng tổng các dòng', async () => {
    await pool!.query(`
      insert into analytics.booking_funnel_events (id, stage, occurred_at, amount) values
      (gen_random_uuid(), 'view',  timestamptz '2026-11-10 08:00:00+07', null),
      (gen_random_uuid(), 'view',  timestamptz '2026-11-10 09:00:00+07', null),
      (gen_random_uuid(), 'click', timestamptz '2026-11-10 09:30:00+07', null),
      (gen_random_uuid(), 'order', timestamptz '2026-11-10 10:00:00+07', 1500000),
      (gen_random_uuid(), 'view',  timestamptz '2026-11-11 00:30:00+07', null),
      (gen_random_uuid(), 'cancel', timestamptz '2026-11-11 01:00:00+07', null)`);

    const lines = await exportCsv({ kind: 'booking_funnel_summary', ...range });

    expect(lines).toEqual([
      'Ngày,Lượt xem,Lượt bấm Đặt,Đơn đã trả,Đơn huỷ,Doanh thu (VND),Xem → bấm (%),Bấm → đặt (%)',
      '2026-11-10,2,1,1,0,1500000,50,100',
      '2026-11-11,1,0,0,1,0,0,',
      'TỔNG,3,1,1,1,1500000,33.3,100',
    ]);
  });

  it('chi phí AI tổng hợp: gộp theo ngày, tính năng, model; có dòng TỔNG', async () => {
    await pool!.query(`
      insert into analytics.ai_usage_events (id, occurred_at, feature, model, input_tokens, output_tokens, cost_usd, is_estimated) values
      (gen_random_uuid(), timestamptz '2026-11-10 08:00:00+07', 'chat', 'm1', 100, 50, 0.001, false),
      (gen_random_uuid(), timestamptz '2026-11-10 09:00:00+07', 'chat', 'm1', 200, 70, 0.002, false),
      (gen_random_uuid(), timestamptz '2026-11-10 09:00:00+07', 'summary', 'm2', 10, 5, 0.0005, true)`);

    const lines = await exportCsv({ kind: 'ai_usage_summary', ...range });

    expect(lines).toEqual([
      'Ngày,Tính năng,Model,Số lượt,Token vào,Token ra,Chi phí (USD)',
      '2026-11-10,chat,m1,2,300,120,0.003',
      '2026-11-10,summary,m2,1,10,5,0.0005',
      'TỔNG,,,3,310,125,0.0035',
    ]);
  });
});
