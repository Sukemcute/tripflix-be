import { createIdempotencyKeysTable } from '@tripflix/idempotency';
import { createOutboxTable } from '@tripflix/outbox';
import { sql } from 'drizzle-orm';
import { bigint, check, date, foreignKey, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { AvatarDecor } from '../../account/domain/avatar-decor.js';
import type { TravelPreferences } from '../../account/domain/travel-preferences.js';
import type { EmailUpdateContent, EmailUpdatePublicationContent, EmailUpdateTemplate } from '../../email-updates/domain/email-update.js';
import type { AdminModule } from '../../staff/domain/admin-modules.js';

/** Mọi bảng của module access khai báo trong schema này. */
export const accessSchema = pgSchema('access');

const createdAtColumn = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

// Tên constraint, index theo RULES §4.1: uq_, idx_, ck_, fk_<table>_<...>.

/** Tài khoản. email luôn lưu chữ thường; vai trò chỉ nhận 3 giá trị của docs/10 §3.10. */
export const users = accessSchema.table(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull().unique('uq_users_email'),
    // Trống với tài khoản chỉ đăng nhập bằng Google (TF059); đăng nhập bằng mật khẩu vào tài khoản này luôn lỗi chung.
    passwordHash: text('password_hash'),
    displayName: text('display_name').notNull(),
    // @tên công khai, duy nhất, luôn chữ thường (luật ở account/domain/username.ts). Tài khoản cũ được sinh từ tên hiển thị.
    username: text('username').notNull().unique('uq_users_username'),
    // Thông tin cá nhân (TF06M): chỉ chủ tài khoản xem/sửa qua /auth/me, không đưa lên event bus. Đều có thể trống.
    phone: text('phone'),
    dateOfBirth: date('date_of_birth', { mode: 'string' }),
    gender: text('gender'),
    nationality: text('nationality'),
    // Sở thích chọn ở onboarding (TF106): { status, interests, regions, budgetLevels, updatedAt }, kiểm ở dto. Chỉ lưu, chưa module nào đọc.
    travelPreferences: jsonb('travel_preferences').$type<TravelPreferences>(),
    // Bản Điều khoản sử dụng đã đồng ý và lúc đồng ý (TF06O). Trống: tài khoản tạo trước đó hoặc qua Google.
    // Ảnh đại diện (TF109): link ảnh hiển thị. source: upload tự tải lên, google lấy từ claim picture, none tự xoá.
    // Trống cả hai: chưa từng có ảnh; đăng nhập Google chỉ ghi ảnh khi source trống hoặc google.
    avatarUrl: text('avatar_url'),
    avatarSource: text('avatar_source'),
    // Khung và phụ kiện bọc ngoài ảnh đại diện (TF109): { frameId, stickers[] }, kiểm ở dto. Trống: chưa trang trí.
    avatarDecor: jsonb('avatar_decor').$type<AvatarDecor>(),
    termsVersion: text('terms_version'),
    termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
    role: text('role').notNull().default('member'),
    extraAdminModules: text('extra_admin_modules').$type<AdminModule>().array(),
    status: text('status').notNull().default('active'),
    moderationLockSource: uuid('moderation_lock_source'),
    // Thời điểm chủ tài khoản chứng minh sở hữu email (TF05D): bấm link xác thực, đặt lại mật khẩu qua email,
    // hoặc đăng nhập Google. Trống: chưa xác thực, chưa được đăng bài, bình luận.
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    createdAt: createdAtColumn(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('ck_users_role', sql`${t.role} in ('member', 'moderator', 'superadmin')`),
    check('ck_users_status', sql`${t.status} in ('active', 'locked')`),
    check('ck_users_email_lowercase', sql`${t.email} = lower(${t.email})`),
    check('ck_users_username', sql`${t.username} ~ '^[a-z0-9_][a-z0-9_.]{1,28}[a-z0-9_]$'`),
    check('ck_users_avatar_source', sql`${t.avatarSource} is null or ${t.avatarSource} in ('upload', 'google', 'none')`),
    check('ck_users_gender', sql`${t.gender} is null or ${t.gender} in ('male', 'female', 'other')`),
    check('ck_users_nationality', sql`${t.nationality} is null or ${t.nationality} ~ '^[A-Z]{2}$'`),
    check('ck_users_phone', sql`${t.phone} is null or ${t.phone} ~ '^[+]?[0-9]{8,15}$'`),
    // Liệt kê nhân viên nhanh mà không quét cả bảng người dùng.
    index('idx_users_role').on(t.role).where(sql`${t.role} <> 'member'`),
  ],
);

export const adminRoleModules = accessSchema.table('admin_role_modules', {
  role: text('role').primaryKey(),
  modules: text('modules').$type<AdminModule>().array().notNull(),
});

/**
 * Mỗi lần đăng nhập trên một thiết bị là một phiên. id chính là claim sid trong access token.
 * Chỉ lưu bản băm SHA-256 của refresh token; previous_token_hash để phát hiện dùng lại token cũ.
 */
export const sessions = accessSchema.table(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    refreshTokenHash: text('refresh_token_hash').notNull().unique('uq_sessions_refresh_token_hash'),
    previousTokenHash: text('previous_token_hash'),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    deviceName: text('device_name'),
    userAgent: text('user_agent'),
    ip: text('ip'),
    createdAt: createdAtColumn(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'fk_sessions_user_id', columns: [t.userId], foreignColumns: [users.id] }).onDelete('cascade'),
    index('idx_sessions_previous_token_hash').on(t.previousTokenHash),
    index('idx_sessions_user_id').on(t.userId),
    index('idx_sessions_expires_at').on(t.expiresAt),
  ],
);

/** Nhật ký chỉ thêm, không sửa: đăng ký, đăng nhập, đăng xuất, phát hiện dùng lại token. */
export const auditLogs = accessSchema.table(
  'audit_logs',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    action: text('action').notNull(),
    actorUserId: uuid('actor_user_id'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    meta: jsonb('meta').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAtColumn(),
  },
  (t) => [index('idx_audit_logs_actor_user_id_created_at').on(t.actorUserId, t.createdAt)],
);

/** Tài khoản đăng nhập ngoài (Google). (provider, subject) là mã của người dùng bên đó, không đổi khi đổi email. */
export const userIdentities = accessSchema.table(
  'user_identities',
  {
    provider: text('provider').notNull(),
    subject: text('subject').notNull(),
    userId: uuid('user_id').notNull(),
    email: text('email').notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    primaryKey({ name: 'pk_user_identities', columns: [t.provider, t.subject] }),
    foreignKey({ name: 'fk_user_identities_user_id', columns: [t.userId], foreignColumns: [users.id] }).onDelete('cascade'),
    index('idx_user_identities_user_id').on(t.userId),
    check('ck_user_identities_provider', sql`${t.provider} in ('google')`),
  ],
);

/**
 * Token đặt lại mật khẩu (quên mật khẩu). Chỉ lưu SHA-256 của token; dùng một lần (used_at), sống 30 phút.
 * Yêu cầu mới thì xoá token chưa dùng của người đó, nên mỗi lúc chỉ có một link còn hiệu lực.
 */
export const passwordResets = accessSchema.table(
  'password_resets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    tokenHash: text('token_hash').notNull().unique('uq_password_resets_token_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAtColumn(),
  },
  (t) => [
    foreignKey({ name: 'fk_password_resets_user_id', columns: [t.userId], foreignColumns: [users.id] }).onDelete('cascade'),
    index('idx_password_resets_user_id').on(t.userId),
    index('idx_password_resets_expires_at').on(t.expiresAt),
  ],
);

/**
 * Link xác thực email (TF05D), cùng cách với password_resets: chỉ giữ SHA-256 của token, dùng một lần,
 * sống 24 giờ. Mỗi lúc một người chỉ có một link chưa dùng (gửi lại thì xoá link cũ).
 */
export const registrationChallenges = accessSchema.table(
  'registration_challenges',
  {
    email: text('email').primaryKey(),
    id: uuid('id').notNull().unique('uq_registration_challenges_id'),
    codeHash: text('code_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('idx_registration_challenges_expires_at').on(table.expiresAt)],
);

export const emailVerifications = accessSchema.table(
  'email_verifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    tokenHash: text('token_hash').notNull().unique('uq_email_verifications_token_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAtColumn(),
  },
  (t) => [
    foreignKey({ name: 'fk_email_verifications_user_id', columns: [t.userId], foreignColumns: [users.id] }).onDelete('cascade'),
    index('idx_email_verifications_user_id').on(t.userId),
    index('idx_email_verifications_expires_at').on(t.expiresAt),
  ],
);

/**
 * Service được xin token service-to-service (docs/10 §3.10). Chỉ lưu bản băm argon2 của secret.
 * allowed_audiences: các service mà client này được gọi (aud của token). disabled_at khác null: không cấp token nữa.
 */
export const serviceClients = accessSchema.table(
  'service_clients',
  {
    clientId: text('client_id').primaryKey(),
    secretHash: text('secret_hash').notNull(),
    allowedAudiences: text('allowed_audiences').array().notNull(),
    createdAt: createdAtColumn(),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
  },
  (t) => [
    check('ck_service_clients_client_id_format', sql`${t.clientId} ~ '^[a-z][a-z0-9-]{1,49}$'`),
    check('ck_service_clients_allowed_audiences_not_empty', sql`cardinality(${t.allowedAudiences}) > 0`),
  ],
);

export const emailUpdateImages = accessSchema.table('email_update_images', {
  id: uuid('id').primaryKey(),
  base64: text('base64').notNull(),
  createdAt: createdAtColumn(),
});

export const emailUpdateSubscriptions = accessSchema.table('email_update_subscriptions', {
  userId: uuid('user_id').primaryKey(),
  createdAt: createdAtColumn(),
}, (t) => [
  foreignKey({ name: 'fk_email_update_subscriptions_user_id', columns: [t.userId], foreignColumns: [users.id] }).onDelete('cascade'),
]);

export const emailUpdateDrafts = accessSchema.table('email_update_drafts', {
  template: text('template').$type<EmailUpdateTemplate>().primaryKey(),
  version: uuid('version').notNull(),
  content: jsonb('content').$type<EmailUpdateContent>().notNull(),
}, (t) => [
  check('ck_email_update_drafts_template', sql`${t.template} in ('feature', 'maintenance', 'custom')`),
]);

export const emailUpdatePublications = accessSchema.table('email_update_publications', {
  id: uuid('id').primaryKey(),
  template: text('template').$type<EmailUpdateTemplate>().notNull(),
  content: jsonb('content').$type<EmailUpdatePublicationContent>().notNull(),
  publishedBy: uuid('published_by').notNull(),
  recipientCount: integer('recipient_count').notNull(),
  createdAt: createdAtColumn(),
}, (t) => [
  index('idx_email_update_publications_created_at').on(t.createdAt),
]);

export const accountLockEmailTemplates = accessSchema.table('account_lock_email_templates', {
  reason: text('reason').primaryKey(),
  subject: text('subject').notNull(),
  heading: text('heading').notNull(),
  body: text('body').notNull(),
}, (t) => [
  check('ck_account_lock_email_templates_reason', sql`${t.reason} in ('comment_flood', 'repeated_profanity')`),
]);

export const accountCommentCooldowns = accessSchema.table('account_comment_cooldowns', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  until: timestamp('until', { withTimezone: true }).notNull(),
});

export const accountStrikes = accessSchema.table('account_strikes', {
  targetType: text('target_type').notNull(),
  targetId: uuid('target_id').notNull(),
  authorId: uuid('author_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  lastDecisionId: uuid('last_decision_id').notNull(),
  lastDecisionAt: timestamp('last_decision_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  restrictedUntil: timestamp('restricted_until', { withTimezone: true }),
  banSource: uuid('ban_source'),
  revokedSids: uuid('revoked_sids').array(),
  prerequisiteTargetType: text('prerequisite_target_type'),
  prerequisiteTargetId: uuid('prerequisite_target_id'),
}, (t) => [
  primaryKey({ columns: [t.targetType, t.targetId] }),
  index('idx_account_strikes_author_expiry').on(t.authorId, t.expiresAt),
]);

export const accessIdempotencyKeys = createIdempotencyKeysTable(accessSchema);

/** Sự kiện của access chờ relay gửi sang stream:core.access (libs/outbox). */
export const accessOutboxEvents = createOutboxTable(accessSchema);

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type ServiceClientRow = typeof serviceClients.$inferSelect;
