import { isConsumerActive, type GroupInfo, type PipelineSnapshot } from '@tripflix/event-bus';

/** Từ ngưỡng này trở lên coi là chậm: group đọc không kịp sự kiện mới. */
export const LAG_WARN = 100;

/**
 * Trạng thái một group trên một stream (TF122):
 * - ok: có consumer chạy, tồn đọng nhỏ
 * - lagging: có consumer chạy nhưng tồn đọng từ LAG_WARN trở lên
 * - stalled: còn việc mà không consumer nào chạy. Đây là ca "API vẫn bình thường mà báo cáo âm thầm thiếu số".
 * - idle: không consumer nào chạy và không còn việc (tắt có chủ đích hoặc chưa có sự kiện)
 */
export const PIPELINE_STATUSES = ['ok', 'lagging', 'stalled', 'idle'] as const;
export type PipelineStatus = (typeof PIPELINE_STATUSES)[number];

const SEVERITY: Record<PipelineStatus, number> = { ok: 0, idle: 1, lagging: 2, stalled: 3 };

export interface PipelineGroupHealth {
  stream: string;
  group: string;
  status: PipelineStatus;
  lag: number | null;
  pending: number;
  activeConsumers: number;
  totalConsumers: number;
  /** Mili giây kể từ sự kiện cuối cùng group nhận; null khi chưa nhận gì. */
  lastDeliveredAgoMs: number | null;
}

export interface PipelineHealth {
  readAt: number;
  /** Trạng thái xấu nhất trong các group. */
  status: PipelineStatus;
  groups: PipelineGroupHealth[];
  deadLetter: PipelineSnapshot['deadLetter'];
}

export function classifyGroup(group: GroupInfo): Pick<PipelineGroupHealth, 'status' | 'activeConsumers'> {
  const activeConsumers = group.consumers.filter((consumer) => isConsumerActive(consumer, group.name)).length;
  // lag null (Redis không đếm được): biết còn việc nhờ so id, tính là 1 để không xếp nhầm stalled thành idle.
  const unread = group.lag ?? (group.hasUndelivered ? 1 : 0);
  const backlog = unread + group.pending;
  if (activeConsumers === 0) return { status: backlog > 0 ? 'stalled' : 'idle', activeConsumers };
  return { status: backlog >= LAG_WARN ? 'lagging' : 'ok', activeConsumers };
}

/** Đổi ảnh chụp Redis thành bảng sức khoẻ, group tệ nhất lên đầu. */
export function toPipelineHealth(snapshot: PipelineSnapshot): PipelineHealth {
  const groups = snapshot.streams.flatMap((stream) =>
    stream.groups.map((group): PipelineGroupHealth => ({
      stream: stream.stream,
      group: group.name,
      ...classifyGroup(group),
      lag: group.lag,
      pending: group.pending,
      totalConsumers: group.consumers.length,
      lastDeliveredAgoMs:
        group.lastDeliveredAt === null ? null : Math.max(0, snapshot.readAt - group.lastDeliveredAt),
    })),
  );
  groups.sort(
    (a, b) =>
      SEVERITY[b.status] - SEVERITY[a.status] ||
      a.group.localeCompare(b.group) ||
      a.stream.localeCompare(b.stream),
  );
  const status = groups.reduce<PipelineStatus>(
    (worst, g) => (SEVERITY[g.status] > SEVERITY[worst] ? g.status : worst),
    'ok',
  );
  return { readAt: snapshot.readAt, status, groups, deadLetter: snapshot.deadLetter };
}
