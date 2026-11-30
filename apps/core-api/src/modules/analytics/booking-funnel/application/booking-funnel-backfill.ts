import { eventEnvelopeSchema, type EventEnvelope } from '@tripflix/contracts';
import { ZodError } from 'zod';
import { toBookingFunnelRecord } from '../domain/booking-funnel.js';

type StreamEntry = [id: string, fields: string[]];

/** Phần của ioredis mà việc đọc lại cần: XRANGE có COUNT. */
export interface StreamRangeReader {
  xrange(stream: string, start: string, end: string, count: 'COUNT', limit: number): Promise<StreamEntry[]>;
}

export interface BackfillOptions {
  reader: StreamRangeReader;
  stream: string;
  /** Ghi một sự kiện, trả về có ghi mới hay không. Mặc định là BookingFunnelUseCases.record. */
  record: (event: EventEnvelope) => Promise<boolean>;
  /** Chỉ đếm, không ghi. */
  isDryRun?: boolean;
  batchSize?: number;
}

export interface BackfillReport {
  /** Bản ghi đọc được trong stream. */
  read: number;
  /** Sự kiện thuộc phễu (xem đủ điều kiện, bấm Đặt, đơn). */
  matched: number;
  /** Dòng mới được ghi; số còn lại của matched đã có từ trước. */
  inserted: number;
  /** Bản ghi không đọc được hoặc sai hợp đồng, bỏ qua. */
  invalid: number;
  firstId: string | null;
  lastId: string | null;
}

/**
 * Đọc lại một stream từ đầu và ghi các bước phễu còn thiếu (TF122). Dùng một lần cho sự kiện phát trước khi
 * consumer biết ghi phễu: lúc đó consumer đã XACK rồi bỏ qua, group không giao lại được.
 * Ghi theo eventId nên chạy lại bao nhiêu lần cũng không trùng.
 */
export async function backfillBookingFunnel(options: BackfillOptions): Promise<BackfillReport> {
  const { reader, stream, record, isDryRun = false, batchSize = 500 } = options;
  const report: BackfillReport = {
    read: 0,
    matched: 0,
    inserted: 0,
    invalid: 0,
    firstId: null,
    lastId: null,
  };
  let start = '-';
  for (;;) {
    const entries = await reader.xrange(stream, start, '+', 'COUNT', batchSize);
    for (const [id, fields] of entries) {
      report.read += 1;
      report.firstId ??= id;
      report.lastId = id;
      const event = parseEvent(fields);
      if (!event) {
        report.invalid += 1;
        continue;
      }
      try {
        if (!toBookingFunnelRecord(event)) continue;
      } catch (err) {
        if (!(err instanceof ZodError)) throw err;
        report.invalid += 1;
        continue;
      }
      report.matched += 1;
      if (!isDryRun && (await record(event))) report.inserted += 1;
    }
    if (entries.length < batchSize) return report;
    // "(" là bắt đầu không gồm id đó (Redis 6.2+): trang sau đi tiếp từ sau bản ghi cuối.
    start = `(${entries[entries.length - 1]![0]}`;
  }
}

function parseEvent(fields: string[]): EventEnvelope | null {
  const raw = fields[fields.indexOf('event') + 1];
  if (fields.indexOf('event') < 0 || raw === undefined) return null;
  try {
    return eventEnvelopeSchema.parse(JSON.parse(raw)) as EventEnvelope;
  } catch {
    return null;
  }
}
