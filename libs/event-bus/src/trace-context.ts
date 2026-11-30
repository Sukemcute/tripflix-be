import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  isSpanContextValid,
  trace,
  type Attributes,
  type Context,
  type SpanContext,
} from '@opentelemetry/api';

/**
 * Truyền trace qua sự kiện theo chuẩn W3C Trace Context (TF99 bước 2): `00-<traceId 32 hex>-<spanId 16 hex>-<cờ 2 hex>`.
 * Chỉ dùng @opentelemetry/api: service không bật SDK thì không có span nào, các hàm trả undefined, không tốn gì.
 */
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** traceparent của span đang chạy; không có span hợp lệ (ngoài request, SDK tắt) thì undefined. */
export function currentTraceparent(ctx: Context = context.active()): string | undefined {
  const span = trace.getSpanContext(ctx);
  if (!span || !isSpanContextValid(span)) return undefined;
  return `00-${span.traceId}-${span.spanId}-${span.traceFlags.toString(16).padStart(2, '0')}`;
}

/** Context có span cha lấy từ traceparent của sự kiện; thiếu hoặc sai dạng thì undefined (không mở span). */
export function contextFromTraceparent(traceparent: string | undefined): Context | undefined {
  const match = traceparent ? TRACEPARENT.exec(traceparent) : null;
  if (!match) return undefined;
  const parent: SpanContext = {
    traceId: match[1]!,
    spanId: match[2]!,
    traceFlags: Number.parseInt(match[3]!, 16),
    isRemote: true,
  };
  return isSpanContextValid(parent) ? trace.setSpanContext(ROOT_CONTEXT, parent) : undefined;
}

/**
 * Chạy `fn` trong span con của span đã ghi sự kiện, để câu SQL, lệnh Redis bên trong nối vào cùng trace.
 * Sự kiện không có traceparent (job nền, sự kiện cũ) thì chạy `fn` như cũ, không mở span: không sinh trace rác.
 */
export async function runInEventTrace<T>(
  event: { traceparent?: string },
  spanName: string,
  attributes: Attributes,
  fn: () => Promise<T>,
): Promise<T> {
  const parent = contextFromTraceparent(event.traceparent);
  if (!parent) return fn();
  const span = trace.getTracer('@tripflix/event-bus').startSpan(spanName, { kind: SpanKind.CONSUMER, attributes }, parent);
  try {
    return await context.with(trace.setSpan(parent, span), fn);
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw err;
  } finally {
    span.end();
  }
}
