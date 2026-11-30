# TF123 — Xuất báo cáo chạy nền, chịu được 1.000 người cùng xuất (BE)

- Jira: [SCRUM-195](https://tripflix.atlassian.net/browse/SCRUM-195) · Nhánh: `trang/TF123-xuat-bao-cao-chay-nen` · Người làm: Trang (dùng AI: có) · Ngày: 2026-11-30
- Phụ thuộc PR #359 (TF122 sửa đo dây chuyền, đã merge vào develop): nhánh tách từ nhánh đó vì cả hai đều thêm migration analytics, sau đó đã merge develop mới nhất.
- FE đi kèm: nhánh cùng tên ở `tripflix-fe`, evidence `docs/evidence/TF123-xuat-bao-cao-chay-nen.md`.

## Câu hỏi cần trả lời

100 hoặc 1.000 admin cùng bấm "Xuất" thì hệ thống có chết không, nghẽn ở đâu, xử lý thế nào và vì sao.

## Đã làm

Nếu API tự tạo file trong request, hệ thống sẽ chết theo thứ tự sau:

1. Pool analytics chỉ có 3 kết nối, nên cạn trước tiên.
2. Postgres dùng chung với luồng đặt phòng bị quét nặng.
3. RAM của core-api hết vì giữ cả file trong bộ nhớ.
4. Proxy cắt request sau 30 đến 60 giây, người dùng bấm lại, tải càng tăng.

Mỗi điểm nghẽn có một lớp chặn riêng:

| Nghẽn | Cách chặn | Code |
|---|---|---|
| HTTP bị giữ lâu | `POST /api/analytics/exports` chỉ ghi job rồi trả 202 | `report-export/application/request-export.use-case.ts` |
| Nhiều người xin cùng báo cáo | Gộp theo `dedupe_key` bằng unique index một phần (`WHERE dedupe_active`) cùng `INSERT … ON CONFLICT DO NOTHING`. Kỳ đã đóng dùng chung file tới khi hết hạn; kỳ có hôm nay chỉ dùng chung 5 phút | `domain/report-export.ts`, `infra/drizzle-report-export.store.ts` |
| Hàng đợi quá dài | Số job chờ ≥ 500 thì trả 503 kèm `Retry-After` (load shedding). Yêu cầu gộp vẫn được nhận vì không tốn thêm việc | `request-export.use-case.ts` |
| Một người spam | Idempotency-Key, và mỗi người tối đa 5 file chưa xong, quá thì 429 kèm `Retry-After` | như trên, `@Idempotent()` |
| Kết nối DB | Pool riêng `core-api:analytics-export` (concurrency + 1 kết nối), chỉ tạo ở worker (bulkhead) | `report-export.module.ts` |
| Truy vấn nặng, transaction dài | Đọc keyset theo lô 5.000 dòng, không dùng OFFSET. Mốc `snapshot_at` lưu trong job giúp chạy lại vẫn ra cùng dữ liệu mà không phải giữ transaction mở | `infra/export-sources.ts` |
| RAM worker | Đọc theo lô → CSV → gzip → S3 multipart 8 MB, có backpressure | `application/run-export.use-case.ts`, `libs/storage` `uploadStream` |
| Worker chết giữa chừng | `FOR UPDATE SKIP LOCKED`, lease 2 phút có mã `lease_id` (fencing), heartbeat. Lỗi thì thử lại sau 30 s × 2^n, tối đa 5 lần. Multipart dở thì Abort | `jobs/report-export.worker.ts` |
| Băng thông tải file | Link S3 ký sẵn 15 phút; file không đi qua API | `application/export-queries.use-cases.ts` |

Các phần khác:

- `libs/storage`: thêm `uploadStream`, `getDownloadUrl`, `deleteObject`. Chỉ thêm, không đổi hàm cũ.
- Bảng mới: `analytics.report_exports`, `analytics.report_export_requests`, `analytics.idempotency_keys`. Migration `20261130155636_report_exports`.
- File lưu ở `<S3_KEY_PREFIX>exports/<id>/`, nén gzip (trình duyệt tự giải nén, người dùng nhận file `.csv` có BOM UTF-8). Giữ 7 ngày; job dọn chạy mỗi giờ.
- Bucket policy chỉ cho CloudFront đọc `videos/` và `images/`, nên file xuất không lộ qua CDN.
- Bảo mật: chỉ superadmin. Chặn công thức Excel ở chuỗi CSV. Không xuất `actor_key`, `user_id` của phễu, không xuất `detail` (có câu chat) của hành vi.
- Metric `tripflix.exports.*` (`docs/observability.md`).
- Bộ đo tải: `tools/bench/report-export/`.
- Thông báo khi file xong: admin tự hỏi lại trạng thái mỗi 2 giây. Đề xuất `stream:core.analytics` vẫn chờ Dũng chốt.

## Đối chiếu "Xong khi"

| Tiêu chí (Jira) | Đạt | Bằng chứng |
|---|---|---|
| 1.000 yêu cầu cùng lúc không làm lỗi API khác; p95 API xuất < 300 ms | **Đạt một phần.** Không lỗi nào (0 lỗi 5xx ngoài 503 có chủ đích, web thật luôn 200). **Chưa đạt p95**: POST 10,8 s, probe đặt phòng chậm theo | Mục "Số đo staging" bên dưới. Chưa tách được phần chậm do VM k6 (2 vCPU, 1.000 VU) với phần do server |
| 1.000 người cùng xuất một báo cáo chỉ tạo một job | Đạt (unit), int chờ CI | `report-export.use-cases.spec.ts` (1.000 lời gọi song song ra 1 job, 1.000 người xin); `report-export.int.spec.ts` (200 lời gọi song song trên Postgres thật ra 1 job) |
| Worker chết thì worker khác nhận lại; bấm đúp không tạo job thứ hai | Đạt (unit), int chờ CI | `report-export.use-cases.spec.ts` (mất lease thì không ghi đè), int (lease hết hạn thì nhận lại với mã mới, worker cũ không ghi được; SKIP LOCKED không giành trùng) |
| RAM worker không tăng theo kích thước file | Đạt: file 200.000 dòng (`same`) đỉnh 712 MiB, thấp hơn lượt 841 file 20.000 dòng (`distinct`) đỉnh 876 MiB | `upload-stream.spec.ts` (các phần đúng 5 MB, tối đa 2 phần đang gửi); số đo: cột `RAM core-api đỉnh` của `analyze.mjs` |
| Có số đo k6 trên staging và phân tích nghẽn | Đạt (số đo thật, kèm phần chưa kết luận được) | Mục "Số đo staging" |
| Có test, evidence ở BE và FE | Đạt | File này và evidence FE |

## Kết quả kiểm tra

- `pnpm turbo run lint typecheck test --affected`: 49/49 task pass.
  - core-api: 3418 test pass, 4 bỏ qua (có sẵn). Có 21 test mới của report-export và 11 test domain.
  - storage: 30 test pass, gồm 14 test mới.
  - Lint: không có cảnh báo ở các file mới.
- `pnpm contracts:build`: đã commit, chỉ thêm 3 đường dẫn `/api/analytics/exports*`.
- **Chưa chạy được trên máy:** `pnpm test:int` (`report-export.int.spec.ts`, 6 test). Docker Desktop trên máy không có engine. CI chạy `pnpm test:int` ở mỗi PR.

## Cách kiểm lại

1. `pnpm db:migrate`.
2. Đăng nhập superadmin, gọi `POST /api/analytics/exports` với body `{ "kind": "booking_funnel" }` và header `Idempotency-Key`. Kết quả: 202. Gọi lại cùng body thì nhận `deduplicated: true`.
3. Chạy core-api với `APP_ROLE=all`. `GET /api/analytics/exports` cho thấy job chuyển sang `running` rồi `succeeded`. `GET /api/analytics/exports/:id/download` trả link tải.
4. Đo tải theo `tools/bench/report-export/README.md`.

## Số đo staging

Đo lúc 03:28–03:53 (giờ Việt Nam) ngày 2026-12-01 trên staging (core-api `sha-015d713`, 4 vCPU, 16 GB RAM, Postgres dùng chung). k6 v2.4.0 chạy từ VM `tripflix-k6` (e2-standard-2: 2 vCPU). 50 tài khoản bench superadmin tạm, cấu hình đo `compose.bench.yaml` (`MAX_ACTIVE_PER_USER=20`, `MAX_QUEUED=500`, `CONCURRENCY=2`). Probe: `GET /api/hotels/P-osm-nha-trang-013`, 5 lần mỗi giây, chạy song song trong mọi kịch bản.

| Kịch bản | Xin xuất | 202 (gộp) | 429 | 503 | Job tạo | p95 POST | p95 probe | Xả hàng đợi | RAM core-api đỉnh | Kết nối export đỉnh |
|---|---|---|---|---|---|---|---|---|---|---|
| baseline | 0 | — | — | — | — | — | 5 ms | — | 694 MiB | 1 |
| same: 1.000 người, 1 báo cáo 200.000 dòng | 1.000 | 1.000 (999) | 0 | 0 | **1** | 10.820 ms | 1.671 ms | — | 712 MiB | 2 |
| spam: 1 người bấm 50 lần | 50 | 20 | **30** | 0 | 20 | 42 ms | 22 ms | 27 s | 821 MiB | 2 |
| distinct: 1.000 báo cáo khác nhau, mỗi báo cáo 20.000 dòng | 1.000 | 841 | 0 | **159** | 841 | 12.142 ms | 952 ms | 186 s | 876 MiB | 2 |

Tổng: 863 job tạo, **863 thành công, 0 lỗi, 0 còn lại** sau lượt cuối. Web thật và API luôn trả 200 trong suốt buổi đo.

### Đọc kết quả

Đạt đúng thiết kế:
- **Gộp:** 1.000 người xin cùng báo cáo chỉ tạo 1 job, 999 lượt dùng chung.
- **Giới hạn mỗi người:** bấm 50 lần ra 20 lượt 202 và 30 lượt 429. Ngưỡng là 20 chứ không phải 5 vì buổi đo đặt `MAX_ACTIVE_PER_USER=20` (50 tài khoản × 20 = 1.000 yêu cầu cho kịch bản `distinct`). Mặc định production là 5.
- **Load shedding:** hàng đợi đầy thì trả 503 (159 lượt) thay vì nhận hết.
- **Bulkhead:** kết nối của pool export không bao giờ vượt 2 (giới hạn là concurrency + 1 = 3). Postgres chỉ đạt CPU đỉnh 32% ở kịch bản `same` và 49% ở `distinct`.
- **RAM không theo kích thước file:** file 200.000 dòng (đỉnh 712 MiB) không tốn RAM hơn 841 file 20.000 dòng (đỉnh 876 MiB).
- **Xả hàng đợi:** 841 job 20.000 dòng xong trong 186 s, khoảng 4,5 job mỗi giây với 2 worker.

**Chưa đạt: p95 POST < 300 ms và probe đặt phòng không chậm quá 20%.**
- Ở `same` và `distinct`, p95 POST là 10,8 s và 12,1 s; probe đặt phòng chậm từ 5 ms lên 1.671 ms và 952 ms.
- CPU của core-api ở `same` chỉ khoảng 3%, Postgres khoảng 10%, vậy mà POST vẫn 8 s. Ở `distinct` core-api có lúc 100–160% CPU (một tiến trình Node).
- Probe không đi qua code xuất mà vẫn chậm, nên nguyên nhân có thể là **VM k6** (2 vCPU giữ 1.000 kết nối TLS cùng lúc; k6 báo 27 vòng bị bỏ ở `same`), hoặc hạ tầng dùng chung (Traefik, mạng). Buổi đo **không tách được** hai khả năng này vì Traefik không bật access log nên không có thời gian xử lý phía server.
- Vì vậy **không kết luận** p95 10 s là độ trễ thật của server. Phần chắc chắn là chức năng: không lỗi, đúng một job, đúng từ chối.

### Việc nên làm tiếp để kết luận
1. Chạy lại `same` từ VM lớn hơn (hoặc 2 VM), để loại độ trễ do máy đo.
2. Bật access log của Traefik, hoặc dùng histogram thời gian xử lý phía server, để có số đo không phụ thuộc k6.
3. Nếu server vẫn chậm: đường nhận yêu cầu dùng pool analytics 3 kết nối và đi qua nhiều truy vấn (dọn job hết hạn, đếm hàng đợi, đếm người dùng, chèn). Có thể rút còn một câu lệnh hoặc thêm cache đếm.

### Dọn sau buổi đo
50 tài khoản bench đã thu về quyền `member` và khoá (không xoá), file synthetic cho hết hạn ngay, core-api về cấu hình mặc định, `server.yml` trả từ bản sạch (`loadtest-bypass` = 0), sampler dừng, file mật khẩu trên VM xoá, VM k6 tắt. Dữ liệu thô: k6 `out/*.json` và mẫu `jobs.csv`, `docker.csv`, `pg.csv`; không commit.

## Ảnh hưởng tới phần của người khác

- `libs/storage` (chủ Dũng): thêm 3 hàm vào `ObjectStorage` và hai bản cài đặt. Không đổi hàm cũ. **Cần báo Dũng trước khi merge.**
- `apps/core-api/package.json`: khai báo `@opentelemetry/api` (đã có trong catalog, `libs/event-bus` đang dùng), không phải thư viện mới.
- `deploy/` (Phong): không sửa. Biến mới có giá trị mặc định. Buổi đo dùng overlay `tools/bench/report-export/compose.bench.yaml`.
- Commerce (Thắng): probe chỉ gọi API đọc, không sửa code.
