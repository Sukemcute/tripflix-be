import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { EventEnvelope } from '@tripflix/contracts';
import { createDb, createPool } from '@tripflix/db';
import { migrateModule, startPostgres, type PostgresFixture } from '@tripflix/testing';
import type pg from 'pg';
import { BookingFunnelUseCases } from './application/booking-funnel.use-cases.js';
import { DrizzleBookingFunnelStore } from './infra/drizzle-booking-funnel.store.js';

const alice = '11111111-1111-4111-8111-111111111111';
const bob = '22222222-2222-4222-8222-222222222222';
const guest = '66666666-6666-4666-8666-666666666666';
const postA = '33333333-3333-4333-8333-333333333333';
const postB = '44444444-4444-4444-8444-444444444444';
const orderKept = '55555555-5555-4555-8555-555555555555';
const orderCancelled = '77777777-7777-4777-8777-777777777777';

const event = (
  type: string,
  at: string,
  payload: Record<string, unknown>,
  eventId: string = randomUUID(),
): EventEnvelope => ({
  eventId,
  type,
  version: 1,
  occurredAt: at,
  producer: 'test',
  payload,
});

const view = (
  at: string,
  postId: string,
  viewerId: string | null,
  anonId: string | null = null,
  isQualified = true,
) =>
  event('content.post.viewed', at, {
    postId,
    viewerId,
    anonId,
    watchedMs: 20_000,
    durationSec: 30,
    isQualified,
    surface: 'reels',
  });
const click = (at: string, postId: string, viewerId: string | null, anonId: string | null = null) =>
  event('content.post.booking_clicked', at, {
    postId,
    viewerId,
    anonId,
    hotelId: 'vinpearl-nha-trang',
    surface: 'reels_trip_plan',
  });
const paid = (at: string, orderId: string, userId: string, sourcePostId: string | null, total: number) =>
  event('commerce.order.paid', at, {
    orderId,
    userId,
    total,
    sourcePostId,
    items: [{ productType: 'room', productId: 'room-deluxe', date: '2026-12-01', nights: 2, qty: 1 }],
  });

describe('Phễu Reels → bấm Đặt → đơn: SQL thật trên PostgreSQL (TF122)', () => {
  let postgres: PostgresFixture | undefined;
  let pool: pg.Pool | undefined;
  let funnel: BookingFunnelUseCases;
  let store: DrizzleBookingFunnelStore;
  const duplicatedClick = click('2026-11-28T03:00:00.000Z', postA, alice);

  beforeAll(async () => {
    postgres = await startPostgres();
    const url = postgres.buildModuleUrl('analytics');
    await migrateModule({
      url,
      module: 'analytics',
      migrationsFolder: fileURLToPath(new URL('../db/migrations', import.meta.url)),
    });
    pool = createPool({ url, max: 3, applicationName: 'analytics-booking-funnel-test' });
    store = new DrizzleBookingFunnelStore(createDb(pool));
    funnel = new BookingFunnelUseCases(store);

    // Bài A: 3 người xem (alice, bob, khách), 2 người bấm Đặt (alice hai lần, khách), 1 đơn giữ + 1 đơn bị huỷ.
    await funnel.record(view('2026-11-28T02:00:00.000Z', postA, alice));
    await funnel.record(view('2026-11-28T02:05:00.000Z', postA, alice));
    await funnel.record(view('2026-11-28T02:10:00.000Z', postA, bob));
    await funnel.record(view('2026-11-28T02:20:00.000Z', postA, null, guest));
    await funnel.record(view('2026-11-28T02:30:00.000Z', postA, bob, null, false));
    await funnel.record(duplicatedClick);
    await funnel.record(click('2026-11-28T03:05:00.000Z', postA, alice));
    await funnel.record(click('2026-11-28T03:10:00.000Z', postA, null, guest));
    await funnel.record(paid('2026-11-28T04:00:00.000Z', orderKept, alice, postA, 2_400_000));
    await funnel.record(paid('2026-11-28T04:30:00.000Z', orderCancelled, bob, postA, 1_000_000));
    // Huỷ sau khoảng thời gian vẫn trừ đơn khỏi phễu.
    await funnel.record(
      event('commerce.order.cancelled', '2026-12-05T01:00:00.000Z', {
        orderId: orderCancelled,
        userId: bob,
        total: 1_000_000,
        refundAmount: 1_000_000,
        feeAmount: 0,
        confirmationCode: null,
        contactName: null,
        contactEmail: null,
      }),
    );
    // Bài B: chỉ được xem, không ai bấm Đặt; xem lúc 17:30 UTC tính sang ngày 29 giờ Việt Nam.
    await funnel.record(view('2026-11-28T17:30:00.000Z', postB, bob));
    // Đơn không đến từ bài: không thuộc phễu.
    await funnel.record(paid('2026-11-28T05:00:00.000Z', randomUUID(), bob, null, 500_000));
  });
  afterAll(async () => {
    await pool?.end();
    await postgres?.stop();
  });

  const window = { from: new Date('2026-11-27T17:00:00Z'), to: new Date('2026-11-29T17:00:00Z') };

  it('sự kiện giao lại không đếm hai lần', async () => {
    expect(await funnel.record(duplicatedClick)).toBe(false);
  });

  it('commerce phát order.paid lần nữa cho cùng đơn (eventId khác): không ghi thêm, doanh thu không nhân đôi', async () => {
    expect(await funnel.record(paid('2026-11-28T04:01:00.000Z', orderKept, alice, postA, 2_400_000))).toBe(false);
    expect((await store.totals(window)).revenue).toBe(2_400_000);
  });

  it('đếm lượt và người từng bước, trừ đơn đã huỷ, cộng doanh thu', async () => {
    expect(await store.totals(window)).toEqual({
      views: { events: 5, people: 3 },
      clicks: { events: 3, people: 2 },
      orders: { events: 1, people: 1 },
      revenue: 2_400_000,
      postsWithClicks: 1,
    });
  });

  it('theo ngày giờ Việt Nam, cũ trước', async () => {
    expect(await store.daily(window)).toEqual([
      { date: '2026-11-28', views: 4, clicks: 3, orders: 1 },
      { date: '2026-11-29', views: 1, clicks: 0, orders: 0 },
    ]);
  });

  it('top bài chỉ gồm bài có lượt bấm Đặt hoặc đơn', async () => {
    expect(await store.topPosts(window, 10)).toEqual([
      { postId: postA, views: 4, clicks: 3, orders: 1, revenue: 2_400_000 },
    ]);
  });

  it('dọn dữ liệu cũ theo mốc', async () => {
    const deleted = await store.purgeBefore(new Date('2026-11-28T17:00:00Z'));
    expect(deleted).toBe(9);
    expect((await store.totals(window)).views).toEqual({ events: 1, people: 1 });
  });
});
