# TF122 — Phễu Reels → bấm Đặt → đơn, và đo sức khoẻ dây chuyền sự kiện (BE)

- Jira: [SCRUM-194](https://tripflix.atlassian.net/browse/SCRUM-194) · Nhánh: `trang/TF122-phieu-dat-va-do-day-chuyen` · Người làm: Trang (dùng AI: có) · Ngày: 2026-11-30
- FE đi kèm: nhánh cùng tên ở `tripflix-fe`, evidence `docs/evidence/TF122-phieu-dat-va-do-day-chuyen.md`

## Đã làm

- **Phễu đặt chỗ.** Trước đây consumer `core-analytics` đọc được `content.post.booking_clicked` nhưng bỏ qua, nên không đo được phễu từ reel tới đặt phòng.
  - Bảng mới `analytics.booking_funnel_events` (migration `20261130043431_booking_funnel_events`). Mỗi dòng là một bước:
    - `view`: xem đủ điều kiện;
    - `click`: bấm Đặt;
    - `order`: đơn đã trả có `sourcePostId`;
    - `cancel`: đơn bị huỷ, dùng để trừ đơn ở bước `order`.
  - Bảng có cả khách chưa đăng nhập, theo `anonId`. Khoá là `eventId` nên sự kiện giao lại không bị đếm hai lần.
  - Consumer nghe thêm `stream:core.commerce`, vẫn là một consumer duy nhất của group. Mỗi phần ghi (chi phí AI, hành vi, phễu) bắt lỗi hợp đồng riêng, nên phần này lỗi không làm mất dòng của phần khác.
  - `GET /api/analytics/booking-funnel` (superadmin) trả về:
    - số lượt và số người ở từng bước;
    - tỉ lệ chuyển theo số người;
    - doanh thu;
    - số theo ngày (giờ Việt Nam);
    - top 10 bài, tiêu đề lấy qua `ContentFacade`.
  - Dữ liệu giữ 90 ngày, dọn trong job dọn dẹp đang có.
- **Đo dây chuyền.** Trước đây chỉ đo được API nhanh hay chậm.
  - `libs/event-bus`: `RedisStreamsConsumer` đếm theo group và stream qua OpenTelemetry. Khi OTel tắt thì không làm gì.
    - `tripflix.events.processed` với nhãn `ok`, `retry`, `dead_letter`;
    - `tripflix.events.handle.duration`.
  - Thêm `readPipelineSnapshot`, đọc `XINFO GROUPS`, `XINFO CONSUMERS` và dead-letter.
  - core-api phát gauge lag, pending, số consumer còn chạy và độ dài dead-letter.
  - `GET /api/analytics/observability/pipeline` đọc thẳng Redis, nên vẫn đúng khi Prometheus tắt. Mỗi group có trạng thái `ok`, `lagging`, `stalled` hoặc `idle`; `stalled` nghĩa là còn việc mà không consumer nào chạy.
  - Đây là ca cần nêu khi trình bày: consumer analytics chết thì mọi API vẫn trả 200, còn báo cáo âm thầm thiếu số.
- **Đường phát sự kiện file xuất.** Chỉ viết đề xuất `docs/decisions/2026-11-30-su-kien-file-xuat-analytics.md`:
  - stream riêng `stream:core.analytics`;
  - hợp đồng `analytics.export.completed` và `analytics.export.failed`.

  Chờ Dũng chốt. Chưa thêm `STREAMS.analytics`, chưa sửa notification-service.
- Tài liệu: `docs/observability.md` có thêm mục dây chuyền và PromQL gợi ý để đặt cảnh báo. README module analytics được cập nhật.

## Đối chiếu "Xong khi"

| Tiêu chí (Jira) | Đạt | Bằng chứng |
|---|---|---|
| Bấm Đặt trên app thì vài giây sau phễu tăng; gửi trùng không đếm hai lần (có test) | Đạt ở mức test; chưa thử trên staging | `booking-funnel.spec.ts` (đổi sự kiện thành bước), `booking-funnel.int.spec.ts` (SQL thật: trùng `eventId` trả `false`, đếm người và lượt, trừ đơn huỷ, ngày giờ Việt Nam, top bài, dọn dữ liệu), `ai-usage.spec.ts` (consumer gọi phần ghi phễu, lỗi database thì ném để giao lại) |
| Tắt consumer analytics thì trang Hệ thống báo `core-analytics` không có consumer chạy và lag tăng, dù API vẫn bình thường | Đạt ở mức test | `pipeline-health.spec.ts` (consumer im lặng quá 60 giây mà còn việc thì `stalled`; video-worker giữ việc lâu vẫn tính là còn chạy), `health.int.spec.ts` (Redis thật: consumer ngừng đọc thì lag = 2), `observability.controller.spec.ts` (`/pipeline` trả `stalled`, chỉ superadmin, range sai thì 400) |
| Có đề xuất đường phát sự kiện file xuất gửi Dũng | Đạt | `docs/decisions/2026-11-30-su-kien-file-xuat-analytics.md` |
| Evidence ở BE và FE | Đạt | File này và evidence FE |
| Lấy lại lượt bấm Đặt cũ (yêu cầu thêm) | Đạt ở mức test; chưa chạy với dữ liệu thật | `booking-funnel-backfill.spec.ts`: đi hết stream theo trang, chỉ ghi sự kiện thuộc phễu, chạy thử không ghi, bản ghi hỏng không làm dừng, lỗi database thì dừng |

## Kết quả kiểm tra

- `pnpm turbo run lint typecheck test --affected`: 49/49 task pass.
  - core-api, lần chạy cuối (`pnpm test`): 214 file test pass, 2 bỏ qua (có sẵn); 3352 test pass, 4 bỏ qua.
  - Một lần chạy chung bằng turbo: `content/db/seed/reels/generate-reels.spec.ts` quá thời gian chờ 5 giây khi máy đang tải nặng. Chạy riêng thì 7/7 pass, chạy lại cả bộ cũng pass. Test này không thuộc TF122.
  - notification-service: 159 test pass. video-worker: 53 test pass.
- `pnpm lint`, gồm kiểm tra ranh giới module: không vi phạm.
- `pnpm contracts:build`: đã commit `contracts/openapi/core-api.json`.
- **Chưa chạy được trên máy:** `pnpm test:int`, gồm `booking-funnel.int.spec.ts` và `libs/event-bus/src/health.int.spec.ts`. Docker Desktop trên máy trả lỗi 500 ở engine, khởi động lại vẫn lỗi. CI chạy `pnpm test:int` ở mỗi PR; xem kết quả ở đó.

## Cách kiểm lại

1. `pnpm db:migrate` để tạo bảng `analytics.booking_funnel_events`.
2. Trên app, xem một reel quá 15 giây rồi bấm "Đặt" trên lộ trình. Gọi `GET /api/analytics/booking-funnel` bằng token superadmin: bước `views` và `clicks` tăng.
3. Đặt và thanh toán một đơn đi từ reel đó: bước `orders` và `revenue` tăng.
4. Dừng tiến trình worker của core-api (`APP_ROLE=worker` hoặc `all`), rồi tạo vài tương tác. `GET /api/analytics/observability/pipeline` cho `core-analytics` ở trạng thái `stalled` sau khoảng 60 giây, lag tăng dần. Các API khác vẫn trả 200.

## Lưu ý khi triển khai

- Group `core-analytics` sẽ tự tạo trên `stream:core.commerce` lúc khởi động (`MKSTREAM`, đọc từ đầu), nên nạp lại cả đơn cũ còn trong stream. Ghi theo `eventId` nên không trùng. Không cần bước tay trước khi merge.
- Lượt xem và bấm Đặt trước bản này đã bị XACK rồi bỏ qua; consumer không đọc lại được. Lấy lại bằng lệnh chạy một lần, sau khi migrate:
  - `pnpm --filter @tripflix/core-api analytics:backfill-funnel -- --dry-run`: chỉ đếm, in JSON `read`, `matched`, `inserted`, `invalid`.
  - Bỏ `--dry-run` để ghi. Trên server chạy trong container core-api: `node dist/cli/backfill-booking-funnel.js`.
  - Lệnh đọc `stream:app-events` từ đầu, từng trang 500 bản ghi, ghi bằng đúng hàm của consumer theo `eventId`. Chạy lại bao nhiêu lần cũng không trùng.
  - Chỉ lấy được những gì stream còn giữ (MAXLEN khoảng 100.000 bản ghi).
  - Đơn đã trả không cần đọc lại: group trên `stream:core.commerce` mới tạo nên tự đọc từ đầu.
- Gauge đọc Redis 15 giây một lần ở mỗi replica core-api, có cache 10 giây.

## Ảnh / video

- Ảnh giao diện nằm ở PR FE.

## Ảnh hưởng tới phần của người khác

- Có: `libs/event-bus` (chủ Dũng).
  - Thêm `metrics.ts`, `health.ts`, và đếm số trong `consumer.ts`. Chỉ thêm, không đổi chữ ký.
  - Thêm phụ thuộc `@opentelemetry/api` (đã có trong catalog, `libs/observability` đang dùng).
  - Mọi consumer (notification, video-worker, discovery, …) tự có metric.
  - Trang đã báo Dũng và được đồng ý.
- Notification-service: không sửa. Đề xuất file xuất chờ Dũng chốt.
