import {
  CommerceOrderCancelledV1Schema,
  CommerceOrderPaidV1Schema,
  ContentPostBookingClickedV1Schema,
  ContentPostViewedV1Schema,
  type EventEnvelope,
} from '@tripflix/contracts';

/**
 * Các bước của phễu Reels → đặt chỗ (TF122):
 * - view: xem đủ điều kiện một bài (content.post.viewed, isQualified)
 * - click: bấm "Đặt" trên lộ trình gắn bài (content.post.booking_clicked)
 * - order: đơn đã trả có nguồn là một bài (commerce.order.paid, sourcePostId khác null)
 * - cancel: đơn đã trả bị huỷ (commerce.order.cancelled); chỉ dùng để trừ đơn ở bước order
 */
export const FUNNEL_STAGES = ['view', 'click', 'order', 'cancel'] as const;
export type FunnelStage = (typeof FUNNEL_STAGES)[number];

/** Giữ 90 ngày như dữ liệu hành vi. */
export const BOOKING_FUNNEL_RETENTION_DAYS = 90;

export interface BookingFunnelRecord {
  /** eventId: sự kiện giao lại không đếm trùng. */
  id: string;
  stage: FunnelStage;
  occurredAt: Date;
  /** Bài gắn với bước. Null với bước cancel (sự kiện huỷ không mang bài). */
  postId: string | null;
  /**
   * Người làm bước, để đếm số người khác nhau: `u:<userId>` khi đã đăng nhập, `a:<anonId>` khi là khách có mã thiết bị.
   * Null khi khách không gửi mã: vẫn đếm lượt, không đếm vào số người.
   */
  actorKey: string | null;
  userId: string | null;
  hotelId: string | null;
  orderId: string | null;
  /** Tổng tiền đơn (VND) ở bước order. */
  amount: number | null;
  /** Màn hình phát sinh: reels, post_detail, reels_trip_plan. */
  surface: string | null;
}

const actorKeyOf = (userId: string | null, anonId: string | null): string | null =>
  userId ? `u:${userId}` : anonId ? `a:${anonId}` : null;

/**
 * Đổi một sự kiện thành dòng phễu. Sự kiện không thuộc phễu, xem chưa đủ điều kiện, đơn không đến từ bài thì `null`.
 * Sự kiện đúng loại nhưng sai hợp đồng thì ném ZodError để consumer ghi log rồi bỏ qua.
 */
export function toBookingFunnelRecord(event: EventEnvelope): BookingFunnelRecord | null {
  const base = { id: event.eventId, occurredAt: new Date(event.occurredAt) };
  switch (event.type) {
    case 'content.post.viewed': {
      const p = ContentPostViewedV1Schema.parse(event.payload);
      if (!p.isQualified) return null;
      return {
        ...base,
        stage: 'view',
        postId: p.postId,
        actorKey: actorKeyOf(p.viewerId, p.anonId),
        userId: p.viewerId,
        hotelId: null,
        orderId: null,
        amount: null,
        surface: p.surface,
      };
    }
    case 'content.post.booking_clicked': {
      const p = ContentPostBookingClickedV1Schema.parse(event.payload);
      return {
        ...base,
        stage: 'click',
        postId: p.postId,
        actorKey: actorKeyOf(p.viewerId, p.anonId),
        userId: p.viewerId,
        hotelId: p.hotelId,
        orderId: null,
        amount: null,
        surface: p.surface,
      };
    }
    case 'commerce.order.paid': {
      const p = CommerceOrderPaidV1Schema.parse(event.payload);
      // Đơn đặt thẳng từ trang khách sạn, không qua bài: không thuộc phễu Reels.
      const postId = p.sourcePostId?.trim();
      if (!postId) return null;
      return {
        ...base,
        stage: 'order',
        postId,
        actorKey: actorKeyOf(p.userId, null),
        userId: p.userId,
        hotelId: p.items.find((item) => item.productType === 'room')?.productId ?? null,
        orderId: p.orderId,
        amount: p.total,
        surface: null,
      };
    }
    case 'commerce.order.cancelled': {
      const p = CommerceOrderCancelledV1Schema.parse(event.payload);
      return {
        ...base,
        stage: 'cancel',
        postId: null,
        actorKey: actorKeyOf(p.userId, null),
        userId: p.userId,
        hotelId: null,
        orderId: p.orderId,
        amount: null,
        surface: null,
      };
    }
    default:
      return null;
  }
}

/** Cửa sổ thời gian [from, to). */
export interface FunnelWindow {
  from: Date;
  to: Date;
}

export interface FunnelStageCount {
  /** Số lượt (sự kiện). */
  events: number;
  /** Số người khác nhau (theo actorKey; khách không có mã thiết bị không được tính). */
  people: number;
}

export interface FunnelTotals {
  views: FunnelStageCount;
  clicks: FunnelStageCount;
  /** Đơn đã trả từ bài, trừ đơn đã huỷ (huỷ ở bất kỳ lúc nào, đến nay). */
  orders: FunnelStageCount;
  /** Tổng tiền các đơn ở trên (VND). */
  revenue: number;
  /** Số bài có ít nhất một lượt ở bước bấm Đặt. */
  postsWithClicks: number;
}

export interface FunnelDay {
  /** Ngày giờ Việt Nam, YYYY-MM-DD. */
  date: string;
  views: number;
  clicks: number;
  orders: number;
}

export interface FunnelPostRow {
  postId: string;
  views: number;
  clicks: number;
  orders: number;
  revenue: number;
}

/** Tỉ lệ chuyển giữa hai bước theo số người; null khi bước trước không có ai. */
export function conversionRate(nextPeople: number, previousPeople: number): number | null {
  if (previousPeople <= 0) return null;
  return Math.min(1, nextPeople / previousPeople);
}
