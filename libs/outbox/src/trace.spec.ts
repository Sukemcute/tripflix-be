import { AsyncLocalStorage } from 'node:async_hooks';
import { ROOT_CONTEXT, context, type Context, type ContextManager } from '@opentelemetry/api';
import type { EventEnvelope } from '@tripflix/contracts';
import { contextFromTraceparent, type EventBus } from '@tripflix/event-bus';
import { OutboxRelay } from './relay.js';
import { MemoryOutboxStore } from './store.js';
import { buildEventEnvelope } from './writer.js';

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

/** Context theo async như SDK thật; không đăng ký tracer nên span là span rỗng mang context của cha. */
class AsyncContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();
  active = (): Context => this.storage.getStore() ?? ROOT_CONTEXT;
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(ctx: Context, fn: F, thisArg?: ThisParameterType<F>, ...args: A) {
    return this.storage.run(ctx, () => fn.call(thisArg, ...args));
  }
  bind<T>(_ctx: Context, target: T): T {
    return target;
  }
  enable(): this {
    return this;
  }
  disable(): this {
    this.storage.disable();
    return this;
  }
}

function createBus() {
  const published: EventEnvelope[] = [];
  const bus: EventBus = {
    publish: async (_stream, event) => {
      published.push(event);
      return `${published.length}-0`;
    },
  };
  return { bus, published };
}

describe('traceparent qua outbox (TF99)', () => {
  beforeAll(() => {
    context.setGlobalContextManager(new AsyncContextManager());
  });

  afterAll(() => {
    context.disable();
  });

  it('writer ghi traceparent của span đang chạy (request HTTP)', () => {
    const envelope = context.with(contextFromTraceparent(TRACEPARENT)!, () =>
      buildEventEnvelope({ type: 'content.comment.created', payload: {} }, 'core-api/content'),
    );
    expect(envelope.traceparent).toBe(TRACEPARENT);
  });

  it('ngoài request (job nền) thì sự kiện không có traceparent', () => {
    const envelope = buildEventEnvelope({ type: 'content.comment.created', payload: {} }, 'core-api/content');
    expect(envelope.traceparent).toBeUndefined();
  });

  it('relay gửi sự kiện kèm traceparent để consumer nối tiếp trace', async () => {
    const store = new MemoryOutboxStore();
    store.add(buildEventEnvelope({ type: 'content.comment.created', payload: {}, traceparent: TRACEPARENT }, 'core-api/content'));
    const { bus, published } = createBus();

    await new OutboxRelay({ store, bus, stream: 'stream:core.content' }).publishPending();

    expect(published).toHaveLength(1);
    expect(published[0]!.traceparent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
  });

  it('relay gửi nguyên sự kiện không có traceparent', async () => {
    const store = new MemoryOutboxStore();
    const envelope = buildEventEnvelope({ type: 'content.comment.created', payload: {} }, 'core-api/content');
    store.add(envelope);
    const { bus, published } = createBus();

    await new OutboxRelay({ store, bus, stream: 'stream:core.content' }).publishPending();

    expect(published).toEqual([envelope]);
  });
});
