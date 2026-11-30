import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  InvalidExportRequestError,
  dedupeKeyOf,
  expectedRowsOf,
  exportFileNameOf,
  normalizeExportRequest,
  type RequestExportBody,
} from '../domain/report-export.js';
import {
  EXPORT_LIMITS,
  EXPORT_METRICS,
  REPORT_EXPORT_STORE,
  type ExportLimits,
  type ExportMetrics,
  type ReportExportRecord,
  type ReportExportStore,
} from './ports.js';

/** Hàng đợi đầy (503) hoặc người dùng có quá nhiều job chưa xong (429). */
export class ExportRejectedError extends Error {
  override readonly name = 'ExportRejectedError';
  constructor(
    readonly reason: 'queue_full' | 'user_limit',
    readonly retryAfterSeconds: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RequestExportResult {
  export: ReportExportRecord;
  /** true: dùng chung job hoặc file đã có, không tạo job mới. */
  isDeduplicated: boolean;
}

/** Người dùng đang có job chưa xong thì thường xong trong một hai phút; chờ ngắn rồi thử lại. */
const USER_LIMIT_RETRY_SECONDS = 30;
/** Ước lượng thời gian một job khi tính Retry-After cho hàng đợi đầy. */
const ESTIMATED_JOB_SECONDS = 5;

/**
 * Nhận yêu cầu xuất (TF123). Chỉ ghi vài dòng nhỏ rồi trả ngay, việc nặng để worker làm.
 * Thứ tự kiểm tra:
 * 1. Gộp trước: 1.000 người xin cùng báo cáo thì chỉ một job, và không ai bị từ chối vì việc dùng chung không tốn gì.
 * 2. Hàng đợi đầy thì 503 (load shedding): từ chối sớm còn hơn nhận hết rồi chết.
 * 3. Một người quá nhiều job chưa xong thì 429: không để một người chiếm hàng đợi.
 * Không mở transaction: mỗi bước tự đúng khi chạy song song (unique index lo việc gộp), nên 1.000 request cùng lúc
 * không phải xếp hàng chờ khoá của nhau. Đếm giới hạn có thể lệch vài job khi cực đông; chấp nhận được.
 */
@Injectable()
export class RequestExportUseCase {
  constructor(
    @Inject(REPORT_EXPORT_STORE) private readonly store: ReportExportStore,
    @Inject(EXPORT_LIMITS) private readonly limits: ExportLimits,
    @Inject(EXPORT_METRICS) private readonly metrics: ExportMetrics,
  ) {}

  async request(userId: string, body: RequestExportBody, now: Date = new Date()): Promise<RequestExportResult> {
    if (body.kind === 'synthetic' && !this.limits.isSyntheticEnabled) {
      throw new InvalidExportRequestError('Loại synthetic chỉ bật khi đo tải');
    }
    const params = normalizeExportRequest(body, now);
    const dedupeKey = dedupeKeyOf(params);

    await this.store.deactivateStale(dedupeKey, now);
    const existing = await this.store.findActiveByDedupeKey(dedupeKey);
    if (existing) return this.join(existing, userId);

    const queued = await this.store.countQueued();
    if (queued >= this.limits.maxQueued) {
      this.metrics.recordRequest('rejected_queue');
      const retryAfter = Math.ceil((queued / Math.max(1, this.limits.concurrency)) * ESTIMATED_JOB_SECONDS);
      throw new ExportRejectedError('queue_full', Math.min(300, Math.max(10, retryAfter)), 'Hệ thống đang bận xuất file');
    }
    if ((await this.store.countActiveForUser(userId)) >= this.limits.maxActivePerUser) {
      this.metrics.recordRequest('rejected_user');
      throw new ExportRejectedError(
        'user_limit',
        USER_LIMIT_RETRY_SECONDS,
        `Bạn đang có ${this.limits.maxActivePerUser} file chưa xuất xong`,
      );
    }

    const created = await this.store.insertIfAbsent({
      id: randomUUID(),
      params,
      dedupeKey,
      snapshotAt: now,
      expectedRows: expectedRowsOf(params),
      fileName: exportFileNameOf(params),
    });
    if (created) {
      await this.store.addRequest(created.id, userId);
      this.metrics.recordRequest('created');
      return { export: created, isDeduplicated: false };
    }
    // Người khác vừa ghi cùng khoá giữa lúc mình kiểm tra: gộp vào job đó.
    const winner = await this.store.findActiveByDedupeKey(dedupeKey);
    if (!winner) throw new Error(`Không tìm thấy job xuất đang gộp cho khoá ${dedupeKey}`);
    return this.join(winner, userId);
  }

  private async join(existing: ReportExportRecord, userId: string): Promise<RequestExportResult> {
    await this.store.addRequest(existing.id, userId);
    this.metrics.recordRequest('deduplicated');
    return { export: existing, isDeduplicated: true };
  }
}
