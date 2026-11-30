import type { EventEnvelope } from '@tripflix/contracts';
import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { conversionRate, toBookingFunnelRecord } from './booking-funnel.js';

const user = '11111111-1111-4111-8111-111111111111';
const anon = '22222222-2222-4222-8222-222222222222';
const post = '33333333-3333-4333-8333-333333333333';
const order = '55555555-5555-4555-8555-555555555555';

const envelope = (type: string, payload: Record<string, unknown>): EventEnvelope => ({
  eventId: '44444444-4444-4444-8444-444444444444',
  type,
  version: 1,
  occurredAt: '2026-11-29T10:00:00.000Z',
  producer: 'test',
  payload,
});

const view = (extra: Record<string, unknown> = {}) =>
  envelope('content.post.viewed', {
    postId: post,
    viewerId: user,
    anonId: null,
    watchedMs: 20_000,
    durationSec: 30,
    isQualified: true,
    surface: 'reels',
    ...extra,
  });

const click = (extra: Record<string, unknown> = {}) =>
  envelope('content.post.booking_clicked', {
    postId: post,
    viewerId: null,
    anonId: anon,
    hotelId: 'vinpearl-nha-trang',
    surface: 'reels_trip_plan',
    ...extra,
  });

const paid = (sourcePostId: string | null) =>
  envelope('commerce.order.paid', {
    orderId: order,
    userId: user,
    total: 2_400_000,
    sourcePostId,
    items: [
      { productType: 'flight', productId: 'VN123', date: '2026-12-01', nights: 1, qty: 1 },
      { productType: 'room', productId: 'room-deluxe', date: '2026-12-01', nights: 2, qty: 1 },
    ],
  });

describe('toBookingFunnelRecord (TF122)', () => {
  it('xem đủ điều kiện là bước view của người đã đăng nhập', () => {
    expect(toBookingFunnelRecord(view())).toMatchObject({
      stage: 'view',
      postId: post,
      actorKey: `u:${user}`,
      userId: user,
      surface: 'reels',
      occurredAt: new Date('2026-11-29T10:00:00.000Z'),
    });
  });

  it('xem chưa đủ điều kiện thì không tính', () => {
    expect(toBookingFunnelRecord(view({ isQualified: false, watchedMs: 2_000 }))).toBeNull();
  });

  it('bấm Đặt của khách được tính theo anonId, giữ khách sạn', () => {
    expect(toBookingFunnelRecord(click())).toMatchObject({
      stage: 'click',
      actorKey: `a:${anon}`,
      userId: null,
      hotelId: 'vinpearl-nha-trang',
      surface: 'reels_trip_plan',
    });
  });

  it('khách không gửi mã thiết bị: vẫn có lượt, không có người', () => {
    expect(toBookingFunnelRecord(click({ anonId: null }))).toMatchObject({ stage: 'click', actorKey: null });
  });

  it('đơn đã trả từ bài là bước order, lấy tổng tiền và phòng đầu tiên', () => {
    expect(toBookingFunnelRecord(paid(post))).toMatchObject({
      stage: 'order',
      postId: post,
      orderId: order,
      amount: 2_400_000,
      hotelId: 'room-deluxe',
      actorKey: `u:${user}`,
    });
  });

  it('đơn không có bài nguồn thì không thuộc phễu Reels', () => {
    expect(toBookingFunnelRecord(paid(null))).toBeNull();
    expect(toBookingFunnelRecord(paid('  '))).toBeNull();
  });

  it('đơn huỷ là bước cancel theo orderId, không gắn bài', () => {
    const record = toBookingFunnelRecord(
      envelope('commerce.order.cancelled', {
        orderId: order,
        userId: user,
        total: 2_400_000,
        refundAmount: 2_000_000,
        feeAmount: 400_000,
        confirmationCode: null,
        contactName: null,
        contactEmail: null,
      }),
    );
    expect(record).toMatchObject({ stage: 'cancel', orderId: order, postId: null });
  });

  it('sự kiện khác loại thì bỏ qua', () => {
    expect(toBookingFunnelRecord(envelope('content.post.shared', { postId: post, userId: user }))).toBeNull();
  });

  it('đúng loại nhưng sai hợp đồng thì ném ZodError', () => {
    expect(() => toBookingFunnelRecord(click({ surface: 'home' }))).toThrow(ZodError);
  });
});

describe('conversionRate', () => {
  it('chia theo số người, không vượt 100%, bước trước không có ai thì null', () => {
    expect(conversionRate(5, 20)).toBe(0.25);
    expect(conversionRate(3, 2)).toBe(1);
    expect(conversionRate(1, 0)).toBeNull();
  });
});
