import type { Redis } from 'ioredis';
import { STREAMS, type StreamName } from './index.js';

export interface ConsumerInfo {
  name: string;
  /** Sự kiện đã giao cho consumer này mà chưa XACK. */
  pending: number;
  /** Mili giây từ lần gần nhất consumer gọi Redis (đọc hoặc lấy lại việc). Consumer còn chạy thì gọi vài giây một lần. */
  idleMs: number;
}

export interface GroupInfo {
  name: string;
  /**
   * Sự kiện đã vào stream mà group chưa đọc. Null khi Redis không đếm được, chủ yếu khi trong đoạn group chưa đọc
   * có bản ghi bị XDEL. Khi đó dùng `hasUndelivered` để biết còn việc hay không.
   */
  lag: number | null;
  /** Stream còn sự kiện mới hơn sự kiện cuối group đã nhận (so id). Đúng cả khi `lag` là null. */
  hasUndelivered: boolean;
  /** Sự kiện group đã đọc nhưng chưa XACK. */
  pending: number;
  /** Thời điểm (ms) của sự kiện cuối cùng group đã nhận, lấy từ id của Redis; null khi chưa nhận gì. */
  lastDeliveredAt: number | null;
  consumers: ConsumerInfo[];
}

export interface StreamHealth {
  stream: StreamName;
  length: number;
  groups: GroupInfo[];
}

export interface DeadLetterEntry {
  id: string;
  at: number;
  group: string | null;
  stream: string | null;
  type: string | null;
  reason: string | null;
}

export interface PipelineSnapshot {
  readAt: number;
  streams: StreamHealth[];
  deadLetter: {
    length: number;
    /** Đếm theo group trong tối đa `deadLetterSample` bản ghi mới nhất. */
    byGroup: Record<string, number>;
    recent: DeadLetterEntry[];
  };
}

export interface ReadPipelineOptions {
  streams?: StreamName[];
  deadLetterSample?: number;
  recentLimit?: number;
}

type Flat = (string | number | null)[];

/** Redis trả XINFO dạng [khoá, giá trị, khoá, giá trị…]. */
function toRecord(row: Flat): Record<string, string | number | null> {
  const record: Record<string, string | number | null> = {};
  for (let i = 0; i + 1 < row.length; i += 2) record[String(row[i])] = row[i + 1] ?? null;
  return record;
}

const asNumber = (value: unknown): number => Number(value ?? 0);
/** Id Redis dạng "<ms>-<seq>"; "0-0" là chưa nhận gì. */
const idTime = (id: unknown): number | null => {
  const ms = Number(String(id ?? '').split('-')[0]);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

/** So hai id Redis "<ms>-<seq>": âm khi a cũ hơn b. */
export function compareStreamIds(a: string, b: string): number {
  const [aMs = 0n, aSeq = 0n] = a.split('-').map((part) => BigInt(part || '0'));
  const [bMs = 0n, bSeq = 0n] = b.split('-').map((part) => BigInt(part || '0'));
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;
  if (aSeq !== bSeq) return aSeq < bSeq ? -1 : 1;
  return 0;
}

/** Consumer còn chạy gọi Redis vài giây một lần (XREADGROUP BLOCK, XAUTOCLAIM). */
export const CONSUMER_ALIVE_MS = 60_000;
/**
 * Consumer đang giữ việc mà quá lâu không gọi Redis thì coi là đã chết. Mặc định 2 phút: handler của các group dùng
 * claimIdleMs mặc định 60 giây, chạy lâu hơn thế thì replica khác đã lấy lại việc. Ngưỡng 15 phút trước đây làm
 * core-analytics chết giữa lúc xử lý vẫn báo xanh suốt 15 phút.
 */
export const CONSUMER_BUSY_MAX_MS = 2 * 60_000;
/**
 * Group có handler chạy lâu có chủ đích: video-worker chuyển mã cả phút và tự đặt claimIdleMs dài.
 * Group nào có handler chạy quá CONSUMER_BUSY_MAX_MS (2 phút) phải khai báo ở đây, kèm claimIdleMs dài tương ứng;
 * không thì trang Hệ thống báo group đó stalled khi đang chạy bình thường.
 */
export const CONSUMER_BUSY_MAX_MS_BY_GROUP: Readonly<Record<string, number>> = {
  'video-worker': 15 * 60_000,
};

export function busyMaxMsOf(group?: string): number {
  return (group === undefined ? undefined : CONSUMER_BUSY_MAX_MS_BY_GROUP[group]) ?? CONSUMER_BUSY_MAX_MS;
}

/**
 * Consumer còn hoạt động: mới gọi Redis gần đây, hoặc đang giữ việc chưa quá ngưỡng của group.
 * Không truyền group thì dùng ngưỡng mặc định (giữ cách gọi cũ một tham số).
 */
export function isConsumerActive(consumer: ConsumerInfo, group?: string): boolean {
  return (
    consumer.idleMs < CONSUMER_ALIVE_MS || (consumer.pending > 0 && consumer.idleMs < busyMaxMsOf(group))
  );
}

const isMissingKey = (err: unknown) => err instanceof Error && /no such key/i.test(err.message);

/**
 * Chụp sức khoẻ dây chuyền sự kiện từ Redis (TF122): mỗi stream có những group nào, còn bao nhiêu sự kiện chưa đọc (lag),
 * đọc rồi chưa xong (pending), consumer nào còn hoạt động, và dead-letter. Chỉ đọc, không đổi gì trong Redis.
 */
export async function readPipelineSnapshot(
  redis: Redis,
  options: ReadPipelineOptions = {},
): Promise<PipelineSnapshot> {
  const streams = options.streams ?? Object.values(STREAMS).filter((s) => s !== STREAMS.deadLetter);
  const sample = options.deadLetterSample ?? 500;
  const recentLimit = options.recentLimit ?? 10;

  const streamHealth = await Promise.all(
    streams.map(async (stream): Promise<StreamHealth> => {
      let groupRows: Flat[] = [];
      let streamRow: Record<string, string | number | null>;
      try {
        groupRows = (await redis.xinfo('GROUPS', stream)) as Flat[];
        streamRow = toRecord((await redis.xinfo('STREAM', stream)) as Flat);
      } catch (err) {
        if (!isMissingKey(err)) throw err;
        return { stream, length: 0, groups: [] };
      }
      const length = asNumber(streamRow.length);
      const lastGeneratedId = String(streamRow['last-generated-id'] ?? '0-0');
      const groups = await Promise.all(
        groupRows.map(async (raw): Promise<GroupInfo> => {
          const row = toRecord(raw);
          const name = String(row.name);
          const consumerRows = (await redis.xinfo('CONSUMERS', stream, name)) as Flat[];
          return {
            name,
            lag: row.lag === null || row.lag === undefined ? null : asNumber(row.lag),
            hasUndelivered: compareStreamIds(String(row['last-delivered-id'] ?? '0-0'), lastGeneratedId) < 0,
            pending: asNumber(row.pending),
            lastDeliveredAt: idTime(row['last-delivered-id']),
            consumers: consumerRows.map((consumerRaw) => {
              const consumer = toRecord(consumerRaw);
              return {
                name: String(consumer.name),
                pending: asNumber(consumer.pending),
                idleMs: asNumber(consumer.idle),
              };
            }),
          };
        }),
      );
      return { stream, length, groups };
    }),
  );

  const deadLetterLength = await redis.xlen(STREAMS.deadLetter);
  const entries =
    deadLetterLength > 0 ? await redis.xrevrange(STREAMS.deadLetter, '+', '-', 'COUNT', sample) : [];
  const byGroup: Record<string, number> = {};
  const recent: DeadLetterEntry[] = [];
  for (const [id, fields] of entries) {
    const record = toRecord(fields);
    const group = typeof record.group === 'string' ? record.group : null;
    byGroup[group ?? 'unknown'] = (byGroup[group ?? 'unknown'] ?? 0) + 1;
    if (recent.length < recentLimit) {
      recent.push({
        id,
        at: idTime(id) ?? 0,
        group,
        stream: typeof record.stream === 'string' ? record.stream : null,
        type: eventTypeOf(record.event),
        reason: typeof record.reason === 'string' ? record.reason.slice(0, 300) : null,
      });
    }
  }

  return {
    readAt: Date.now(),
    streams: streamHealth,
    deadLetter: { length: deadLetterLength, byGroup, recent },
  };
}

/** Chỉ lấy loại sự kiện, không trả payload (có thể có thông tin cá nhân). */
function eventTypeOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as { type?: unknown };
    return typeof parsed.type === 'string' ? parsed.type.slice(0, 100) : null;
  } catch {
    return null;
  }
}
