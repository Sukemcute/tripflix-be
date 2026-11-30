import { CONTENT_GATE_PORT, type ContentGatePort } from './social/application/ports/content-gate.port.js';
import { ModuleRef } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { OptionalAuthGuard } from '@tripflix/auth';
import type { EventEnvelope } from '@tripflix/contracts';
import { buildTransactionHostToken, createDb, type Db, type ModuleTransactionHost } from '@tripflix/db';
import { RedisStreamsEventBus, STREAMS } from '@tripflix/event-bus';
import { OutboxWriter } from '@tripflix/outbox';
import { Redis } from 'ioredis';
import type { CoreEnv } from '../../platform/env.js';
import { CORE_ENV, DB_POOLS, REDIS, type DbPools } from '../../platform/tokens.js';
import { PostShareLinks } from './social/application/post-share-links.js';
import { SavedItinerariesController } from './itinerary/api/saved-itineraries.controller.js';
import { SavedItineraryUseCases } from './itinerary/application/saved-itinerary.use-cases.js';
import { DrizzleSavedItineraryStore } from './itinerary/infra/saved-itinerary.repository.js';
import { AccessFacade, AccessModule, CommentAbuse } from '../access/index.js';
import { createCommerceServicePort } from './social/infra/commerce-service.adapter.js';
import { FollowsController } from './social/api/follows.controller.js';
import { DrizzleIdempotencyStore, IdempotencyModule } from '@tripflix/idempotency';
import { contentIdempotencyKeys } from './db/schema/index.js';
import { CommentControlsController } from './social/api/comment-controls.controller.js';
import { CommentControlsUseCases } from './social/application/comment-controls.use-cases.js';
import { FollowRepository } from './social/infra/follow.repository.js';
import { ContentFacade } from './content.facade.js';
import { contentOutboxEvents } from './db/schema/index.js';
import { FeedModule } from './feed/feed.module.js';
import { MediaFacade } from './media/media.facade.js';
import { MediaModule } from './media/media.module.js';
import { ModerationModule } from './moderation/moderation.module.js';
import {
  AdminPostsController,
  AiSummaryInternalController,
  BookmarksController,
  CommentsController,
  PostSummaryController,
  PostsController,
  ReactionsController,
} from './social/api/index.js';
import {
  AddCommentUseCase,
  FlushCommentCountsUseCase,
  AdminModeratePostUseCase,
  BookmarkPostUseCase,
  COMMERCE_SERVICE_PORT,
  USER_DIRECTORY_PORT,
  type UserDirectoryPort,
  POST_MEDIA_PORT,
  type PostMediaPort,
  PostImagesResolver,
  CONTENT_OUTBOX,
  CreateDraftUseCase,
  DeleteCommentUseCase,
  DeletePostUseCase,
  EditCommentUseCase,
  EVENT_PUBLISHER_PORT,
  GetAdminPostDetailUseCase,
  GetCommentStatsUseCase,
  GetMyReactionUseCase,
  GetPostDetailUseCase,
  GetPostStatsUseCase,
  GetPostSummaryUseCase,
  MarkPostSummaryCheckedUseCase,
  ListAdminPostsUseCase,
  ListBookmarksUseCase,
  ListCommentsUseCase,
  ListPostsUseCase,
  ListUserPostsUseCase,
  PublishPostUseCase,
  ReconcileHeldSummariesUseCase,
  SampleCommentsUseCase,
  SavePostSummaryUseCase,
  SetCommentReactionUseCase,
  SetReactionUseCase,
  TrackShareUseCase,
  UpdatePostUseCase,
  type CommerceServicePort,
  type ContentOutbox,
  type EventPublisherPort,
} from './social/application/index.js';
import {
  BookmarkRepository,
  CommentReactionRepository,
  CommentRepository,
  ContentOutboxRelay,
  ModerationActionRepository,
  PostCounterDeltaRepository,
  PostRepository,
  PostSummaryRepository,
  ReactionRepository,
} from './social/infra/index.js';
import { FlushCommentCountsJob } from './social/jobs/flush-comment-counts.job.js';
import { ContentCleanupJob } from './social/jobs/content-cleanup.job.js';

export const CONTENT_DB = Symbol('CONTENT_DB');
export const CONTENT_EVENT_PRODUCER = 'core-api/content';

/**
 * Module content. Quản lý Media, Posts, Comments, Reactions, Bookmarks, Shares và Admin Moderation.
 * Module khác chỉ dùng những gì được export trong index.ts (ContentFacade).
 */
@Module({
  imports: [MediaModule, FeedModule, AccessModule, ModerationModule,
    IdempotencyModule.forFeature({ inject: [DB_POOLS], useFactory: (pools: DbPools) => new DrizzleIdempotencyStore(createDb(pools.content), contentIdempotencyKeys) }),
  ],
  controllers: [
    CommentControlsController,
    PostsController,
    ReactionsController,
    CommentsController,
    BookmarksController,
    FollowsController,
    AdminPostsController,
    PostSummaryController,
    AiSummaryInternalController,
    SavedItinerariesController,
  ],
  providers: [
    {
      provide: CommentControlsUseCases,
      inject: [buildTransactionHostToken('content'), CONTENT_OUTBOX],
      useFactory: (host: ModuleTransactionHost, outbox: ContentOutbox) => new CommentControlsUseCases(() => host.tx, outbox),
    },
    // Link chia sẻ bài trỏ về web theo môi trường (WEB_APP_URL), không ghi cứng tên miền.
    {
      provide: PostShareLinks,
      inject: [CORE_ENV],
      useFactory: (env: CoreEnv) => new PostShareLinks(env.WEB_APP_URL),
    },
    // 1. Drizzle DB Client cho schema 'content' (kết nối trực tiếp khi không ở trong transaction)
    {
      provide: CONTENT_DB,
      inject: [DB_POOLS],
      useFactory: (pools: DbPools): Db => createDb(pools.content),
    },
    // Lộ trình đã lưu (TF105): mỗi lệnh một câu SQL, không cần transaction.
    {
      provide: SavedItineraryUseCases,
      inject: [CONTENT_DB],
      useFactory: (db: Db) => new SavedItineraryUseCases(new DrizzleSavedItineraryStore(db)),
    },

    {
      provide: FollowRepository,
      inject: [buildTransactionHostToken('content')],
      useFactory: (host: ModuleTransactionHost) => new FollowRepository(() => host.tx),
    },

    // 2. Infra Repositories (sử dụng txHost.tx để tự động tham gia @Transactional('content'))
    {
      provide: PostRepository,
      inject: [buildTransactionHostToken('content')],
      useFactory: (txHost: ModuleTransactionHost) => new PostRepository(() => txHost.tx),
    },
    {
      provide: CommentRepository,
      inject: [buildTransactionHostToken('content')],
      useFactory: (txHost: ModuleTransactionHost) => new CommentRepository(() => txHost.tx),
    },
    {
      provide: CommentReactionRepository,
      inject: [buildTransactionHostToken('content')],
      useFactory: (txHost: ModuleTransactionHost) => new CommentReactionRepository(() => txHost.tx),
    },
    {
      provide: ReactionRepository,
      inject: [buildTransactionHostToken('content')],
      useFactory: (txHost: ModuleTransactionHost) => new ReactionRepository(() => txHost.tx),
    },
    {
      provide: PostCounterDeltaRepository,
      inject: [buildTransactionHostToken('content')],
      useFactory: (txHost: ModuleTransactionHost) => new PostCounterDeltaRepository(() => txHost.tx),
    },
    {
      provide: FlushCommentCountsUseCase,
      inject: [PostCounterDeltaRepository],
      useFactory: (counterDeltas: PostCounterDeltaRepository) => new FlushCommentCountsUseCase(counterDeltas),
    },
    // Cộng bảng đệm số bình luận của bài đông mỗi giây (TF99), chỉ ở vai trò worker hoặc all.
    FlushCommentCountsJob,
    ContentCleanupJob,
    {
      provide: BookmarkRepository,
      inject: [buildTransactionHostToken('content')],
      useFactory: (txHost: ModuleTransactionHost) => new BookmarkRepository(() => txHost.tx),
    },
    {
      provide: ModerationActionRepository,
      inject: [buildTransactionHostToken('content')],
      useFactory: (txHost: ModuleTransactionHost) => new ModerationActionRepository(() => txHost.tx),
    },
    {
      provide: PostSummaryRepository,
      inject: [buildTransactionHostToken('content')],
      useFactory: (txHost: ModuleTransactionHost) => new PostSummaryRepository(() => txHost.tx),
    },

    // 3. Transactional Outbox Writer (ghi vào content.outbox_events trong transaction đang mở)
    {
      provide: CONTENT_OUTBOX,
      inject: [buildTransactionHostToken('content')],
      useFactory: (txHost: ModuleTransactionHost): ContentOutbox =>
        new OutboxWriter(() => txHost.tx, contentOutboxEvents, CONTENT_EVENT_PRODUCER),
    },

    // 4. Ports Adapters (Event Bus & Commerce Service)
    {
      provide: EVENT_PUBLISHER_PORT,
      inject: [REDIS],
      useFactory: (redis: Redis): EventPublisherPort => {
        const bus = new RedisStreamsEventBus(redis);
        return {
          async publish(event: EventEnvelope): Promise<void> {
            await bus.publish(STREAMS.content, event);
          },
        };
      },
    },
    {
      provide: USER_DIRECTORY_PORT,
      inject: [AccessFacade],
      useFactory: (access: AccessFacade): UserDirectoryPort => ({
        getDisplayNames: (userIds) => access.getDisplayNames(userIds),
      }),
    },
    {
      provide: COMMERCE_SERVICE_PORT,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef): CommerceServicePort => createCommerceServicePort(moduleRef),
    },

    // 5. Application Use Cases
    {
      provide: POST_MEDIA_PORT,
      inject: [MediaFacade],
      useFactory: (media: MediaFacade): PostMediaPort => ({
        findMediaInfo: async (mediaIds) =>
          new Map((await media.getKinds(mediaIds)).map(({ id, ...info }) => [id, info])),
        getImages: async (mediaIds) =>
          new Map(Object.entries(await media.getImages(mediaIds)).map(([id, image]) => [id, { id, ...image }])),
        getPlayback: async (mediaIds) =>
          new Map(Object.entries(await media.getPlayback(mediaIds))),
      }),
    },
    {
      provide: PostImagesResolver,
      inject: [POST_MEDIA_PORT],
      useFactory: (postMedia: PostMediaPort) => new PostImagesResolver(postMedia),
    },
    {
      provide: CreateDraftUseCase,
      inject: [PostRepository, POST_MEDIA_PORT],
      useFactory: (postRepo: PostRepository, postMedia: PostMediaPort) => new CreateDraftUseCase(postRepo, postMedia),
    },
    {
      provide: UpdatePostUseCase,
      inject: [PostRepository, CONTENT_OUTBOX, POST_MEDIA_PORT, CONTENT_GATE_PORT],
      useFactory: (postRepo: PostRepository, outbox: ContentOutbox, postMedia: PostMediaPort, gate: ContentGatePort) =>
        new UpdatePostUseCase(postRepo, outbox, postMedia, gate),
    },
    {
      provide: PublishPostUseCase,
      inject: [PostRepository, CONTENT_OUTBOX, COMMERCE_SERVICE_PORT, PostShareLinks, POST_MEDIA_PORT, CONTENT_GATE_PORT],
      useFactory: (
        postRepo: PostRepository,
        outbox: ContentOutbox,
        commerceService: CommerceServicePort,
        shareLinks: PostShareLinks,
        postMedia: PostMediaPort, gate: ContentGatePort,
      ) => new PublishPostUseCase(postRepo, outbox, commerceService, shareLinks, postMedia, gate),
    },
    {
      provide: DeletePostUseCase,
      inject: [PostRepository, CONTENT_OUTBOX],
      useFactory: (postRepo: PostRepository, outbox: ContentOutbox) =>
        new DeletePostUseCase(postRepo, outbox),
    },
    {
      provide: GetPostDetailUseCase,
      inject: [PostRepository, ReactionRepository, BookmarkRepository, USER_DIRECTORY_PORT, PostShareLinks],
      useFactory: (
        postRepo: PostRepository,
        reactionRepo: ReactionRepository,
        bookmarkRepo: BookmarkRepository,
        userDirectory: UserDirectoryPort,
        shareLinks: PostShareLinks,
      ) => new GetPostDetailUseCase(postRepo, reactionRepo, bookmarkRepo, userDirectory, shareLinks),
    },
    {
      provide: ListPostsUseCase,
      inject: [PostRepository, USER_DIRECTORY_PORT, ReactionRepository, BookmarkRepository],
      useFactory: (
        postRepo: PostRepository,
        userDirectory: UserDirectoryPort,
        reactionRepo: ReactionRepository,
        bookmarkRepo: BookmarkRepository,
      ) => new ListPostsUseCase(postRepo, userDirectory, reactionRepo, bookmarkRepo),
    },
    {
      provide: ListUserPostsUseCase,
      inject: [PostRepository, USER_DIRECTORY_PORT],
      useFactory: (postRepo: PostRepository, userDirectory: UserDirectoryPort) =>
        new ListUserPostsUseCase(postRepo, userDirectory),
    },
    {
      provide: SetReactionUseCase,
      inject: [PostRepository, ReactionRepository, CONTENT_OUTBOX],
      useFactory: (postRepo: PostRepository, reactionRepo: ReactionRepository, outbox: ContentOutbox) =>
        new SetReactionUseCase(postRepo, reactionRepo, outbox),
    },
    {
      provide: GetPostStatsUseCase,
      inject: [PostRepository],
      useFactory: (postRepo: PostRepository) => new GetPostStatsUseCase(postRepo),
    },
    {
      provide: AddCommentUseCase,
      inject: [
        PostRepository,
        CommentRepository,
        CONTENT_OUTBOX,
        USER_DIRECTORY_PORT,
        CONTENT_GATE_PORT,
        PostCounterDeltaRepository,
        CommentAbuse,
      ],
      useFactory: (
        postRepo: PostRepository,
        commentRepo: CommentRepository,
        outbox: ContentOutbox,
        userDirectory: UserDirectoryPort,
        gate: ContentGatePort,
        counterDeltas: PostCounterDeltaRepository,
        abuse: CommentAbuse,
      ) => new AddCommentUseCase(postRepo, commentRepo, outbox, userDirectory, gate, counterDeltas, abuse),
    },
    {
      provide: EditCommentUseCase,
      inject: [CommentRepository, CONTENT_OUTBOX, PostRepository, CONTENT_GATE_PORT, USER_DIRECTORY_PORT, CommentAbuse],
      useFactory: (
        commentRepo: CommentRepository,
        outbox: ContentOutbox,
        postRepo: PostRepository,
        gate: ContentGatePort,
        userDirectory: UserDirectoryPort,
        abuse: CommentAbuse,
      ) => new EditCommentUseCase(commentRepo, outbox, postRepo, gate, userDirectory, abuse),
    },
    {
      provide: DeleteCommentUseCase,
      inject: [CommentRepository, PostRepository, CONTENT_OUTBOX],
      useFactory: (commentRepo: CommentRepository, postRepo: PostRepository, outbox: ContentOutbox) =>
        new DeleteCommentUseCase(commentRepo, postRepo, outbox),
    },
    {
      provide: ListCommentsUseCase,
      inject: [PostRepository, CommentRepository, CommentReactionRepository, USER_DIRECTORY_PORT],
      useFactory: (
        postRepo: PostRepository,
        commentRepo: CommentRepository,
        commentReactionRepo: CommentReactionRepository,
        userDirectory: UserDirectoryPort,
      ) => new ListCommentsUseCase(postRepo, commentRepo, commentReactionRepo, userDirectory),
    },
    {
      provide: SetCommentReactionUseCase,
      inject: [CommentRepository, CommentReactionRepository, CONTENT_OUTBOX, PostRepository],
      useFactory: (
        commentRepo: CommentRepository,
        commentReactionRepo: CommentReactionRepository,
        outbox: ContentOutbox,
        postRepo: PostRepository,
      ) => new SetCommentReactionUseCase(commentRepo, commentReactionRepo, outbox, postRepo),
    },
    {
      provide: BookmarkPostUseCase,
      inject: [PostRepository, BookmarkRepository],
      useFactory: (postRepo: PostRepository, bookmarkRepo: BookmarkRepository) =>
        new BookmarkPostUseCase(postRepo, bookmarkRepo),
    },
    {
      provide: ListBookmarksUseCase,
      inject: [BookmarkRepository, PostRepository, USER_DIRECTORY_PORT, ReactionRepository],
      useFactory: (
        bookmarkRepo: BookmarkRepository,
        postRepo: PostRepository,
        userDirectory: UserDirectoryPort,
        reactionRepo: ReactionRepository,
      ) => new ListBookmarksUseCase(bookmarkRepo, postRepo, userDirectory, reactionRepo),
    },
    {
      provide: TrackShareUseCase,
      inject: [PostRepository, CONTENT_OUTBOX, PostShareLinks],
      useFactory: (postRepo: PostRepository, outbox: ContentOutbox, shareLinks: PostShareLinks) =>
        new TrackShareUseCase(postRepo, outbox, shareLinks),
    },
    {
      provide: AdminModeratePostUseCase,
      inject: [PostRepository, ModerationActionRepository, CONTENT_OUTBOX],
      useFactory: (postRepo: PostRepository, modRepo: ModerationActionRepository, outbox: ContentOutbox) =>
        new AdminModeratePostUseCase(postRepo, modRepo, outbox),
    },
    {
      provide: GetMyReactionUseCase,
      inject: [ReactionRepository],
      useFactory: (reactionRepo: ReactionRepository) => new GetMyReactionUseCase(reactionRepo),
    },
    {
      provide: ListAdminPostsUseCase,
      inject: [PostRepository, USER_DIRECTORY_PORT],
      useFactory: (postRepo: PostRepository, userDirectory: UserDirectoryPort) =>
        new ListAdminPostsUseCase(postRepo, userDirectory),
    },
    {
      provide: GetAdminPostDetailUseCase,
      inject: [PostRepository, ModerationActionRepository, USER_DIRECTORY_PORT],
      useFactory: (
        postRepo: PostRepository,
        modRepo: ModerationActionRepository,
        userDirectory: UserDirectoryPort,
      ) => new GetAdminPostDetailUseCase(postRepo, modRepo, userDirectory),
    },
    {
      provide: SavePostSummaryUseCase,
      inject: [PostRepository, PostSummaryRepository],
      useFactory: (postRepo: PostRepository, postSummaryRepo: PostSummaryRepository) =>
        new SavePostSummaryUseCase(postRepo, postSummaryRepo),
    },
    {
      provide: MarkPostSummaryCheckedUseCase,
      inject: [PostRepository, PostSummaryRepository],
      useFactory: (postRepo: PostRepository, postSummaryRepo: PostSummaryRepository) =>
        new MarkPostSummaryCheckedUseCase(postRepo, postSummaryRepo),
    },
    {
      provide: GetPostSummaryUseCase,
      inject: [PostRepository, PostSummaryRepository, CommentRepository],
      useFactory: (
        postRepo: PostRepository,
        postSummaryRepo: PostSummaryRepository,
        commentRepo: CommentRepository,
      ) => new GetPostSummaryUseCase(postRepo, postSummaryRepo, commentRepo),
    },
    {
      provide: SampleCommentsUseCase,
      inject: [PostRepository, CommentRepository],
      useFactory: (postRepo: PostRepository, commentRepo: CommentRepository) =>
        new SampleCommentsUseCase(postRepo, commentRepo),
    },
    {
      provide: GetCommentStatsUseCase,
      inject: [PostRepository, CommentRepository],
      useFactory: (postRepo: PostRepository, commentRepo: CommentRepository) =>
        new GetCommentStatsUseCase(postRepo, commentRepo),
    },
    {
      provide: ReconcileHeldSummariesUseCase,
      inject: [PostSummaryRepository],
      useFactory: (postSummaryRepo: PostSummaryRepository) =>
        new ReconcileHeldSummariesUseCase(postSummaryRepo),
    },

    // 6. Guard cho optional authentication
    OptionalAuthGuard,

    // 7. Background Outbox Relay worker
    ContentOutboxRelay,

    // 8. Facade cho các module khác
    ContentFacade,
  ],
  exports: [ContentFacade, MediaModule, FeedModule],
})
export class ContentModule {}
