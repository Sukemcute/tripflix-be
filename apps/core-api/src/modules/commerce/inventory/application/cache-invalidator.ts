import { Injectable, Logger } from '@nestjs/common';

type Listener = { name: string; run: () => void | Promise<void> };

/**
 * Xoá cache đọc của commerce khi admin sửa giá, số phòng, luật bán. Gọi SAU khi transaction ghi đã commit: xoá trước thì
 * một request chen giữa đọc bản cũ rồi nạp lại cache bằng bản cũ.
 * Nguồn dữ liệu đăng ký trước (lịch trong bộ nhớ), cache đăng ký sau: phải làm mới lịch rồi mới bỏ cache, nếu không lần đọc
 * kế tiếp nạp lại cache từ lịch chưa cập nhật.
 * Chỉ xoá trong tiến trình này: chạy nhiều bản core-api thì bản khác vẫn giữ tới hết hạn sống (cần Redis pub/sub).
 */
@Injectable()
export class CommerceCacheInvalidator {
  private readonly logger = new Logger('CommerceCacheInvalidator');
  private readonly sources: Listener[] = [];
  private readonly caches: Listener[] = [];

  /** Nguồn dữ liệu đọc (lịch trong bộ nhớ): làm mới trước. */
  registerSource(name: string, run: () => void | Promise<void>): void {
    this.sources.push({ name, run });
  }

  /** Cache kết quả đọc: bỏ sau khi nguồn đã mới. */
  registerCache(name: string, run: () => void): void {
    this.caches.push({ name, run });
  }

  /** Không ném lỗi: thay đổi đã commit, xoá cache hỏng thì chỉ chậm thấy (tối đa một hạn sống), ghi log. */
  async invalidate(reason: string): Promise<void> {
    for (const step of [...this.sources, ...this.caches]) {
      try {
        await step.run();
      } catch (error) {
        this.logger.warn({ err: error, step: step.name, reason }, 'Xoá cache commerce lỗi');
      }
    }
  }
}
