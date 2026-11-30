import type { ConsumerInfo, GroupInfo, PipelineSnapshot } from '@tripflix/event-bus';
import { describe, expect, it } from 'vitest';
import { classifyGroup, LAG_WARN, toPipelineHealth } from './pipeline-health.js';

const alive: ConsumerInfo = { name: 'core-api-1', pending: 0, idleMs: 3_000 };
const dead: ConsumerInfo = { name: 'core-api-old', pending: 0, idleMs: 10 * 60_000 };
const busy: ConsumerInfo = { name: 'video-worker-1', pending: 1, idleMs: 4 * 60_000 };

const group = (extra: Partial<GroupInfo>): GroupInfo => ({
  name: 'core-analytics',
  lag: 0,
  hasUndelivered: false,
  pending: 0,
  lastDeliveredAt: 1_000,
  consumers: [alive],
  ...extra,
});

describe('classifyGroup (TF122)', () => {
  it('có consumer chạy, tồn đọng nhỏ: ok', () => {
    expect(classifyGroup(group({ lag: 3 }))).toEqual({ status: 'ok', activeConsumers: 1 });
  });

  it('có consumer chạy nhưng tồn từ ngưỡng trở lên: lagging', () => {
    expect(classifyGroup(group({ lag: LAG_WARN - 1, pending: 1 })).status).toBe('lagging');
  });

  it('consumer chết (lâu không gọi Redis) mà còn việc: stalled, dù API vẫn trả bình thường', () => {
    expect(classifyGroup(group({ lag: 5, consumers: [dead] }))).toEqual({
      status: 'stalled',
      activeConsumers: 0,
    });
  });

  it('không consumer nào chạy và hết việc: idle', () => {
    expect(classifyGroup(group({ consumers: [] })).status).toBe('idle');
  });

  it('consumer đang giữ việc lâu (chuyển mã video) vẫn tính là còn chạy', () => {
    expect(classifyGroup(group({ name: 'video-worker', pending: 1, consumers: [busy] })).status).toBe('ok');
  });

  it('lag null (stream đã cắt bớt) chỉ tính pending', () => {
    expect(classifyGroup(group({ lag: null, pending: 2, consumers: [dead] })).status).toBe('stalled');
  });

  it('core-analytics chết khi đang giữ việc: stalled sau 2 phút, không chờ 15 phút như video-worker', () => {
    const diedHolding: ConsumerInfo = { name: 'core-api-old', pending: 3, idleMs: 3 * 60_000 };
    expect(classifyGroup(group({ pending: 3, consumers: [diedHolding] }))).toEqual({
      status: 'stalled',
      activeConsumers: 0,
    });
    expect(classifyGroup(group({ name: 'video-worker', pending: 3, consumers: [diedHolding] })).status).toBe('ok');
  });

  it('lag null, pending 0 nhưng stream còn sự kiện chưa giao, consumer chết: stalled chứ không phải idle', () => {
    expect(classifyGroup(group({ lag: null, hasUndelivered: true, consumers: [dead] })).status).toBe('stalled');
    expect(classifyGroup(group({ lag: null, hasUndelivered: false, consumers: [dead] })).status).toBe('idle');
  });
});

describe('toPipelineHealth', () => {
  it('group tệ nhất lên đầu, trạng thái chung là trạng thái xấu nhất', () => {
    const snapshot: PipelineSnapshot = {
      readAt: 61_000,
      streams: [
        {
          stream: 'stream:core.content',
          length: 10,
          groups: [group({ name: 'notification' }), group({ lag: 7, consumers: [dead] })],
        },
        {
          stream: 'stream:media',
          length: 1,
          groups: [group({ name: 'video-worker', lastDeliveredAt: null, consumers: [] })],
        },
      ],
      deadLetter: { length: 0, byGroup: {}, recent: [] },
    };

    const health = toPipelineHealth(snapshot);

    expect(health.status).toBe('stalled');
    expect(health.groups.map((g) => [g.group, g.status])).toEqual([
      ['core-analytics', 'stalled'],
      ['video-worker', 'idle'],
      ['notification', 'ok'],
    ]);
    expect(health.groups[0]).toMatchObject({
      stream: 'stream:core.content',
      lag: 7,
      totalConsumers: 1,
      lastDeliveredAgoMs: 60_000,
    });
    expect(health.groups[1]!.lastDeliveredAgoMs).toBeNull();
  });

  it('không có group nào: ok', () => {
    expect(
      toPipelineHealth({ readAt: 0, streams: [], deadLetter: { length: 0, byGroup: {}, recent: [] } }).status,
    ).toBe('ok');
  });
});
