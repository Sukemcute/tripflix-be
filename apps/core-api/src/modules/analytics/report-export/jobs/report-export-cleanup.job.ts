import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { ObjectStorage } from '@tripflix/storage';
import type { CoreEnv } from '../../../../platform/env.js';
import { CORE_ENV } from '../../../../platform/tokens.js';
import { EXPORT_STORAGE, REPORT_EXPORT_WORKER_STORE, type ReportExportStore } from '../application/ports.js';

const HOUR_MS = 3_600_000;
const BATCH = 100;

/**
 * Xoá file xuất đã quá 7 ngày khỏi S3 và đánh dấu expired, mỗi giờ một lần (TF123). App tự dọn nên không cần luật
 * lifecycle riêng trên bucket. Chỉ chạy khi APP_ROLE là worker hoặc all.
 */
@Injectable()
export class ReportExportCleanupJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('ReportExportCleanupJob');
  private timer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(CORE_ENV) private readonly env: CoreEnv,
    @Inject(REPORT_EXPORT_WORKER_STORE) private readonly store: ReportExportStore,
    @Inject(EXPORT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.APP_ROLE !== 'worker' && this.env.APP_ROLE !== 'all') return;
    this.timer = setInterval(() => void this.runOnce(), HOUR_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Lỗi chỉ ghi log: lần chạy sau thử lại. Trả số file đã dọn. */
  async runOnce(now: Date = new Date()): Promise<number> {
    let cleaned = 0;
    try {
      for (let batch = await this.store.listExpired(now, BATCH); batch.length > 0; batch = await this.store.listExpired(now, BATCH)) {
        for (const item of batch) {
          if (item.fileKey) await this.storage.deleteObject(item.fileKey);
          await this.store.markExpired(item.id);
          cleaned += 1;
        }
      }
      if (cleaned > 0) this.logger.log(`Đã xoá ${cleaned} file xuất hết hạn`);
    } catch (err) {
      this.logger.error({ err }, 'Dọn file xuất lỗi, sẽ thử lại sau 1 giờ');
    }
    return cleaned;
  }
}
