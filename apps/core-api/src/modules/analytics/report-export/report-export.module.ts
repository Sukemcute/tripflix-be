import { Module } from '@nestjs/common';
import { createDb, createPool } from '@tripflix/db';
import { DrizzleIdempotencyStore, IdempotencyModule } from '@tripflix/idempotency';
import { S3ObjectStorage, type ObjectStorage } from '@tripflix/storage';
import type pg from 'pg';
import { dbUrlOf, type CoreEnv } from '../../../platform/env.js';
import { CORE_ENV, DB_POOLS, type DbPools } from '../../../platform/tokens.js';
import { AccessModule } from '../../access/index.js';
import { analyticsIdempotencyKeys } from '../db/schema/index.js';
import { ReportExportsController } from './api/report-exports.controller.js';
import { ExportQueries } from './application/export-queries.use-cases.js';
import {
  EXPORT_LIMITS,
  EXPORT_METRICS,
  EXPORT_SOURCES,
  EXPORT_STORAGE,
  REPORT_EXPORT_STORE,
  REPORT_EXPORT_WORKER_STORE,
  USER_CONTACT_LOOKUP,
  type ExportLimits,
  type UserContactLookup,
  type ReportExportStore,
} from './application/ports.js';
import { RequestExportUseCase } from './application/request-export.use-case.js';
import { RunExportUseCase } from './application/run-export.use-case.js';
import { AccessUserContacts } from './infra/access-user-contacts.js';
import { DrizzleReportExportStore } from './infra/drizzle-report-export.store.js';
import { createExportSources } from './infra/export-sources.js';
import { createExportMetrics } from './infra/otel-export.metrics.js';
import { ReportExportCleanupJob } from './jobs/report-export-cleanup.job.js';
import { EXPORT_POOL, ReportExportWorker } from './jobs/report-export.worker.js';

/** Một câu đọc lô quá lâu (bảng nguồn phình to bất thường) thì huỷ, job thử lại sau; không giữ kết nối vô hạn. */
const EXPORT_STATEMENT_TIMEOUT_MS = 60_000;

const isWorkerRole = (env: CoreEnv) => env.APP_ROLE === 'worker' || env.APP_ROLE === 'all';

/**
 * Xuất báo cáo chạy nền (TF123). Bulkhead: worker có pool Postgres riêng (concurrency + 1 kết nối), không đụng pool
 * 3 kết nối của analytics mà API và consumer đang dùng. Export kẹt hay chậm cũng chỉ hết kết nối của chính nó.
 */
@Module({
  imports: [
    // Tên, email người dùng trong file xuất (cùng cách AiInsightsModule, UserActivityModule).
    AccessModule,
    IdempotencyModule.forFeature({
      inject: [DB_POOLS],
      useFactory: (pools: DbPools) => new DrizzleIdempotencyStore(createDb(pools.analytics), analyticsIdempotencyKeys),
    }),
  ],
  controllers: [ReportExportsController],
  providers: [
    {
      provide: EXPORT_LIMITS,
      inject: [CORE_ENV],
      useFactory: (env: CoreEnv): ExportLimits => ({
        concurrency: env.ANALYTICS_EXPORT_CONCURRENCY,
        maxQueued: env.ANALYTICS_EXPORT_MAX_QUEUED,
        maxActivePerUser: env.ANALYTICS_EXPORT_MAX_ACTIVE_PER_USER,
        isSyntheticEnabled: env.ANALYTICS_EXPORT_SYNTHETIC_ENABLED,
      }),
    },
    {
      provide: EXPORT_POOL,
      inject: [CORE_ENV],
      useFactory: (env: CoreEnv): pg.Pool | null =>
        isWorkerRole(env)
          ? createPool({
              url: dbUrlOf(env, 'analytics'),
              max: env.ANALYTICS_EXPORT_CONCURRENCY + 1,
              applicationName: 'core-api:analytics-export',
              statementTimeoutMs: EXPORT_STATEMENT_TIMEOUT_MS,
              connectionTimeoutMs: env.DB_CONNECTION_TIMEOUT_MS,
            })
          : null,
    },
    {
      provide: REPORT_EXPORT_STORE,
      inject: [DB_POOLS],
      useFactory: (pools: DbPools) => new DrizzleReportExportStore(createDb(pools.analytics)),
    },
    {
      provide: REPORT_EXPORT_WORKER_STORE,
      inject: [EXPORT_POOL, REPORT_EXPORT_STORE],
      useFactory: (pool: pg.Pool | null, apiStore: ReportExportStore) =>
        pool ? new DrizzleReportExportStore(createDb(pool)) : apiStore,
    },
    {
      provide: EXPORT_SOURCES,
      inject: [EXPORT_POOL, DB_POOLS, USER_CONTACT_LOOKUP],
      useFactory: (pool: pg.Pool | null, pools: DbPools, contacts: UserContactLookup) =>
        createExportSources(createDb(pool ?? pools.analytics), contacts),
    },
    { provide: USER_CONTACT_LOOKUP, useExisting: AccessUserContacts },
    AccessUserContacts,
    {
      provide: EXPORT_STORAGE,
      inject: [CORE_ENV],
      useFactory: (env: CoreEnv): ObjectStorage =>
        new S3ObjectStorage({
          region: env.AWS_REGION,
          bucket: env.S3_MEDIA_BUCKET,
          keyPrefix: env.S3_KEY_PREFIX,
          cdnBaseUrl: env.MEDIA_CDN_URL ?? '',
        }),
    },
    {
      provide: EXPORT_METRICS,
      inject: [REPORT_EXPORT_STORE],
      useFactory: (store: ReportExportStore) => createExportMetrics(store),
    },
    RequestExportUseCase,
    ExportQueries,
    RunExportUseCase,
    ReportExportWorker,
    ReportExportCleanupJob,
  ],
})
export class ReportExportModule {}
