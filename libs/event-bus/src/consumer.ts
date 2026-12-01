import { eventEnvelopeSchema, type EventEnvelope } from '@tripflix/contracts';
import type { Redis } from 'ioredis';
import { performance } from 'node:perf_hooks';
import { CONSUMER_GROUPS, STREAMS, type StreamName } from './index.js';
import { createConsumerMetrics, type ConsumerMetrics } from './metrics.js';
import { runInEventTrace } from './trace-context.js';

/** Số bản ghi tối đa (xấp xỉ) của stream:dead-letter; cùng giá trị với worker của tripflix-ai. */
export const DEAD_LETTER_MAXLEN = 10_000;

/**
 * Lỗi lần cuối của handler, lưu trong Redis (theo group, stream, sự kiện) để replica nào chốt dead-letter cũng đọc được,
 * kể cả khi các lần lỗi trước nằm ở replica khác hoặc replica đã khởi động lại. Chỉ ghi lúc handler lỗi; hết hạn sau
 * chừng này giây nếu sự kiện sau đó xử lý xong, nên không cần xoá trên đường thành công.
 */
const LAST_ERROR_TTL_SECONDS = 6 * 60 * 60;
const LAST_ERROR_MAX_LENGTH = 300;

export type ConsumerGroup = (typeof CONSUMER_GROUPS)[number];

export interface DeliveryInfo {
  stream: StreamName;
  messageId: string;
  /** Lần giao thứ mấy (1 = lần đầu). */
  deliveryCount: number;
}

export type EventHandler = (event: EventEnvelope, delivery: DeliveryInfo) => Promise<void>;

export interface RedisStreamsConsumerOptions {
  /** Kết nối Redis riêng: XREADGROUP BLOCK giữ kết nối trong lúc chờ. Dùng `redis.duplicate()`. */
  redis: Redis;
  group: ConsumerGroup;
  /** Tên replica, ví dụ hostname; mỗi replica một tên để Redis chia việc. */
  consumer: string;
  streams: StreamName[];
  handler: EventHandler;
  batchSize?: number;
  blockMs?: number;
  /** Việc đã giao nhưng chưa XACK quá lâu thì replica khác lấy lại. */
  claimIdleMs?: number;
  /** Giao quá số lần này mà vẫn lỗi thì chuyển sang stream:dead-letter để xem tay. */
  maxDeliveries?: number;
  onError?: (error: unknown, delivery?: DeliveryInfo) => void;
  /** Mặc định đếm qua OpenTelemetry (TF122); test truyền bản giả để kiểm tra. */
  metrics?: ConsumerMetrics;
  /**
   * Lúc bật, xoá khỏi group các consumer khác đã im quá chừng này và không giữ việc nào (thường là container cũ, vì tên
   * consumer là hostname nên mỗi lần deploy thêm một tên). Mặc định 24 giờ; 0 để tắt.
   */
  pruneIdleConsumersAfterMs?: number;
}

/** Consumer còn chạy gọi Redis vài giây một lần, nên im 24 giờ chắc chắn là đã chết. */
export const PRUNE_IDLE_CONSUMERS_AFTER_MS = 24 * 60 * 60_000;

type StreamEntry = [id: string, fields: string[]];

/**
 * Đọc sự kiện từ Redis Streams bằng consumer group (docs/architecture/10 §3.9). Giao ít nhất một lần:
 * xử lý xong mới XACK; lỗi thì để nguyên, quá claimIdleMs thì lấy lại; quá maxDeliveries thì vào dead-letter.
 * Handler phải loại trùng theo eventId.
 */
export class RedisStreamsConsumer {
  private isRunning = false;
  private loop: Promise<void> = Promise.resolve();
  private readonly metrics: ConsumerMetrics;
  constructor(private readonly options: RedisStreamsConsumerOptions) {
    this.metrics = options.metrics ?? createConsumerMetrics();
  }

  /** Tạo group nếu chưa có, đọc từ đầu stream để không bỏ sót sự kiện phát lúc service còn tắt. */
  async ensureGroups(): Promise<void> {
    for (const stream of this.options.streams) {
      try {
        await this.options.redis.xgroup('CREATE', stream, this.options.group, '0', 'MKSTREAM');
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes('BUSYGROUP')) throw err;
      }
    }
  }

  /** Một vòng: lấy lại việc treo rồi đọc việc mới. Trả về số sự kiện đã xử lý xong. */
  async pollOnce(): Promise<number> {
    let handledCount = 0;
    for (const stream of this.options.streams) {
      for (const entry of await this.claimStale(stream)) {
        if (await this.process(stream, entry, await this.readDeliveryCount(stream, entry[0]))) handledCount += 1;
      }
    }
    const fresh = await this.readNew();
    for (const [stream, entries] of fresh) {
      for (const entry of entries) {
        if (await this.process(stream, entry, 1)) handledCount += 1;
      }
    }
    return handledCount;
  }

  /**
   * Xoá consumer cũ không giữ việc (pending 0) và im quá ngưỡng. Không đụng consumer đang giữ việc: xoá chúng làm mất
   * danh sách việc chưa XACK, XAUTOCLAIM sẽ không lấy lại được. Trả về số consumer đã xoá.
   */
  async pruneIdleConsumers(): Promise<number> {
    const { redis, group, consumer: self, streams } = this.options;
    const afterMs = this.options.pruneIdleConsumersAfterMs ?? PRUNE_IDLE_CONSUMERS_AFTER_MS;
    if (afterMs <= 0) return 0;
    let removed = 0;
    for (const stream of streams) {
      const rows = (await redis.xinfo('CONSUMERS', stream, group)) as (string | number)[][];
      for (const row of rows) {
        const info: Record<string, string | number> = {};
        for (let i = 0; i + 1 < row.length; i += 2) info[String(row[i])] = row[i + 1]!;
        const name = String(info.name);
        if (name === self || Number(info.pending) > 0 || Number(info.idle) < afterMs) continue;
        await redis.xgroup('DELCONSUMER', stream, group, name);
        removed += 1;
      }
    }
    return removed;
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    await this.ensureGroups();
    try {
      await this.pruneIdleConsumers();
    } catch (err) {
      // Dọn tên cũ chỉ cho gọn, lỗi thì vẫn chạy consumer.
      this.options.onError?.(err);
    }
    this.isRunning = true;
    this.loop = (async () => {
      while (this.isRunning) {
        try {
          await this.pollOnce();
        } catch (err) {
          this.options.onError?.(err);
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }
    })();
  }

  /** Dừng sau vòng đang chạy (tối đa blockMs). */
  async stop(): Promise<void> {
    this.isRunning = false;
    await this.loop;
  }

  private async claimStale(stream: StreamName): Promise<StreamEntry[]> {
    const { redis, group, consumer, claimIdleMs = 60_000, batchSize = 20 } = this.options;
    const result = (await redis.xautoclaim(stream, group, consumer, claimIdleMs, '0-0', 'COUNT', batchSize)) as [
      string,
      StreamEntry[],
      string[]?,
    ];
    // Entry bị xoá khỏi stream (MAXLEN) trả về null trong danh sách.
    return (result[1] ?? []).filter((e): e is StreamEntry => Array.isArray(e) && Array.isArray(e[1]));
  }

  private async readNew(): Promise<[StreamName, StreamEntry[]][]> {
    const { redis, group, consumer, streams, batchSize = 20, blockMs = 5_000 } = this.options;
    const result = (await redis.xreadgroup(
      'GROUP',
      group,
      consumer,
      'COUNT',
      batchSize,
      'BLOCK',
      blockMs,
      'STREAMS',
      ...streams,
      ...streams.map(() => '>'),
    )) as [string, StreamEntry[]][] | null;
    return (result ?? []).map(([stream, entries]) => [stream as StreamName, entries]);
  }

  private async readDeliveryCount(stream: StreamName, messageId: string): Promise<number> {
    const rows = (await this.options.redis.xpending(stream, this.options.group, messageId, messageId, 1)) as [
      string,
      string,
      number,
      number,
    ][];
    return rows[0]?.[3] ?? 1;
  }

  /** Trả true khi đã XACK (xử lý xong hoặc chuyển dead-letter). */
  private async process(stream: StreamName, [messageId, fields]: StreamEntry, deliveryCount: number): Promise<boolean> {
    const { redis, group, maxDeliveries = 5, onError } = this.options;
    const delivery: DeliveryInfo = { stream, messageId, deliveryCount };
    const raw = fields[fields.indexOf('event') + 1];
    let event: EventEnvelope | undefined;
    try {
      event = eventEnvelopeSchema.parse(JSON.parse(raw ?? '')) as EventEnvelope;
    } catch (err) {
      // Không đọc được thì thử lại cũng vô ích: chuyển dead-letter ngay.
      await this.moveToDeadLetter(delivery, raw, err);
      return true;
    }
    if (deliveryCount > maxDeliveries) {
      const lastError = await this.readLastError(delivery);
      const reason = `Giao quá ${maxDeliveries} lần` + (lastError ? `. Lỗi lần cuối: ${lastError}` : '');
      await this.moveToDeadLetter(delivery, raw, new Error(reason));
      return true;
    }
    const labels = { group, stream };
    const startedAt = performance.now();
    try {
      // TF99: sự kiện mang traceparent thì handler chạy trong span con, câu SQL, lệnh Redis bên trong nối vào cùng trace.
      await runInEventTrace(event, `consume ${event.type}`, {
        'messaging.system': 'redis',
        'messaging.destination.name': stream,
        'messaging.consumer.group.name': group,
        'messaging.message.id': event.eventId,
        'tripflix.delivery_count': deliveryCount,
      }, () => this.options.handler(event, delivery));
    } catch (err) {
      this.metrics.record('retry', labels, (performance.now() - startedAt) / 1000);
      await this.rememberError(delivery, err);
      onError?.(err, delivery);
      return false;
    }
    await redis.xack(stream, group, messageId);
    this.metrics.record('ok', labels, (performance.now() - startedAt) / 1000);
    return true;
  }

  private lastErrorKey({ stream, messageId }: DeliveryInfo): string {
    return `event-bus:last-error:${this.options.group}:${stream}:${messageId}`;
  }

  /** Ghi lỗi để giải thích dead-letter; ghi không được (Redis lỗi) thì chỉ báo, không làm hỏng việc thử lại. */
  private async rememberError(delivery: DeliveryInfo, err: unknown): Promise<void> {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, LAST_ERROR_MAX_LENGTH);
    try {
      await this.options.redis.set(this.lastErrorKey(delivery), message, 'EX', LAST_ERROR_TTL_SECONDS);
    } catch (writeErr) {
      this.options.onError?.(writeErr, delivery);
    }
  }

  private async readLastError(delivery: DeliveryInfo): Promise<string | null> {
    try {
      return await this.options.redis.get(this.lastErrorKey(delivery));
    } catch (readErr) {
      this.options.onError?.(readErr, delivery);
      return null;
    }
  }

  private async moveToDeadLetter(delivery: DeliveryInfo, raw: string | undefined, reason: unknown): Promise<void> {
    const { redis, group } = this.options;
    await redis.xadd(
      STREAMS.deadLetter,
      // Hàng đợi lỗi chỉ để xem tay và gửi lại: giữ chừng này bản ghi mới nhất, không để Redis phình mãi.
      'MAXLEN',
      '~',
      String(DEAD_LETTER_MAXLEN),
      '*',
      'event',
      raw ?? '',
      'stream',
      delivery.stream,
      'group',
      group,
      'messageId',
      delivery.messageId,
      'reason',
      reason instanceof Error ? reason.message : String(reason),
    );
    await redis.xack(delivery.stream, group, delivery.messageId);
    await redis.del(this.lastErrorKey(delivery));
    this.metrics.record('dead_letter', { group, stream: delivery.stream });
  }
}
