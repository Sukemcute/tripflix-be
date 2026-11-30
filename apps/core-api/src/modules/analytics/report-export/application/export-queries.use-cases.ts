import { Inject, Injectable } from '@nestjs/common';
import type { ObjectStorage } from '@tripflix/storage';
import { EXPORT_DOWNLOAD_URL_TTL_SECONDS } from '../domain/report-export.js';
import { EXPORT_STORAGE, REPORT_EXPORT_STORE, type ReportExportRecord, type ReportExportStore } from './ports.js';

export class ExportNotFoundError extends Error {
  override readonly name = 'ExportNotFoundError';
}

/** File chưa xong, lỗi hoặc đã hết hạn: không có gì để tải. */
export class ExportNotReadyError extends Error {
  override readonly name = 'ExportNotReadyError';
}

const LIST_LIMIT = 50;

/** Đọc danh sách và tạo link tải. Chỉ thấy file mình đã xin (kể cả file dùng chung với người khác). */
@Injectable()
export class ExportQueries {
  constructor(
    @Inject(REPORT_EXPORT_STORE) private readonly store: ReportExportStore,
    @Inject(EXPORT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  list(userId: string): Promise<ReportExportRecord[]> {
    return this.store.listForUser(userId, LIST_LIMIT);
  }

  async get(exportId: string, userId: string): Promise<ReportExportRecord> {
    const found = await this.store.findForUser(exportId, userId);
    if (!found) throw new ExportNotFoundError('Không có file xuất này');
    return found;
  }

  /** Link S3 ký sẵn: file không đi qua core-api, nhiều người tải cùng lúc thì S3 chịu. */
  async downloadUrl(exportId: string, userId: string, now: Date = new Date()): Promise<{ url: string; expiresAt: Date }> {
    const found = await this.get(exportId, userId);
    if (found.status !== 'succeeded' || !found.fileKey) throw new ExportNotReadyError('File chưa sẵn sàng để tải');
    const url = await this.storage.getDownloadUrl({
      key: found.fileKey,
      expiresInSeconds: EXPORT_DOWNLOAD_URL_TTL_SECONDS,
      fileName: found.fileName,
    });
    return { url, expiresAt: new Date(now.getTime() + EXPORT_DOWNLOAD_URL_TTL_SECONDS * 1000) };
  }
}
