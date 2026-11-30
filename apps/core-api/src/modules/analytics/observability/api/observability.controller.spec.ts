import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthModule, InvalidAccessTokenError, MemorySidBlocklist } from '@tripflix/auth';
import request from 'supertest';
import { AnalyticsModule } from '../../analytics.module.js';
import { AI_USAGE_STORE } from '../../ai-usage/application/ai-usage.use-cases.js';
import { AI_INSIGHTS_STORE } from '../../ai-insights/application/ai-insights.store.js';
import { USER_ACTIVITY_STORE } from '../../user-activity/application/user-activity.use-cases.js';
import { UserActivityRetentionJob } from '../../user-activity/jobs/user-activity-retention.job.js';
import { AiUsageConsumer } from '../../ai-usage/consumers/ai-usage.consumer.js';
import { TELEMETRY_ENV } from '../application/observability.service.js';
import { BOOKING_FUNNEL_STORE } from '../../booking-funnel/application/booking-funnel.use-cases.js';
import { PipelineHealthService } from '../application/pipeline-health.service.js';

/** Redis giả: chỉ stream:core.content có group core-analytics, không consumer nào, 3 sự kiện chưa đọc. */
const fakeRedis = {
  xinfo: async (kind: string, stream: string) => {
    if (kind === 'CONSUMERS') return [];
    if (stream !== 'stream:core.content') throw new Error('ERR no such key');
    return [
      [
        'name',
        'core-analytics',
        'consumers',
        0,
        'pending',
        0,
        'last-delivered-id',
        '0-0',
        'entries-read',
        null,
        'lag',
        3,
      ],
    ];
  },
  xlen: async (stream: string) => (stream === 'stream:core.content' ? 3 : 0),
  xrevrange: async () => [],
};

describe('observability HTTP authorization', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        AnalyticsModule,
        AuthModule.forRootAsync({
          useFactory: () => ({
            verifier: async (token) => {
              if (!['superadmin', 'moderator', 'member'].includes(token)) throw new InvalidAccessTokenError();
              return {
                userId: 'test-user',
                role: token as 'superadmin' | 'moderator' | 'member',
                sid: 'test-session',
                exp: Math.floor(Date.now() / 1000) + 300,
              };
            },
            blocklist: new MemorySidBlocklist(),
          }),
        }),
      ],
    })
      .overrideProvider(TELEMETRY_ENV)
      .useValue({})
      .overrideProvider(AI_USAGE_STORE)
      .useValue({ summarize: async () => [] })
      .overrideProvider(AiUsageConsumer)
      .useValue({})
      .overrideProvider(USER_ACTIVITY_STORE)
      .useValue({})
      .overrideProvider(AI_INSIGHTS_STORE)
      .useValue({})
      .overrideProvider(BOOKING_FUNNEL_STORE)
      .useValue({})
      .overrideProvider(PipelineHealthService)
      .useValue(new PipelineHealthService(fakeRedis as never, {}))
      .overrideProvider(UserActivityRetentionJob)
      .useValue({})
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });

  for (const path of [
    '/observability',
    '/observability/traces',
    '/observability/pipeline',
    `/observability/traces/${'a'.repeat(32)}`,
    '/ai-usage',
  ]) {
    it(`requires a staff session and superadmin role for ${path || 'overview'}`, async () => {
      const client = request(app.getHttpServer());
      const url = `/api/analytics${path}`;
      await client.get(url).expect(401);
      await client.get(url).set('Authorization', 'Bearer invalid').expect(401);
      await client.get(url).set('Authorization', 'Bearer member').expect(403);
      await client.get(url).set('Authorization', 'Bearer moderator').expect(403);
    });
  }
  it('serves explicit unconfigured state and rejects invalid filters for superadmin', async () => {
    const client = request(app.getHttpServer());
    const overview = await client
      .get('/api/analytics/observability')
      .set('Authorization', 'Bearer superadmin')
      .expect(200);
    expect(overview.headers['cache-control']).toBe('no-store');
    expect(overview.body.metricsSource.status).toBe('not_configured');
    await client
      .get('/api/analytics/observability?range=90d')
      .set('Authorization', 'Bearer superadmin')
      .expect(400);
    await client
      .get('/api/analytics/observability/traces/bad-id')
      .set('Authorization', 'Bearer superadmin')
      .expect(400);
  });
  it('báo group không có consumer mà còn việc là stalled, kể cả khi chưa cấu hình Prometheus (TF122)', async () => {
    const client = request(app.getHttpServer());
    const report = await client
      .get('/api/analytics/observability/pipeline')
      .set('Authorization', 'Bearer superadmin')
      .expect(200);
    expect(report.headers['cache-control']).toBe('no-store');
    expect(report.body).toMatchObject({
      status: 'stalled',
      range: '1h',
      metricsSource: 'not_configured',
      throughput: [],
      deadLetter: { length: 0, byGroup: {}, recent: [] },
    });
    expect(report.body.groups).toEqual([
      {
        stream: 'stream:core.content',
        group: 'core-analytics',
        status: 'stalled',
        lag: 3,
        pending: 0,
        activeConsumers: 0,
        totalConsumers: 0,
        lastDeliveredAgoMs: null,
      },
    ]);
    await client
      .get('/api/analytics/observability/pipeline?range=7d')
      .set('Authorization', 'Bearer superadmin')
      .expect(400);
  });
  it('keeps the merged AI usage endpoint available beside observability', async () => {
    const report = await request(app.getHttpServer())
      .get('/api/analytics/ai-usage')
      .set('Authorization', 'Bearer superadmin')
      .expect(200);
    expect(report.headers['cache-control']).toBe('no-store');
    expect(report.body.total).toMatchObject({ calls: 0, costUsd: 0 });
  });
});
