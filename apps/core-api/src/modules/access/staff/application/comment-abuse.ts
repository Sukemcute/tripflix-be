import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { CORE_ENV } from '../../../../platform/tokens.js';
import type { CoreEnv } from '../../../../platform/env.js';
import { ACTION_RATE_LIMITER, type ActionRateLimiter } from '../../auth/application/ports.js';
import { commentAbuseKeys } from './staff.use-cases.js';
import { AccountModeration } from './account-moderation.js';

@Injectable()
export class CommentAbuse {
  private readonly logger = new Logger(CommentAbuse.name);

  constructor(
    @Inject(CORE_ENV) private readonly env: CoreEnv,
    @Inject(ACTION_RATE_LIMITER) private readonly limiter: ActionRateLimiter,
    @Inject(AccountModeration) private readonly moderation: AccountModeration,
  ) {}

  async check(
    userId: string,
    context: { postId: string; commentId?: string; hasProfanity: boolean },
  ): Promise<void> {
    const active = await this.moderation.commentRestriction(userId);
    if (active) this.reject(active);
    if (!(this.env.MODERATION_COMMENT_RATE_LIMIT_ENABLED ?? this.env.MODERATION_AUTO_LOCK_COMMENTS)) return;
    const { hasProfanity, ...target } = context;
    const keys = commentAbuseKeys(userId);
    let reason: 'comment_flood' | 'repeated_profanity' | undefined;
    try {
      // The limiter reports blocked on the first request above the allowed count.
      if (!target.commentId && (await this.limiter.consume(keys.flood, 29, 30)).isBlocked) {
        reason = 'comment_flood';
      } else if (hasProfanity && (await this.limiter.consume(keys.profanity, 9, 600)).isBlocked) {
        reason = 'repeated_profanity';
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'Không kiểm tra được ngưỡng gửi bình luận');
      return;
    }
    const until = reason ? await this.moderation.startCooldown(userId, reason) : undefined;
    if (until) this.reject(until);
  }

  private reject(until: Date): never {
    throw new HttpException(
      {
        code: 'comments_temporarily_restricted',
        message: 'Quyền bình luận đang bị hạn chế tạm thời.',
        restrictedUntil: until.toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000)),
      },
      429,
    );
  }
}
