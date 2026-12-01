# Module `analytics`

- Chủ: Trang (backup Thành)
- Database: `core`, schema `analytics`, user Postgres `tf_analytics`
- Bảng chính dự kiến: `events` (partition theo ngày, giữ 90 ngày), `snapshot_*`, `mart_*`

## Phần con

- ingest: nghe mọi stream bằng group core-analytics, ghi lô vào events
- marts: job 5 phút làm mới bảng mart_*
- api: /api/analytics/* cho superadmin, moderator
- booking-funnel (TF122): phễu Reels → bấm Đặt → đơn đã trả, bảng `booking_funnel_events` (có cả khách), `GET /api/analytics/booking-funnel`. Lấy lại sự kiện cũ một lần: `pnpm analytics:backfill-funnel [--dry-run]`
- observability: số HTTP từ Prometheus, trace từ Tempo, sức khoẻ dây chuyền sự kiện `GET /api/analytics/observability/pipeline` (TF122)
- report-export (TF123): xuất file báo cáo chạy nền. `POST /api/analytics/exports` chỉ ghi job (bảng `report_exports`) rồi trả 202; worker (APP_ROLE worker/all) giành job bằng `FOR UPDATE SKIP LOCKED`, đọc keyset theo lô trên pool Postgres riêng `core-api:analytics-export` (concurrency + 1 kết nối), ghi CSV gzip lên S3 dưới `<S3_KEY_PREFIX>exports/`, giữ 7 ngày. Cùng báo cáo thì gộp một job; hàng đợi đầy trả 503, một người quá 5 file chưa xong trả 429. Đo tải: `tools/bench/report-export/`

Consumer `core-analytics` (một consumer duy nhất, `ai-usage/consumers/ai-usage.consumer.ts`) nghe stream ai, content, app-events, commerce.

Chỉ nhận dữ liệu qua sự kiện, chỉ đọc bảng của mình. Pool kết nối giới hạn 3 để không chiếm kết nối của module khác.

## Khuôn thư mục

Mỗi phần con (`ingest/`, `marts/`, `api/`) chia:

```
<phần-con>/
├─ api/           # controller, DTO; không mở transaction
├─ application/   # use case, @Transactional('analytics'), ghi outbox
├─ domain/        # quy tắc nghiệp vụ thuần, không import @nestjs/* hay drizzle-orm
├─ infra/         # repository Drizzle, client dịch vụ ngoài
├─ consumers/     # nghe sự kiện (chỉ chạy khi APP_ROLE là worker hoặc all)
└─ jobs/          # job định kỳ (như trên)
```

Bảng khai báo trong `db/schema/`. Sinh migration: `pnpm db:generate analytics`. Không sửa migration đã merge.
