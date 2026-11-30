# TF122 (sửa tiếp) — Ngưỡng consumer chết, lag null, doanh thu trùng đơn, dọn consumer cũ

- Jira: [SCRUM-194](https://tripflix.atlassian.net/browse/SCRUM-194) · Nhánh: `trang/TF122-sua-do-day-chuyen` · Người làm: Trang (dùng AI: có) · Ngày: 2026-11-30
- Sửa tiếp sau PR #355 (`docs/evidence/TF122-phieu-dat-va-do-day-chuyen.md`), từ lần rà lại code.

## Đã làm

1. **Consumer chết khi đang giữ việc bị báo xanh 15 phút.**
   - Lỗi: `isConsumerActive` coi consumer có `pending > 0` là còn chạy tới 15 phút. Ngưỡng này đặt cho video-worker, nên `core-analytics` chết giữa lúc xử lý (ví dụ deploy) vẫn hiện `ok`.
   - Sửa: ngưỡng theo group. Mặc định 2 phút: các group dùng `claimIdleMs` 60 giây, handler chạy lâu hơn thì replica khác đã lấy lại việc. Riêng `video-worker` giữ 15 phút (`CONSUMER_BUSY_MAX_MS_BY_GROUP`).
   - `isConsumerActive(consumer, group?)`: tham số group không bắt buộc, cách gọi cũ một tham số vẫn chạy.
2. **Lag null mà pending 0 thì consumer chết bị xếp `idle` thay vì `stalled`.**
   - Lỗi: `backlog = (lag ?? 0) + pending`. Redis trả `lag` null khi trong đoạn group chưa đọc có bản ghi bị `XDEL`.
   - Sửa: `readPipelineSnapshot` đọc thêm `XINFO STREAM`, đặt `hasUndelivered` bằng cách so `last-delivered-id` của group với `last-generated-id` của stream. Lag null mà còn việc thì tính là còn tồn.
3. **Doanh thu phễu có thể nhân đôi.**
   - Lỗi: số đơn dùng `count(distinct order_id)`, doanh thu dùng `sum(amount)`. Commerce phát `commerce.order.paid` hai lần cho một đơn (eventId khác) thì doanh thu bị cộng hai lần.
   - Sửa: unique index một phần `uq_booking_funnel_events_order_paid` trên `order_id` với `stage = 'order'`. Migration `20261130093804_booking_funnel_order_unique` dọn dòng trùng (giữ dòng sớm nhất) trước khi tạo index, để deploy không lỗi nếu đã có trùng.
   - `insert` dùng `onConflictDoNothing()` không chỉ định cột, bỏ qua cả trùng eventId lẫn trùng đơn. Chỉ định `id` như trước thì trùng đơn sẽ ném lỗi và sự kiện bị giao lại tới dead-letter.
4. **Tên consumer cũ dồn lên sau mỗi lần deploy.**
   - Tên consumer là hostname, container mới có hostname mới.
   - Sửa: `RedisStreamsConsumer.start()` gọi `pruneIdleConsumers()`. Hàm này xoá (`XGROUP DELCONSUMER`) consumer khác đã im quá 24 giờ và không giữ việc nào.
   - Không đụng consumer còn giữ việc, vì xoá sẽ làm mất danh sách việc chưa XACK.
   - Lỗi khi dọn chỉ báo qua `onError`, consumer vẫn bật. Tắt bằng `pruneIdleConsumersAfterMs: 0`.

## Đối chiếu

| Điểm | Đạt | Bằng chứng |
|---|---|---|
| core-analytics chết khi giữ việc: `stalled` sau 2 phút; video-worker vẫn `ok` tới 15 phút | Đạt (unit) | `pipeline-health.spec.ts`, `libs/event-bus/src/health.spec.ts` |
| Lag null, pending 0, còn sự kiện chưa giao, consumer chết: `stalled` | Đạt (unit); int chờ CI | `pipeline-health.spec.ts`; `health.int.spec.ts` (XDEL trên Redis thật cho `lag: null, hasUndelivered: true`) |
| Cùng đơn phát order.paid hai lần: không ghi thêm, doanh thu không đổi | Chờ CI (int) | `booking-funnel.int.spec.ts` |
| Dọn consumer cũ không giữ việc, giữ consumer còn việc | Chờ CI (int) | `health.int.spec.ts` |

## Kết quả kiểm tra

- `pnpm turbo run lint typecheck test --affected`: 49/49 task pass.
  - core-api: 219 file test pass, 2 bỏ qua (có sẵn); 3396 test pass, 4 bỏ qua.
  - event-bus: 6 test mới pass. notification-service: 161 pass. video-worker: 53 pass.
  - Lint: không có cảnh báo mới ở các file đã sửa.
- **Chưa chạy được trên máy:** `pnpm test:int`. Docker Desktop vẫn trả lỗi 500 ở engine, giống lần làm TF122. CI chạy `pnpm test:int` ở mỗi PR.

## Cách kiểm lại

1. `pnpm db:migrate` để tạo `uq_booking_funnel_events_order_paid`.
2. Dừng worker core-api lúc đang có sự kiện đổ về. `GET /api/analytics/observability/pipeline` cho `core-analytics` ở `stalled` trong khoảng 2 phút (trước đây có thể tới 15 phút).
3. Sau vài lần deploy, `XINFO CONSUMERS stream:core.content core-analytics` không còn tên container quá 24 giờ.

## Ảnh / video

- Không đổi giao diện.

## Ảnh hưởng tới phần của người khác

- Có: `libs/event-bus` (chủ Dũng).
  - `health.ts`: ngưỡng theo group, `hasUndelivered`, `compareStreamIds`. `CONSUMER_BUSY_MAX_MS` đổi từ 15 phút xuống 2 phút, video-worker giữ 15 phút qua bảng theo group. Ngoài code TF122, không nơi nào dùng hằng này.
  - `consumer.ts`: thêm `pruneIdleConsumers()` gọi trong `start()`. Mọi service dùng `RedisStreamsConsumer` (notification, video-worker, core-api) đều có thêm bước này.
  - Dũng đã đọc và đồng ý cả 3 thay đổi (2026-11-30), chọn bật bước dọn consumer cũ mặc định. Theo yêu cầu của Dũng:
    - mọi chỗ gọi dùng `isConsumerActive(c, group.name)`, không truyền thẳng vào `filter`;
    - id được so theo số (ms rồi seq), có test `"9-0"` cũ hơn `"10-0"`;
    - có ghi chú trong code: handler nào chạy quá 2 phút phải khai báo vào `CONSUMER_BUSY_MAX_MS_BY_GROUP`.
- Video-worker bản Go (Phong) không đổi, không được dọn tên.
