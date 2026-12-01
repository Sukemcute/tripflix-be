import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type pg from 'pg';
import type { CoreEnv } from '../../../../platform/env.js';
import { CORE_ENV } from '../../../../platform/tokens.js';
import {
  EXPORT_LIMITS,
  EXPORT_METRICS,
  REPORT_EXPORT_WORKER_STORE,
  type ClaimedExport,
  type ExportLimits,
  type ExportMetrics,
  type ReportExportStore,
} from '../application/ports.js';
import { ExportAbortedError, LeaseLostError, RunExportUseCase } from '../application/run-export.use-case.js';
import { EXPORT_LEASE_MS, EXPORT_MAX_ATTEMPTS, retryDelayMs, shouldGiveUp } from '../domain/report-export.js';

/** Pool riêng cho export (bulkhead); null khi APP_ROLE là api. */
export const EXPORT_POOL = Symbol('EXPORT_POOL');

const IDLE_POLL_MS = 1_000;
const ERROR_BACKOFF_MS = 5_000;

/**
 * Chạy job xuất (TF123). Mỗi replica worker có `concurrency` vòng lặp; mỗi vòng giành một job, chạy xong mới giành tiếp.
 * Số job nặng chạy cùng lúc trên Postgres vì vậy bị chặn trên (concurrency × số replica), dù hàng đợi dài bao nhiêu:
 * hàng đợi dài chỉ làm người sau chờ lâu hơn, không làm chậm luồng đặt phòng.
 * Chỉ chạy khi APP_ROLE là worker hoặc all. Tắt app thì dừng job đang chạy và trả về hàng đợi ngay.
 */
@Injectable()
export class ReportExportWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('ReportExportWorker');
  private readonly abort = new AbortController();
  private loops: Promise<void>[] = [];

  constructor(
    @Inject(CORE_ENV) private readonly env: CoreEnv,
    @Inject(EXPORT_LIMITS) private readonly limits: ExportLimits,
    @Inject(REPORT_EXPORT_WORKER_STORE) private readonly store: ReportExportStore,
    @Inject(RunExportUseCase) private readonly runner: RunExportUseCase,
    @Inject(EXPORT_METRICS) private readonly metrics: ExportMetrics,
    @Inject(EXPORT_POOL) private readonly pool: pg.Pool | null,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.APP_ROLE !== 'worker' && this.env.APP_ROLE !== 'all') return;
    this.loops = Array.from({ length: this.limits.concurrency }, (_, slot) => this.loop(slot));
    this.logger.log(`Bật ${this.limits.concurrency} vòng xuất báo cáo`);
  }

  async onApplicationShutdown(): Promise<void> {
    this.abort.abort();
    await Promise.allSettled(this.loops);
    await this.pool?.end();
  }

  private async loop(slot: number): Promise<void> {
    // Lệch nhịp các vòng để không cùng giành việc một lúc.
    await this.pause(slot * 200);
    while (!this.abort.signal.aborted) {
      let job: ClaimedExport | null;
      try {
        job = await this.store.claimNext(EXPORT_LEASE_MS);
      } catch (err) {
        this.logger.error({ err }, 'Giành job xuất lỗi, thử lại sau 5 giây');
        await this.pause(ERROR_BACKOFF_MS);
        continue;
      }
      if (!job) {
        await this.pause(IDLE_POLL_MS + Math.floor(Math.random() * 250));
        continue;
      }
      await this.process(job);
    }
  }

  /** Chạy một job; mọi lỗi được xử lý ở đây để vòng lặp không chết. */
  async process(job: ClaimedExport): Promise<void> {
    const ids = { exportId: job.id, attempts: job.attempts };
    try {
      // Worker trước chết giữa chừng nhiều lần (lease hết hạn liên tục): dừng hẳn để không lặp mãi.
      if (job.attempts > EXPORT_MAX_ATTEMPTS) {
        await this.store.failOrRetry(job.id, job.leaseId, 'Quá số lần thử, worker dừng giữa chừng', null);
        this.metrics.recordRun('failed');
        return;
      }
      const startedAt = performance.now();
      const result = await this.runner.run(job, this.abort.signal);
      const durationSeconds = (performance.now() - startedAt) / 1000;
      this.metrics.recordRun('succeeded', { durationSeconds, rows: result.rowCount, bytes: result.fileBytes });
      this.logger.log({ ...ids, rows: result.rowCount, bytes: result.fileBytes, durationSeconds }, 'Xuất xong');
    } catch (err) {
      await this.handleFailure(job, err).catch((stateErr: unknown) =>
        // Không ghi được trạng thái: lease tự hết hạn, worker khác nhận lại.
        this.logger.error({ err: stateErr, ...ids }, 'Không ghi được trạng thái job xuất'),
      );
    }
  }

  private async handleFailure(job: ClaimedExport, err: unknown): Promise<void> {
    const ids = { exportId: job.id, attempts: job.attempts };
    if (err instanceof LeaseLostError) {
      this.metrics.recordRun('lease_lost');
      this.logger.warn(ids, 'Mất lease, worker khác đã nhận job');
      return;
    }
    if (err instanceof ExportAbortedError || this.abort.signal.aborted) {
      await this.store.release(job.id, job.leaseId);
      this.metrics.recordRun('released');
      return;
    }
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const isGivingUp = shouldGiveUp(job.attempts);
    const runAfter = isGivingUp ? null : new Date(Date.now() + retryDelayMs(job.attempts));
    await this.store.failOrRetry(job.id, job.leaseId, message, runAfter);
    this.metrics.recordRun(isGivingUp ? 'failed' : 'retry');
    this.logger.error({ err, ...ids, runAfter }, isGivingUp ? 'Xuất lỗi hẳn' : 'Xuất lỗi, sẽ thử lại');
  }

  private async pause(ms: number): Promise<void> {
    try {
      await sleep(ms, undefined, { signal: this.abort.signal });
    } catch {
      // Bị huỷ vì app tắt.
    }
  }
}
