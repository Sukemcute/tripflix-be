import { createIdempotencyKeysTable } from '@tripflix/idempotency';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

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

/**
 * Hàng đợi xuất báo cáo (TF123). Mỗi dòng là một file; nhiều người cùng xin một báo cáo thì dùng chung một dòng
 * (gộp theo dedupe_key khi dedupe_active). Worker giành việc bằng FOR UPDATE SKIP LOCKED và giữ lease có mã (lease_id):
 * worker cũ hết lease thì mọi lệnh ghi của nó bị bỏ qua vì sai mã.
 */
export const reportExports = analyticsSchema.table(
  'report_exports',
  {
    id: uuid('id').primaryKey(),
    kind: text('kind').notNull(),
    params: jsonb('params').$type<Record<string, unknown>>().notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    // Còn nhận yêu cầu mới gộp vào không. Tắt khi job lỗi hẳn, hết hạn, hoặc quá reusable_until.
    isDedupeActive: boolean('dedupe_active').notNull().default(true),
    reusableUntil: at('reusable_until'),
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    runAfter: at('run_after').notNull().defaultNow(),
    leaseId: uuid('lease_id'),
    leaseUntil: at('lease_until'),
    // Chỉ xuất dòng đã ghi trước mốc này: chạy lại (sau lỗi) vẫn ra đúng dữ liệu cũ, không cần giữ transaction dài.
    snapshotAt: at('snapshot_at').notNull(),
    expectedRows: integer('expected_rows'),
    progressRows: integer('progress_rows').notNull().default(0),
    rowCount: integer('row_count'),
    fileName: text('file_name').notNull(),
    fileKey: text('file_key'),
    fileBytes: bigint('file_bytes', { mode: 'number' }),
    error: text('error'),
    createdAt: at('created_at').notNull().defaultNow(),
    startedAt: at('started_at'),
    finishedAt: at('finished_at'),
    expiresAt: at('expires_at'),
  },
  (t) => [
    check(
      'ck_report_exports_status',
      sql`${t.status} IN ('queued', 'running', 'succeeded', 'failed', 'expired')`,
    ),
    uniqueIndex('uq_report_exports_dedupe_key').on(t.dedupeKey).where(sql`${t.isDedupeActive}`),
    index('idx_report_exports_claim')
      .on(t.status, t.runAfter)
      .where(sql`${t.status} IN ('queued', 'running')`),
    index('idx_report_exports_expires')
      .on(t.expiresAt)
      .where(sql`${t.status} = 'succeeded'`),
  ],
);

/** Ai đã xin file nào: để mỗi người thấy và tải file của mình, kể cả file dùng chung. */
export const reportExportRequests = analyticsSchema.table(
  'report_export_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    exportId: uuid('export_id').notNull(),
    requestedBy: uuid('requested_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'fk_report_export_requests_export_id', columns: [t.exportId], foreignColumns: [reportExports.id] }),
    uniqueIndex('uq_report_export_requests_export_user').on(t.exportId, t.requestedBy),
    index('idx_report_export_requests_user').on(t.requestedBy, t.createdAt),
  ],
);

/** Chống gửi lại POST xuất báo cáo (RULES §10). */
export const analyticsIdempotencyKeys = createIdempotencyKeysTable(analyticsSchema);
