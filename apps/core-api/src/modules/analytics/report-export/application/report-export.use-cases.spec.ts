import { gunzipSync } from 'node:zlib';
import { InMemoryObjectStorage } from '@tripflix/storage';
import { EXPORT_FILE_TTL_MS, EXPORT_MAX_ATTEMPTS, InvalidExportRequestError } from '../domain/report-export.js';
import { ReportExportCleanupJob } from '../jobs/report-export-cleanup.job.js';
import { ReportExportWorker } from '../jobs/report-export.worker.js';
import type { CoreEnv } from '../../../../platform/env.js';
import { ExportNotReadyError, ExportQueries } from './export-queries.use-cases.js';
import { MemoryReportExportStore } from '../infra/memory-report-export.store.js';
import type { ExportLimits, ExportMetrics, ExportSource, ExportSources } from './ports.js';
import { ExportRejectedError, RequestExportUseCase } from './request-export.use-case.js';
import { RunExportUseCase } from './run-export.use-case.js';

const alice = '11111111-1111-4111-8111-111111111111';
const bob = '22222222-2222-4222-8222-222222222222';
const now = new Date('2026-11-30T03:00:00Z');

const limits = (overrides: Partial<ExportLimits> = {}): ExportLimits => ({
  concurrency: 2,
  maxQueued: 500,
  maxActivePerUser: 5,
  isSyntheticEnabled: true,
  ...overrides,
});

function fakeMetrics() {
  const requests: string[] = [];
  const runs: string[] = [];
  const metrics: ExportMetrics = {
    recordRequest: (outcome) => requests.push(outcome),
    recordRun: (outcome) => runs.push(outcome),
  };
  return { requests, runs, metrics };
}

/** Nguồn giả: `total` dòng, mỗi lô `limit` dòng; có thể lỗi ở một lô. */
function fakeSource(total: number, failAtBatch?: number): ExportSource {
  let batchIndex = 0;
  return {
    columns: ['STT', 'Ghi chú'],
    readBatch(_params, _snapshotAt, cursor, limit) {
      batchIndex += 1;
      if (failAtBatch === batchIndex) return Promise.reject(new Error('Postgres huỷ câu truy vấn'));
      const from = cursor ? Number(cursor) : 0;
      const to = Math.min(total, from + limit);
      const rows = Array.from({ length: to - from }, (_, i) => [from + i + 1, i === 0 ? '=1+1' : 'ok']);
      return Promise.resolve({ rows, cursor: to >= total ? null : String(to) });
    },
  };
}

const sourcesWith = (source: ExportSource): ExportSources => ({
  booking_funnel: source,
  user_activity: source,
  ai_usage: source,
  booking_funnel_summary: source,
  user_activity_summary: source,
  ai_usage_summary: source,
  synthetic: source,
});

describe('RequestExportUseCase (TF123)', () => {
  it('1.000 người xin cùng một báo cáo: một job, ai cũng thấy file của mình', async () => {
    const store = new MemoryReportExportStore();
    const { requests, metrics } = fakeMetrics();
    const useCase = new RequestExportUseCase(store, limits(), metrics);

    const results = await Promise.all(
      Array.from({ length: 1000 }, (_, i) =>
        useCase.request(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, { kind: 'booking_funnel', from: '2026-11-01', to: '2026-11-29' }, now),
      ),
    );

    expect(store.rows.size).toBe(1);
    expect(new Set(results.map((r) => r.export.id)).size).toBe(1);
    expect(results.filter((r) => !r.isDeduplicated)).toHaveLength(1);
    expect(store.requests.size).toBe(1000);
    expect(requests.filter((o) => o === 'created')).toHaveLength(1);
  });

  it('hàng đợi đầy: 503 kèm Retry-After, nhưng vẫn cho gộp vào báo cáo đang có', async () => {
    const store = new MemoryReportExportStore();
    const useCase = new RequestExportUseCase(store, limits({ maxQueued: 2, maxActivePerUser: 100 }), fakeMetrics().metrics);
    await useCase.request(alice, { kind: 'synthetic', rows: 1 }, now);
    await useCase.request(alice, { kind: 'synthetic', rows: 2 }, now);

    const rejected = await useCase.request(alice, { kind: 'synthetic', rows: 3 }, now).catch((e: unknown) => e);
    expect(rejected).toBeInstanceOf(ExportRejectedError);
    expect((rejected as ExportRejectedError).reason).toBe('queue_full');
    expect((rejected as ExportRejectedError).retryAfterSeconds).toBeGreaterThanOrEqual(10);

    expect((await useCase.request(bob, { kind: 'synthetic', rows: 1 }, now)).isDeduplicated).toBe(true);
  });

  it('một người quá 5 file chưa xong: 429; người khác vẫn xin được', async () => {
    const store = new MemoryReportExportStore();
    const useCase = new RequestExportUseCase(store, limits(), fakeMetrics().metrics);
    for (let rows = 1; rows <= 5; rows += 1) await useCase.request(alice, { kind: 'synthetic', rows }, now);

    await expect(useCase.request(alice, { kind: 'synthetic', rows: 6 }, now)).rejects.toMatchObject({ reason: 'user_limit' });
    expect((await useCase.request(bob, { kind: 'synthetic', rows: 6 }, now)).isDeduplicated).toBe(false);
  });

  it('synthetic chưa bật thì từ chối', async () => {
    const useCase = new RequestExportUseCase(new MemoryReportExportStore(), limits({ isSyntheticEnabled: false }), fakeMetrics().metrics);
    await expect(useCase.request(alice, { kind: 'synthetic' }, now)).rejects.toBeInstanceOf(InvalidExportRequestError);
  });

  it('file kỳ đang chạy xong quá 5 phút: yêu cầu mới tạo job mới', async () => {
    const store = new MemoryReportExportStore();
    const useCase = new RequestExportUseCase(store, limits(), fakeMetrics().metrics);
    const first = await useCase.request(alice, { kind: 'ai_usage', from: '2026-11-01', to: '2026-11-30' }, now);
    const row = store.rows.get(first.export.id)!;
    Object.assign(row, { status: 'succeeded', reusableUntil: new Date(now.getTime() + 5 * 60_000) });

    const sameMinute = await useCase.request(bob, { kind: 'ai_usage', from: '2026-11-01', to: '2026-11-30' }, new Date(now.getTime() + 60_000));
    expect(sameMinute.export.id).toBe(first.export.id);
    const later = await useCase.request(bob, { kind: 'ai_usage', from: '2026-11-01', to: '2026-11-30' }, new Date(now.getTime() + 6 * 60_000));
    expect(later.export.id).not.toBe(first.export.id);
  });
});

function setupRun(total: number, failAtBatch?: number) {
  const store = new MemoryReportExportStore();
  const storage = new InMemoryObjectStorage({ keyPrefix: 'dev/test/' });
  const runner = new RunExportUseCase(store, sourcesWith(fakeSource(total, failAtBatch)), storage);
  const { runs, metrics } = fakeMetrics();
  const env = { APP_ROLE: 'api' } as CoreEnv;
  const worker = new ReportExportWorker(env, limits(), store, runner, metrics, null);
  const requester = new RequestExportUseCase(store, limits(), fakeMetrics().metrics);
  return { store, storage, runner, worker, runs, requester };
}

describe('Chạy job xuất', () => {
  it('đọc hết các lô, ghi CSV nén có BOM và tiêu đề, chặn công thức Excel, đánh dấu xong', async () => {
    const { store, storage, worker, runs, requester } = setupRun(12_345);
    const { export: created } = await requester.request(alice, { kind: 'synthetic', rows: 12_345 }, now);

    await worker.process((await store.claimNext(120_000))!);

    const done = store.rows.get(created.id)!;
    expect(done).toMatchObject({ status: 'succeeded', rowCount: 12_345, progressRows: 12_345 });
    expect(done.expiresAt!.getTime() - done.finishedAt!.getTime()).toBe(EXPORT_FILE_TTL_MS);
    const stored = storage.getStoredObjectForTest(done.fileKey!)!;
    expect(stored.contentEncoding).toBe('gzip');
    const csv = gunzipSync(Buffer.from(stored.body)).toString('utf8');
    const lines = csv.trimEnd().split('\r\n');
    expect(lines[0]).toBe('﻿STT,Ghi chú');
    expect(lines).toHaveLength(12_346);
    expect(lines[1]).toBe("1,'=1+1");
    expect(runs).toEqual(['succeeded']);
  });

  it('lỗi giữa chừng: trả về hàng đợi với thời gian chờ, không để lại file', async () => {
    const { store, storage, worker, runs, requester } = setupRun(20_000, 2);
    const { export: created } = await requester.request(alice, { kind: 'synthetic', rows: 20_000 }, now);

    await worker.process((await store.claimNext(120_000))!);

    const row = store.rows.get(created.id)!;
    expect(row.status).toBe('queued');
    expect(row.error).toContain('Postgres huỷ câu truy vấn');
    expect(row.runAfter.getTime()).toBeGreaterThan(Date.now() + 20_000);
    expect(storage.getStoredObjectForTest(`dev/test/exports/${created.id}/${created.fileName}`)).toBeUndefined();
    expect(runs).toEqual(['retry']);
  });

  it(`lỗi ở lần thứ ${EXPORT_MAX_ATTEMPTS}: dừng hẳn, thôi gộp`, async () => {
    const { store, worker, runs, requester } = setupRun(20_000, 2);
    const { export: created } = await requester.request(alice, { kind: 'synthetic', rows: 20_000 }, now);
    store.rows.get(created.id)!.attempts = EXPORT_MAX_ATTEMPTS - 1;

    await worker.process((await store.claimNext(120_000))!);

    expect(store.rows.get(created.id)).toMatchObject({ status: 'failed', isDedupeActive: false });
    expect(runs).toEqual(['failed']);
  });

  it('worker cũ mất lease (worker khác đã nhận lại): không ghi đè kết quả', async () => {
    const { store, worker, runs, requester } = setupRun(10);
    await requester.request(alice, { kind: 'synthetic', rows: 10 }, now);
    const stale = (await store.claimNext(120_000))!;
    // Lease hết hạn, worker mới nhận lại job với mã lease khác.
    store.rows.get(stale.id)!.leaseUntil = new Date(0);
    const fresh = (await store.claimNext(120_000))!;

    await worker.process(stale);

    expect(store.rows.get(stale.id)).toMatchObject({ status: 'running', leaseId: fresh.leaseId });
    expect(runs).toEqual(['lease_lost']);
  });
});

describe('Tải và dọn file', () => {
  it('chỉ tải khi xong; dọn file quá hạn khỏi kho và đánh dấu expired', async () => {
    const { store, storage, worker, requester } = setupRun(3);
    const { export: created } = await requester.request(alice, { kind: 'synthetic', rows: 3 }, now);
    const queries = new ExportQueries(store, storage);
    await expect(queries.downloadUrl(created.id, alice)).rejects.toBeInstanceOf(ExportNotReadyError);

    await worker.process((await store.claimNext(120_000))!);
    expect((await queries.downloadUrl(created.id, alice)).url).toContain(created.fileName);
    await expect(queries.get(created.id, bob)).rejects.toThrow('Không có file xuất này');

    const fileKey = store.rows.get(created.id)!.fileKey!;
    const cleanup = new ReportExportCleanupJob({ APP_ROLE: 'api' } as CoreEnv, store, storage);
    expect(await cleanup.runOnce(new Date(Date.now() + EXPORT_FILE_TTL_MS + 1000))).toBe(1);
    expect(store.rows.get(created.id)!.status).toBe('expired');
    expect(storage.getStoredObjectForTest(fileKey)).toBeUndefined();
  });
});
