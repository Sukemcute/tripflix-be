import { randomUUID } from 'node:crypto';
import type { EventEnvelope } from '@tripflix/contracts';
import { startRedis, type RedisFixture } from '@tripflix/testing';
import { Redis } from 'ioredis';
import { RedisStreamsConsumer } from './consumer.js';
import { readPipelineSnapshot } from './health.js';
import { RedisStreamsEventBus, STREAMS } from './index.js';
import type { ConsumeOutcome, ConsumerMetrics } from './metrics.js';

const createEvent = (type = 'access.user.registered'): EventEnvelope => ({
  eventId: randomUUID(),
  type,
  version: 1,
  occurredAt: new Date().toISOString(),
  producer: 'test',
  userId: null,
  payload: {},
});

/** Ghi lại mọi lần đếm để kiểm tra, thay cho OpenTelemetry. */
function fakeMetrics() {
  const calls: { outcome: ConsumeOutcome; group: string; stream: string; hasDuration: boolean }[] = [];
  const metrics: ConsumerMetrics = {
    record: (outcome, { group, stream }, durationSeconds) =>
      calls.push({ outcome, group, stream, hasDuration: durationSeconds !== undefined }),
  };
  return { calls, metrics };
}

describe('Đo dây chuyền sự kiện trên Redis thật (TF122)', () => {
  let fixture: RedisFixture;
  let redis: Redis;
  let bus: RedisStreamsEventBus;
  /** Kết nối riêng của consumer trong test; đóng trước khi tắt Redis để không báo lỗi kết nối ra stderr. */
  const connections: Redis[] = [];
  const duplicate = () => {
    const connection = redis.duplicate();
    connections.push(connection);
    return connection;
  };

  beforeAll(async () => {
    fixture = await startRedis();
    redis = new Redis(fixture.url);
    bus = new RedisStreamsEventBus(redis);
  });
  afterAll(async () => {
    for (const connection of connections) connection.disconnect();
    redis?.disconnect();
    await fixture?.stop();
  });
  beforeEach(async () => {
    await redis.flushall();
  });

  it('đếm ok, retry và dead_letter theo group, stream', async () => {
    const { calls, metrics } = fakeMetrics();
    let shouldFail = true;
    const consumer = new RedisStreamsConsumer({
      redis: duplicate(),
      group: 'core-analytics',
      consumer: 'replica-1',
      streams: [STREAMS.access],
      handler: async () => {
        if (shouldFail) throw new Error('db down');
      },
      blockMs: 50,
      claimIdleMs: 50,
      maxDeliveries: 1,
      metrics,
    });
    await consumer.ensureGroups();
    await bus.publish(STREAMS.access, createEvent());
    await consumer.pollOnce(); // lỗi lần 1: retry
    await new Promise((resolve) => setTimeout(resolve, 80));
    await consumer.pollOnce(); // giao lần 2 > maxDeliveries: dead_letter
    shouldFail = false;
    await bus.publish(STREAMS.access, createEvent());
    await consumer.pollOnce(); // ok

    expect(calls.map((c) => c.outcome)).toEqual(['retry', 'dead_letter', 'ok']);
    expect(calls.every((c) => c.group === 'core-analytics' && c.stream === STREAMS.access)).toBe(true);
    expect(calls.map((c) => c.hasDuration)).toEqual([true, false, true]);
  });

  it('chụp lag, pending, consumer và dead-letter; group không ai đọc thì lag tăng', async () => {
    const { metrics } = fakeMetrics();
    const consumer = new RedisStreamsConsumer({
      redis: duplicate(),
      group: 'core-analytics',
      consumer: 'replica-1',
      streams: [STREAMS.content],
      handler: async () => undefined,
      blockMs: 50,
      metrics,
    });
    await consumer.ensureGroups();
    await bus.publish(STREAMS.content, createEvent('content.post.published'));
    await consumer.pollOnce();
    // Consumer "chết": không đọc nữa, sự kiện mới vẫn vào stream.
    await bus.publish(STREAMS.content, createEvent('content.post.published'));
    await bus.publish(STREAMS.content, createEvent('content.post.published'));
    await redis.xadd(
      STREAMS.deadLetter,
      '*',
      'event',
      JSON.stringify(createEvent('content.post.viewed')),
      'stream',
      STREAMS.content,
      'group',
      'core-analytics',
      'messageId',
      '1-0',
      'reason',
      'Giao quá 5 lần',
    );

    const snapshot = await readPipelineSnapshot(redis, { streams: [STREAMS.content, STREAMS.ai] });

    const content = snapshot.streams.find((s) => s.stream === STREAMS.content)!;
    expect(content.length).toBe(3);
    expect(content.groups).toHaveLength(1);
    expect(content.groups[0]).toMatchObject({ name: 'core-analytics', lag: 2, hasUndelivered: true, pending: 0 });
    expect(content.groups[0]!.lastDeliveredAt).toBeGreaterThan(0);
    expect(content.groups[0]!.consumers).toEqual([
      expect.objectContaining({ name: 'replica-1', pending: 0 }),
    ]);
    // Stream chưa có thì trả rỗng, không lỗi.
    expect(snapshot.streams.find((s) => s.stream === STREAMS.ai)).toEqual({
      stream: STREAMS.ai,
      length: 0,
      groups: [],
    });
    expect(snapshot.deadLetter.length).toBe(1);
    expect(snapshot.deadLetter.byGroup).toEqual({ 'core-analytics': 1 });
    expect(snapshot.deadLetter.recent[0]).toMatchObject({
      group: 'core-analytics',
      type: 'content.post.viewed',
      reason: 'Giao quá 5 lần',
    });
  });

  it('Redis không đếm được lag (có XDEL) thì vẫn biết group còn sự kiện chưa giao', async () => {
    const { metrics } = fakeMetrics();
    const consumer = new RedisStreamsConsumer({
      redis: duplicate(),
      group: 'core-analytics',
      consumer: 'replica-1',
      streams: [STREAMS.content],
      handler: async () => undefined,
      blockMs: 50,
      metrics,
    });
    await consumer.ensureGroups();
    await bus.publish(STREAMS.content, createEvent('content.post.published'));
    await consumer.pollOnce();
    const undeliveredId = await bus.publish(STREAMS.content, createEvent('content.post.published'));
    await bus.publish(STREAMS.content, createEvent('content.post.published'));
    // Xoá một bản ghi group chưa đọc: Redis không còn tính được lag.
    await redis.xdel(STREAMS.content, undeliveredId);

    const snapshot = await readPipelineSnapshot(redis, { streams: [STREAMS.content] });

    expect(snapshot.streams[0]!.groups[0]).toMatchObject({ lag: null, hasUndelivered: true, pending: 0 });
  });

  it('lúc bật, xoá consumer cũ đã im và không giữ việc; giữ lại consumer còn giữ việc', async () => {
    const make = (name: string, handler: () => Promise<void>) =>
      new RedisStreamsConsumer({
        redis: duplicate(),
        group: 'core-analytics',
        consumer: name,
        streams: [STREAMS.content],
        handler,
        blockMs: 50,
        claimIdleMs: 60_000,
        metrics: fakeMetrics().metrics,
        pruneIdleConsumersAfterMs: 50,
      });
    const finished = make('container-old', async () => undefined);
    await finished.ensureGroups();
    await bus.publish(STREAMS.content, createEvent('content.post.published'));
    await finished.pollOnce(); // xử lý xong, XACK: không giữ việc
    const holding = make('container-crashed', async () => {
      throw new Error('chết giữa chừng');
    });
    await bus.publish(STREAMS.content, createEvent('content.post.published'));
    await holding.pollOnce(); // lỗi, không XACK: còn giữ 1 việc
    await new Promise((resolve) => setTimeout(resolve, 80));

    const removed = await make('container-new', async () => undefined).pruneIdleConsumers();

    const names = ((await redis.xinfo('CONSUMERS', STREAMS.content, 'core-analytics')) as string[][]).map(
      (row) => row[row.indexOf('name') + 1],
    );
    expect(removed).toBe(1);
    expect(names).toEqual(['container-crashed']);
  });
});
