# TF99 — Truyền trace qua outbox sang notification-service (tracing bước 2)

- Notion: TF99 · Nhánh: `thanh/TF99-traceparent-outbox` · Người làm: Thành (dùng AI: có) · Ngày: 2026-11-30

## Đã làm
- Trước đây trace dừng ở outbox: request gửi bình luận là một trace, phần relay đẩy Redis và notification-service xử lý là trace khác (hoặc không có), nên không biết bình luận realtime chậm ở đâu.
- `libs/contracts`: thêm trường **tuỳ chọn** `traceparent` (W3C Trace Context) vào phong bì sự kiện; sự kiện cũ vẫn hợp lệ. Đã chạy `export-schemas`, cập nhật `contracts/events/event-envelope.v1.schema.json`.
- `libs/event-bus`:
  - `trace-context.ts`: `currentTraceparent`, `contextFromTraceparent`, `runInEventTrace`; chỉ dùng `@opentelemetry/api` (lib đã dùng sẵn).
  - `RedisStreamsConsumer` chạy handler trong span `consume <type>` khi sự kiện có `traceparent`. Mọi consumer (notification-service, consumer trong core-api) tự nối trace, không sửa code service.
- `libs/outbox`:
  - `OutboxWriter` tự ghi `traceparent` của span đang chạy; cột mới `outbox_events.traceparent`.
  - `OutboxRelay` mở span `outbox publish <type>` bắt đầu từ `occurredAt` tới lúc XADD xong, thuộc tính `tripflix.outbox.wait_ms`: thấy thẳng thời gian chờ relay quét.
  - Thêm `@opentelemetry/api` vào dependencies của `libs/outbox` (đã có trong catalog, không thêm thư viện mới vào repo).
- Migration thêm cột `traceparent text` (cho phép null) cho 3 bảng outbox: `access`, `commerce`, `content` (cùng dùng `createOutboxTable`).
- `libs/observability/README.md`: thay mục "Chưa làm (bước 2)" bằng mô tả cách trace đi qua outbox.

## Đối chiếu "Xong khi"
| Tiêu chí | Đạt | Bằng chứng |
|---|---|---|
| Sự kiện ghi trong request mang traceparent của request | Có | `libs/outbox/src/trace.spec.ts` "writer ghi traceparent của span đang chạy" |
| Relay gửi tiếp traceparent, có span thể hiện thời gian chờ | Có | `trace.spec.ts` "relay gửi sự kiện kèm traceparent…" |
| Consumer mở span con, SQL/Redis trong handler cùng trace | Có | `libs/event-bus/src/trace-context.spec.ts` "chạy handler trong span con…" |
| Không có traceparent (job nền, sự kiện cũ) thì chạy như cũ | Có | `trace.spec.ts`, `trace-context.spec.ts` (2 test "như cũ") |
| traceparent sai dạng bị bỏ qua, không làm hỏng consumer | Có | `trace-context.spec.ts` "bỏ qua traceparent …" (5 trường hợp) |

## Kết quả kiểm tra
- `pnpm turbo run lint typecheck test --affected`: **49/49 tác vụ thành công**.
  - core-api 3394 pass, 4 skip (219 file); notification-service 161 pass; outbox 13 pass; event-bus 10 pass; contracts 27 pass; video-worker 53 pass.
  - Lint: 0 lỗi (cảnh báo có sẵn ở core-api, notification-service, không ở file của nhánh này).
- `pnpm --filter @tripflix/event-bus test:int`: **chưa chạy được ở máy local** (Docker tắt, "Could not find a working container runtime strategy"); CI chạy.

## Cách kiểm lại
1. `pnpm install && pnpm --filter @tripflix/core-api db:migrate`.
2. Chạy Jaeger như `libs/observability/README.md`, bật core-api và notification-service với `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` và `NODE_OPTIONS="--import @tripflix/observability/register"`.
3. Gửi một bình luận ở bài công khai, mở Jaeger, tìm trace của `POST .../comments`: có span con `outbox publish content.comment.created` và `consume content.comment.created` của notification-service.

## Ảnh / video
- Không đổi giao diện.

## Ảnh hưởng tới phần của người khác
- Có:
  - `libs/contracts`, `libs/event-bus`, `libs/outbox`, migration `access`: Dũng.
  - Migration `commerce`: Thắng.
  - Chỉ **thêm** trường và cột tuỳ chọn, không đổi hành vi khi tắt tracing. Anh Thành báo Dũng và Thắng trước khi merge, cần Dũng duyệt `libs/`, Thắng duyệt migration commerce.
- Cần deploy core-api và notification-service cùng bản mới thấy trace nối; bản cũ đọc sự kiện mới vẫn bình thường (bỏ qua trường lạ).
