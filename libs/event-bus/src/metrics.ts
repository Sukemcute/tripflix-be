import { metrics, type Attributes } from '@opentelemetry/api';
import { isConsumerActive, type PipelineSnapshot } from './health.js';

/** Kết quả một lần xử lý sự kiện của consumer. */
export type ConsumeOutcome = 'ok' | 'retry' | 'dead_letter';

export interface ConsumerMetrics {
  record(
    outcome: ConsumeOutcome,
    attributes: { group: string; stream: string },
    durationSeconds?: number,
  ): void;
}

/**
 * Số đo dây chuyền sự kiện (TF122): mỗi group, mỗi stream đã xử lý xong, phải thử lại, vào dead-letter bao nhiêu,
 * xử lý mất bao lâu. API HTTP chạy bình thường không nói được consumer có đang làm việc hay không; số này thì nói được.
 * OTel chưa bật thì meter là no-op, không tốn gì. Tạo lúc dựng consumer (sau khi SDK đã chạy), vì API metrics
 * không có meter proxy: lấy meter trước khi SDK đăng ký thì mãi là no-op.
 */
export function createConsumerMetrics(): ConsumerMetrics {
  const meter = metrics.getMeter('tripflix-event-bus');
  const processed = meter.createCounter('tripflix.events.processed', {
    description: 'Sự kiện consumer đã xử lý, theo kết quả: ok, retry (lỗi, sẽ giao lại), dead_letter',
  });
  const duration = meter.createHistogram('tripflix.events.handle.duration', {
    unit: 's',
    description: 'Thời gian handler xử lý một sự kiện',
    advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30] },
  });
  return {
    record(outcome, { group, stream }, durationSeconds) {
      const attributes: Attributes = { 'tripflix.consumer.group': group, 'tripflix.stream': stream };
      processed.add(1, { ...attributes, 'tripflix.outcome': outcome });
      if (durationSeconds !== undefined) duration.record(durationSeconds, attributes);
    },
  };
}

/**
 * Gauge sức khoẻ dây chuyền (TF122), đọc từ ảnh chụp Redis mỗi lần OTel thu số (15 giây):
 * lag (chưa đọc), pending (đọc chưa xong), số consumer còn hoạt động theo group và stream, độ dài dead-letter.
 * Nhiều replica cùng phát một số: truy vấn dùng max. Đọc Redis lỗi thì bỏ lượt đó, không làm hỏng các số khác.
 */
export function registerPipelineGauges(readSnapshot: () => Promise<PipelineSnapshot>): void {
  const meter = metrics.getMeter('tripflix-event-bus');
  const lag = meter.createObservableGauge('tripflix.events.lag', { description: 'Sự kiện group chưa đọc' });
  const pending = meter.createObservableGauge('tripflix.events.pending', {
    description: 'Sự kiện group đã đọc, chưa XACK',
  });
  const active = meter.createObservableGauge('tripflix.events.consumers.active', {
    description: 'Số consumer còn hoạt động của group trên stream',
  });
  const deadLetter = meter.createObservableGauge('tripflix.events.dead_letter.length', {
    description: 'Số bản ghi trong stream:dead-letter',
  });
  meter.addBatchObservableCallback(
    async (observer) => {
      let snapshot: PipelineSnapshot;
      try {
        snapshot = await readSnapshot();
      } catch {
        return;
      }
      for (const stream of snapshot.streams) {
        for (const group of stream.groups) {
          const attributes: Attributes = {
            'tripflix.consumer.group': group.name,
            'tripflix.stream': stream.stream,
          };
          if (group.lag !== null) observer.observe(lag, group.lag, attributes);
          observer.observe(pending, group.pending, attributes);
          observer.observe(
            active,
            group.consumers.filter((consumer) => isConsumerActive(consumer, group.name)).length,
            attributes,
          );
        }
      }
      observer.observe(deadLetter, snapshot.deadLetter.length);
    },
    [lag, pending, active, deadLetter],
  );
}
