import type { EventEnvelope } from '@tripflix/contracts';
import { describe, expect, it } from 'vitest';
import { backfillBookingFunnel, type StreamRangeReader } from './booking-funnel-backfill.js';

const post = '33333333-3333-4333-8333-333333333333';
let seq = 0;
const envelope = (type: string, payload: Record<string, unknown>): EventEnvelope => ({
  eventId: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
  type,
  version: 1,
  occurredAt: '2026-11-25T10:00:00.000Z',
  producer: 'test',
  payload,
});
const click = () =>
  envelope('content.post.booking_clicked', {
    postId: post,
    viewerId: null,
    anonId: null,
    hotelId: null,
    surface: 'reels_trip_plan',
  });
const view = (isQualified: boolean) =>
  envelope('content.post.viewed', {
    postId: post,
    viewerId: null,
    anonId: null,
    watchedMs: 20_000,
    durationSec: 30,
    isQualified,
    surface: 'reels',
  });

/** Stream giả theo đúng ngữ nghĩa XRANGE: "-" là đầu, "(id" là sau id đó. */
function fakeStream(events: (EventEnvelope | string)[]) {
  const entries = events.map((event, index): [string, string[]] => [
    `${1000 + index}-0`,
    ['event', typeof event === 'string' ? event : JSON.stringify(event)],
  ]);
  const calls: string[] = [];
  const reader: StreamRangeReader = {
    xrange: async (_stream, start, _end, _count, limit) => {
      calls.push(start);
      const from = start === '-' ? 0 : entries.findIndex(([id]) => id === start.slice(1)) + 1;
      return entries.slice(from, from + limit);
    },
  };
  return { reader, calls };
}

describe('backfillBookingFunnel (TF122)', () => {
  it('đi hết stream theo trang, chỉ ghi sự kiện thuộc phễu, đếm dòng mới và bản ghi hỏng', async () => {
    const recorded: string[] = [];
    const events = [
      click(),
      view(true),
      view(false),
      envelope('content.post.shared', { postId: post }),
      '{hỏng',
      click(),
    ];
    const { reader, calls } = fakeStream(events);

    const report = await backfillBookingFunnel({
      reader,
      stream: 'stream:app-events',
      batchSize: 2,
      // Sự kiện thứ hai đã có từ trước: trả false.
      record: async (event) => (recorded.push(event.eventId), recorded.length !== 2),
    });

    expect(calls).toEqual(['-', '(1001-0', '(1003-0', '(1005-0']);
    expect(report).toEqual({
      read: 6,
      matched: 3,
      inserted: 2,
      invalid: 1,
      firstId: '1000-0',
      lastId: '1005-0',
    });
    expect(recorded).toHaveLength(3);
  });

  it('chạy thử chỉ đếm, không ghi', async () => {
    const { reader } = fakeStream([click(), click()]);
    let writes = 0;
    const report = await backfillBookingFunnel({
      reader,
      stream: 'stream:app-events',
      isDryRun: true,
      record: async () => ((writes += 1), true),
    });
    expect(writes).toBe(0);
    expect(report).toMatchObject({ read: 2, matched: 2, inserted: 0 });
  });

  it('sự kiện đúng loại nhưng sai hợp đồng thì tính là hỏng, không dừng', async () => {
    const bad = envelope('content.post.booking_clicked', { postId: post, surface: 'home' });
    const { reader } = fakeStream([bad, click()]);
    const report = await backfillBookingFunnel({ reader, stream: 's', record: async () => true });
    expect(report).toMatchObject({ read: 2, matched: 1, inserted: 1, invalid: 1 });
  });

  it('lỗi database thì dừng và ném ra, để chạy lại sau', async () => {
    const { reader } = fakeStream([click()]);
    await expect(
      backfillBookingFunnel({
        reader,
        stream: 's',
        record: async () => {
          throw new Error('pool timeout');
        },
      }),
    ).rejects.toThrow('pool timeout');
  });

  it('stream rỗng: không có gì', async () => {
    const { reader } = fakeStream([]);
    expect(await backfillBookingFunnel({ reader, stream: 's', record: async () => true })).toEqual({
      read: 0,
      matched: 0,
      inserted: 0,
      invalid: 0,
      firstId: null,
      lastId: null,
    });
  });
});
