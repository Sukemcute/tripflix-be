import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { Inject, Injectable } from '@nestjs/common';
import type { ObjectStorage } from '@tripflix/storage';
import {
  CSV_BOM,
  EXPORT_BATCH_ROWS,
  EXPORT_FILE_TTL_MS,
  EXPORT_HEARTBEAT_MS,
  EXPORT_LEASE_MS,
  csvLine,
  reusableUntilOf,
} from '../domain/report-export.js';
import {
  EXPORT_SOURCES,
  EXPORT_STORAGE,
  REPORT_EXPORT_WORKER_STORE,
  type ClaimedExport,
  type ExportSources,
  type ReportExportStore,
} from './ports.js';

/** Worker khác đã nhận lại job (lease hết hạn): dừng, không ghi gì nữa. */
export class LeaseLostError extends Error {
  override readonly name = 'LeaseLostError';
}

/** Worker đang tắt: dừng giữa chừng để trả job về hàng đợi. */
export class ExportAbortedError extends Error {
  override readonly name = 'ExportAbortedError';
}

export interface RunExportResult {
  rowCount: number;
  fileBytes: number;
  fileKey: string;
}

/**
 * Chạy một job xuất (TF123): đọc từng lô → dòng CSV → gzip → S3 nhiều phần, nối bằng dòng chảy có backpressure.
 * S3 nhận chậm thì gzip đầy, vòng đọc dừng lại chờ: RAM chỉ giữ một lô và vài phần 8 MB, dù file bao nhiêu dòng.
 * Không giữ transaction trong lúc chạy: mỗi lô là một câu riêng, lọc theo snapshotAt để dữ liệu cố định.
 * File lưu nén (Content-Encoding: gzip); trình duyệt tự giải nén khi tải, người dùng nhận file .csv.
 */
@Injectable()
export class RunExportUseCase {
  constructor(
    @Inject(REPORT_EXPORT_WORKER_STORE) private readonly store: ReportExportStore,
    @Inject(EXPORT_SOURCES) private readonly sources: ExportSources,
    @Inject(EXPORT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  async run(job: ClaimedExport, signal: AbortSignal): Promise<RunExportResult> {
    const source = this.sources[job.params.kind];
    let rowCount = 0;
    let lastBeatAt = Date.now();
    const keepLease = async (force: boolean) => {
      if (!force && Date.now() - lastBeatAt < EXPORT_HEARTBEAT_MS) return;
      if (!(await this.store.heartbeat(job.id, job.leaseId, rowCount, EXPORT_LEASE_MS))) {
        throw new LeaseLostError(`Job ${job.id} đã được worker khác nhận lại`);
      }
      lastBeatAt = Date.now();
    };

    async function* csvLines() {
      yield CSV_BOM + csvLine(source.columns);
      let cursor: string | null = null;
      do {
        if (signal.aborted) throw new ExportAbortedError('Worker đang tắt');
        const batch = await source.readBatch(job.params, job.snapshotAt, cursor, EXPORT_BATCH_ROWS);
        if (batch.rows.length > 0) yield batch.rows.map(csvLine).join('');
        rowCount += batch.rows.length;
        cursor = batch.cursor;
        await keepLease(false);
      } while (cursor !== null);
    }

    const fileKey = this.storage.resolveKey(`exports/${job.id}/${job.fileName}`);
    const gzip = createGzip();
    const compressing = pipeline(Readable.from(csvLines()), gzip);
    const uploading = this.storage
      .uploadStream({ key: fileKey, body: gzip, contentType: 'text/csv; charset=utf-8', contentEncoding: 'gzip' })
      .catch((err: unknown) => {
        // S3 lỗi thì dừng cả phía đọc, không để vòng đọc treo vì không còn ai nhận dữ liệu.
        gzip.destroy(err instanceof Error ? err : new Error(String(err)));
        throw err;
      });
    const [, { bytes }] = await Promise.all([compressing, uploading]);

    await keepLease(true);
    const finishedAt = new Date();
    const expiresAt = new Date(finishedAt.getTime() + EXPORT_FILE_TTL_MS);
    const isFinished = await this.store.finish(job.id, job.leaseId, {
      rowCount,
      fileKey,
      fileBytes: bytes,
      finishedAt,
      expiresAt,
      reusableUntil: reusableUntilOf(job.params, finishedAt, expiresAt),
    });
    if (!isFinished) throw new LeaseLostError(`Job ${job.id} đã được worker khác nhận lại`);
    return { rowCount, fileBytes: bytes, fileKey };
  }
}
