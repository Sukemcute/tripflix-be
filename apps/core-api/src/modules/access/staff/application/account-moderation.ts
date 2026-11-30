import { Inject, Injectable } from '@nestjs/common';
import { EMAIL_UPDATE_REQUESTED, type ContentAccountModerationDecidedV1 } from '@tripflix/contracts';
import { buildTransactionHostToken, Transactional, type ModuleTransactionHost } from '@tripflix/db';
import { and, eq, gt, sql } from 'drizzle-orm';
import { ACCESS_STORE, type AccessStore, type UserRecord } from '../../auth/application/ports.js';
import { accountCommentCooldowns, accountStrikes, users } from '../../db/schema/index.js';
import { AccountLockEmailTemplates } from '../../email-updates/application/account-lock-email-templates.js';
import { StaffUseCases } from './staff.use-cases.js';

const dayMs = 86_400_000;
const reasonLabels: Record<string, string> = {
  SPAM_OR_COMMERCIAL: 'spam hoặc quảng cáo trái quy định',
  HARASSMENT: 'quấy rối hoặc ngôn từ xúc phạm',
  SCAM: 'lừa đảo',
  EXTREMISM: 'nội dung cực đoan',
  VIOLENCE: 'nội dung bạo lực',
  SEXUAL: 'nội dung tình dục trái quy định',
  MISINFORMATION: 'thông tin sai lệch',
};

type Strike = typeof accountStrikes.$inferSelect;

function priorRestriction(strikes: Strike[], contentAt: Date, now: Date) {
  return strikes.find(
    (strike) =>
      strike.expiresAt &&
      strike.expiresAt > now &&
      strike.restrictedUntil &&
      strike.restrictedUntil <= contentAt,
  );
}

@Injectable()
export class AccountModeration {
  constructor(
    @Inject(buildTransactionHostToken('access')) private readonly host: ModuleTransactionHost,
    @Inject(ACCESS_STORE) private readonly access: AccessStore,
    @Inject(StaffUseCases) private readonly staff: StaffUseCases,
    @Inject(AccountLockEmailTemplates) private readonly emails: AccountLockEmailTemplates,
  ) {}

  async commentRestriction(userId: string): Promise<Date | undefined> {
    const [row] = await this.host.tx
      .select({
        until: sql`greatest(
        (select "until" from ${accountCommentCooldowns} where "user_id" = ${userId}),
        (select max("restricted_until") from ${accountStrikes} where "author_id" = ${userId})
      )`.mapWith(accountCommentCooldowns.until),
      })
      .from(users)
      .where(eq(users.id, userId));
    return row?.until && row.until.getTime() > Date.now() ? row.until : undefined;
  }

  @Transactional('access')
  async startCooldown(
    userId: string,
    reason: 'comment_flood' | 'repeated_profanity',
  ): Promise<Date | undefined> {
    const user = await this.access.users.lockById(userId);
    if (user?.role !== 'member' || user.status !== 'active') return;
    const current = await this.commentRestriction(userId);
    if (current) return current;
    const until = new Date(Date.now() + 15 * 60_000);
    await this.host.tx
      .insert(accountCommentCooldowns)
      .values({ userId, until })
      .onConflictDoUpdate({ target: accountCommentCooldowns.userId, set: { until } });
    await this.send(user, {
      kind: 'cooldown',
      until,
      reason:
        reason === 'comment_flood'
          ? 'Hệ thống phát hiện nhiều bình luận được gửi trong thời gian ngắn.'
          : 'Hệ thống phát hiện nhiều bình luận khớp bộ lọc từ tục.',
    });
    return until;
  }

  async recordDecision(decision: ContentAccountModerationDecidedV1, occurredAt: string): Promise<void> {
    const revoked = await this.applyDecision(decision, new Date(occurredAt));
    await this.staff.blockSessions(revoked);
  }

  @Transactional('access')
  private async applyDecision(
    decision: ContentAccountModerationDecidedV1,
    decidedAt: Date,
  ): Promise<string[]> {
    const user = await this.access.users.lockById(decision.authorId);
    if (user?.role !== 'member') return [];
    const db = this.host.tx;
    const target = and(
      eq(accountStrikes.targetType, decision.targetType),
      eq(accountStrikes.targetId, decision.targetId),
    );
    const [previous] = await db.select().from(accountStrikes).where(target);
    if (previous?.lastDecisionId === decision.decisionId) return previous.revokedSids ?? [];
    if (
      previous &&
      (previous.lastDecisionAt > decidedAt ||
        (previous.lastDecisionAt.getTime() === decidedAt.getTime() &&
          !previous.expiresAt &&
          decision.outcome !== 'restored'))
    )
      return [];
    const record = {
      targetType: decision.targetType,
      targetId: decision.targetId,
      authorId: user.id,
      lastDecisionId: decision.decisionId,
      lastDecisionAt: decidedAt,
    };
    const save = async (fields: Partial<Strike>) => {
      const values = { ...record, ...fields };
      await db
        .insert(accountStrikes)
        .values(values)
        .onConflictDoUpdate({ target: [accountStrikes.targetType, accountStrikes.targetId], set: values });
    };
    if (decision.outcome === 'restored') {
      await save({ expiresAt: null, restrictedUntil: null, banSource: null, revokedSids: null });
      const bans = await db.select().from(accountStrikes).where(eq(accountStrikes.authorId, user.id));
      const sources = [
        previous?.banSource,
        ...bans
          .filter(
            (ban) =>
              ban.prerequisiteTargetType === decision.targetType &&
              ban.prerequisiteTargetId === decision.targetId,
          )
          .map((ban) => ban.banSource),
      ].filter((id): id is string => Boolean(id));
      for (const source of sources) {
        const [unlocked] = await db
          .update(users)
          .set({ status: 'active', moderationLockSource: null, updatedAt: new Date() })
          .where(and(eq(users.id, user.id), eq(users.moderationLockSource, source)))
          .returning({ id: users.id });
        if (unlocked) {
          await this.access.audit.record({
            action: 'user.unlocked',
            meta: { targetUserId: user.id, decisionId: decision.decisionId },
          });
          await this.access.outbox.add({
            type: 'access.user.unlocked',
            userId: user.id,
            payload: { userId: user.id, unlockedBy: '00000000-0000-0000-0000-000000000000' },
          });
        }
      }
      return [];
    }
    const now = new Date();
    const expiresAt = new Date(decidedAt.getTime() + 90 * dayMs);
    if (expiresAt <= now) return [];
    const alreadyCounted = Boolean(previous?.expiresAt);
    if (alreadyCounted && (decision.outcome !== 'severe' || previous?.banSource)) {
      await save({});
      return [];
    }
    const active = await db
      .select()
      .from(accountStrikes)
      .where(and(eq(accountStrikes.authorId, user.id), gt(accountStrikes.expiresAt, now)));
    const prior = priorRestriction(active, new Date(decision.contentAt), now);
    const severe = decision.outcome === 'severe';
    const ban = user.status === 'active' && (severe || Boolean(prior));
    const currentRestriction = ban ? undefined : await this.commentRestriction(user.id);
    const activeStrikeRestriction = active.some(
      (strike) => strike.restrictedUntil && strike.restrictedUntil > now,
    );
    const restrictedUntil = alreadyCounted
      ? (previous?.restrictedUntil ?? null)
      : ban || activeStrikeRestriction || user.status !== 'active'
        ? null
        : new Date(Math.min(expiresAt.getTime(), now.getTime() + dayMs));
    const revokedSids = ban
      ? (
          await this.staff.lockAccount(
            user,
            null,
            {},
            { decisionId: decision.decisionId, reasonCode: decision.reasonCode },
          )
        ).revokedSids
      : [];
    if (ban) {
      await db.update(users).set({ moderationLockSource: decision.decisionId }).where(eq(users.id, user.id));
    }
    await save({
      expiresAt: alreadyCounted ? (previous?.expiresAt ?? expiresAt) : expiresAt,
      restrictedUntil,
      banSource: ban ? decision.decisionId : null,
      revokedSids,
      prerequisiteTargetType: ban && !severe ? (prior?.targetType ?? null) : null,
      prerequisiteTargetId: ban && !severe ? (prior?.targetId ?? null) : null,
    });
    await this.send(user, {
      kind: ban ? 'ban' : 'strike',
      reason: `Tripflix đã xác nhận vi phạm về ${Object.hasOwn(reasonLabels, decision.reasonCode) ? reasonLabels[decision.reasonCode] : 'quy định cộng đồng'}.`,
      decisionId: decision.decisionId,
      severe,
      strikeExpiresAt: alreadyCounted ? (previous?.expiresAt ?? expiresAt) : expiresAt,
      ...(restrictedUntil || currentRestriction ? { until: restrictedUntil ?? currentRestriction } : {}),
      ...(decision.reasonCode === 'SPAM_OR_COMMERCIAL' ? { templateReason: 'comment_flood' as const } : {}),
      ...(decision.reasonCode === 'HARASSMENT' ? { templateReason: 'repeated_profanity' as const } : {}),
    });
    return revokedSids;
  }

  private async send(user: UserRecord, notice: Parameters<AccountLockEmailTemplates['renderNotice']>[0]) {
    const message = await this.emails.renderNotice(notice, user.displayName);
    await this.access.outbox.add({
      type: EMAIL_UPDATE_REQUESTED,
      userId: user.id,
      payload: { email: user.email, ...message },
    });
  }
}
