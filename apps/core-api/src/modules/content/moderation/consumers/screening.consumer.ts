import { hostname } from 'node:os';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { CONTENT_ACCOUNT_MODERATION_DECIDED, ContentAccountModerationDecidedV1Schema, type EventEnvelope } from '@tripflix/contracts';
import { AccountModeration } from '../../../access/index.js';
import { RedisStreamsConsumer, STREAMS } from '@tripflix/event-bus';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { CoreEnv } from '../../../../platform/env.js';
import { CORE_ENV, REDIS } from '../../../../platform/tokens.js';
import { ScreenContentUseCase } from '../application/moderation.use-cases.js';
import { ClaimDeferredScansUseCase } from '../application/recover-screening.use-case.js';
import { PostPartsScreeningUseCase } from '../application/post-parts-screening.use-case.js';

@Injectable()
export class ScreeningConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('ScreeningConsumer');
  private consumer?: RedisStreamsConsumer;
  private connection?: Redis;
  private stopping = false;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recovery?: Promise<void>;
  constructor(
    @Inject(CORE_ENV) private readonly env: CoreEnv,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ScreenContentUseCase) private readonly screen: ScreenContentUseCase,
    @Inject(ClaimDeferredScansUseCase) private readonly claim: ClaimDeferredScansUseCase,
    @Inject(PostPartsScreeningUseCase) private readonly parts?: PostPartsScreeningUseCase,
    @Inject(AccountModeration) private readonly accounts?: AccountModeration,
  ) {}
  onApplicationBootstrap(): void {
    if (!['worker', 'all'].includes(this.env.APP_ROLE)) return;
    this.connection = this.redis.duplicate();
    this.consumer = new RedisStreamsConsumer({
      redis: this.connection,
      group: 'core-moderation',
      consumer: `${hostname()}-${process.pid}`,
      streams: [STREAMS.content],
      handler: (event) => this.route(event),
      onError: (_err, delivery) => this.logger.error({ ...delivery }, 'Kiểm duyệt lỗi, chờ giao lại sự kiện'),
    });
    void this.start();
    this.scheduleRecovery();
  }
  private scheduleRecovery() {
    this.recoveryTimer = setTimeout(() => {
      this.recovery = this.recover().finally(() => {
        if (!this.stopping) this.scheduleRecovery();
      });
    }, 30_000);
  }
  async recover() {
    try {
      await this.parts?.recover();
      const scans = await this.claim.execute();
      for (const scan of scans) {
        if (this.stopping) break;
        try {
          await this.screen.execute(
            scan.eventId,
            scan.targetType,
            scan.targetId,
            (scan.occurredAt ?? scan.updatedAt).toISOString(),
          );
        } catch {
          this.logger.warn(
            { eventId: scan.eventId, attempts: scan.attempts },
            'AI chưa sẵn sàng, scan đã được lên lịch thử lại',
          );
        }
      }
    } catch (error) {
      this.logger.error({ error }, 'Không lấy được scan cần phục hồi');
    }
  }
  async route(event: EventEnvelope): Promise<void> {
    if (event.version !== 1) return;
    if (event.type === CONTENT_ACCOUNT_MODERATION_DECIDED) {
      await this.accounts?.recordDecision(ContentAccountModerationDecidedV1Schema.parse(event.payload), event.occurredAt);
      return;
    }
    if (['content.image.ready', 'content.media.ready', 'content.media.frames.changed'].includes(event.type)) {
      await this.parts?.mediaReady(z.object({ assetId: z.uuid() }).parse(event.payload).assetId);
      return;
    }
    if (['content.post.published', 'content.post.updated', 'content.post.held'].includes(event.type)) {
      await this.screen.execute(
        event.eventId,
        'post',
        z.object({ postId: z.uuid() }).parse(event.payload).postId,
        event.occurredAt,
      );
    } else if (['content.comment.created', 'content.comment.updated', 'content.comment.held'].includes(event.type)) {
      await this.screen.execute(
        event.eventId,
        'comment',
        z.object({ commentId: z.uuid() }).parse(event.payload).commentId,
        event.occurredAt,
      );
    }
  }
  private async start() {
    while (!this.stopping) {
      try {
        await this.consumer?.start();
        return;
      } catch {
        this.logger.error('Chưa bật được core-moderation, thử lại sau 5 giây');
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }
  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.recoveryTimer);
    await this.recovery;
    await this.consumer?.stop();
    this.connection?.disconnect();
  }
}
