import { sql } from 'drizzle-orm';
import { bigint, boolean, doublePrecision, index, integer, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/** Mọi bảng của module analytics khai báo trong schema này. */
export const analyticsSchema = pgSchema('analytics');

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Mỗi lần ai-service gọi LLM hoặc kiểm duyệt (sự kiện `ai.usage.recorded` trên stream:ai, TF95).
 * Khoá chính là eventId: sự kiện giao lại không đếm trùng. Từ SCRUM-179 có userId để xem token theo người (chỉ superadmin).
 */
export const aiUsageEvents = analyticsSchema.table(
  'ai_usage_events',
  {
    id: uuid('id').primaryKey(),
    occurredAt: at('occurred_at').notNull(),
    feature: text('feature').notNull(),
    step: text('step'),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    costUsd: doublePrecision('cost_usd').notNull(),
    isEstimated: boolean('is_estimated').notNull(),
    // SCRUM-179: gắn lượt gọi với người dùng và lượt chat để xem token theo người và trace. Null với sự kiện cũ,
    // với tóm tắt và kiểm duyệt (không có người dùng), và sau 90 ngày (job dọn dữ liệu bỏ liên kết).
    userId: uuid('user_id'),
    conversationId: uuid('conversation_id'),
    turnId: uuid('turn_id'),
    latencyMs: integer('latency_ms'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('idx_ai_usage_events_occurred_at').on(t.occurredAt),
    index('idx_ai_usage_events_user_occurred').on(t.userId, t.occurredAt),
    index('idx_ai_usage_events_turn').on(t.turnId),
    index('idx_ai_usage_events_conversation_occurred').on(t.conversationId, t.occurredAt),
  ],
);

/**
 * Hành vi từng người dùng (TF177), gom từ sự kiện content, app-events và ai.chat.turn.recorded.
 * Khoá chính là eventId nên giao lại không đếm trùng. Giữ 90 ngày (job dọn dẹp trong module).
 * detail chỉ chứa thông tin cần cho trang: chat có câu hỏi đã che thông tin cá nhân (TF177).
 */
export const userActivityEvents = analyticsSchema.table(
  'user_activity_events',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull(),
    kind: text('kind').notNull(),
    occurredAt: at('occurred_at').notNull(),
    targetId: uuid('target_id'),
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('idx_user_activity_events_user_occurred').on(t.userId, t.occurredAt),
    index('idx_user_activity_events_occurred').on(t.occurredAt),
  ],
);

/**
 * Phễu Reels → bấm Đặt → đơn đã trả (TF122). Mỗi dòng một bước (view, click, order, cancel), gom từ content.post.viewed,
 * content.post.booking_clicked, commerce.order.paid và commerce.order.cancelled. Khoá chính là eventId nên giao lại không
 * đếm trùng. Có cả khách chưa đăng nhập (actor_key a:<anonId>), nên tách khỏi user_activity_events (user_id bắt buộc).
 * Chỉ giữ user_id, không giữ thông tin liên hệ của đơn. Giữ 90 ngày.
 */
export const bookingFunnelEvents = analyticsSchema.table(
  'booking_funnel_events',
  {
    id: uuid('id').primaryKey(),
    stage: text('stage').notNull(),
    occurredAt: at('occurred_at').notNull(),
    // text, không phải uuid: sourcePostId của đơn là chuỗi tự do.
    postId: text('post_id'),
    actorKey: text('actor_key'),
    userId: uuid('user_id'),
    hotelId: text('hotel_id'),
    orderId: uuid('order_id'),
    amount: bigint('amount', { mode: 'number' }),
    surface: text('surface'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('idx_booking_funnel_events_occurred').on(t.occurredAt),
    index('idx_booking_funnel_events_post_occurred').on(t.postId, t.occurredAt),
    index('idx_booking_funnel_events_order').on(t.orderId),
    // Một đơn chỉ một dòng order: commerce phát order.paid hai lần (eventId khác) thì doanh thu không bị nhân đôi.
    uniqueIndex('uq_booking_funnel_events_order_paid')
      .on(t.orderId)
      .where(sql`${t.stage} = 'order'`),
  ],
);
