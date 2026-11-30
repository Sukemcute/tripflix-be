import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  trace,
  type Context,
  type ContextManager,
  type Span,
  type SpanOptions,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import { contextFromTraceparent, currentTraceparent, runInEventTrace } from './trace-context.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;

/** Context theo async như SDK thật, để kiểm handler chạy trong đúng span. */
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

interface RecordedSpan {
  name: string;
  options: SpanOptions;
  parentSpanId: string | undefined;
  status?: SpanStatusCode;
  isEnded: boolean;
}

/** Tracer ghi lại span đã mở, thay cho SDK trong test. */
function createRecordingProvider(spans: RecordedSpan[]): TracerProvider {
  const tracer = {
    startSpan(name: string, options: SpanOptions = {}, ctx: Context = context.active()): Span {
      const parent = trace.getSpanContext(ctx);
      const recorded: RecordedSpan = { name, options, parentSpanId: parent?.spanId, isEnded: false };
      spans.push(recorded);
      const spanContext = { traceId: parent?.traceId ?? randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'), traceFlags: 1 };
      return {
        spanContext: () => spanContext,
        setStatus: (status: { code: SpanStatusCode }) => {
          recorded.status = status.code;
        },
        end: () => {
          recorded.isEnded = true;
        },
      } as unknown as Span;
    },
  } as unknown as Tracer;
  return { getTracer: () => tracer };
}

describe('traceparent (TF99)', () => {
  const spans: RecordedSpan[] = [];

  beforeAll(() => {
    context.setGlobalContextManager(new AsyncContextManager());
    trace.setGlobalTracerProvider(createRecordingProvider(spans));
  });

  afterAll(() => {
    context.disable();
    trace.disable();
  });

  beforeEach(() => {
    spans.length = 0;
  });

  it('đọc và ghi lại đúng traceparent W3C', () => {
    const ctx = contextFromTraceparent(TRACEPARENT);
    expect(ctx).toBeDefined();
    expect(currentTraceparent(ctx)).toBe(TRACEPARENT);
  });

  it('không có span đang chạy thì không có traceparent', () => {
    expect(currentTraceparent(ROOT_CONTEXT)).toBeUndefined();
  });

  it.each([
    ['thiếu', undefined],
    ['sai dạng', 'abc'],
    ['phiên bản lạ', `01-${TRACE_ID}-${SPAN_ID}-01`],
    ['traceId toàn số 0', `00-${'0'.repeat(32)}-${SPAN_ID}-01`],
    ['chữ hoa', `00-${TRACE_ID.toUpperCase()}-${SPAN_ID}-01`],
  ])('bỏ qua traceparent %s', (_label, value) => {
    expect(contextFromTraceparent(value)).toBeUndefined();
  });

  it('chạy handler trong span con của span đã ghi sự kiện', async () => {
    let seenInside: string | undefined;
    const result = await runInEventTrace({ traceparent: TRACEPARENT }, 'consume content.comment.created', { 'messaging.system': 'redis' }, async () => {
      await Promise.resolve();
      seenInside = currentTraceparent();
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(spans).toEqual([
      expect.objectContaining({
        name: 'consume content.comment.created',
        parentSpanId: SPAN_ID,
        isEnded: true,
        options: expect.objectContaining({ kind: SpanKind.CONSUMER, attributes: { 'messaging.system': 'redis' } }),
      }),
    ]);
    // Cùng trace, nhưng span bên trong là span con chứ không phải span gốc.
    expect(seenInside).toMatch(new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`));
    expect(seenInside).not.toBe(TRACEPARENT);
  });

  it('handler lỗi thì đánh dấu span lỗi, vẫn đóng span và ném lỗi tiếp', async () => {
    await expect(
      runInEventTrace({ traceparent: TRACEPARENT }, 'consume x', {}, () => Promise.reject(new Error('SMTP lỗi'))),
    ).rejects.toThrow('SMTP lỗi');
    expect(spans[0]).toMatchObject({ status: SpanStatusCode.ERROR, isEnded: true });
  });

  it('sự kiện không có traceparent thì chạy như cũ, không mở span', async () => {
    await expect(runInEventTrace({}, 'consume x', {}, () => Promise.resolve(1))).resolves.toBe(1);
    expect(spans).toHaveLength(0);
  });
});
