# Đo tải xuất báo cáo trên staging (TF123)

Câu cần trả lời: **100, 1.000 admin cùng bấm "Xuất" thì hệ thống có chết không, nghẽn ở đâu.** Thiết kế ở `apps/core-api/src/modules/analytics/report-export/`.

## Kịch bản

| Kịch bản | k6 làm gì | Kỳ vọng theo thiết kế |
|---|---|---|
| `baseline` | Chỉ probe: 5 lần mỗi giây gọi `PROBE_PATH` (API đọc của commerce) trong 90 giây | p95 probe lúc hệ thống rảnh, để so |
| `same` | 1.000 người cùng xin **một** báo cáo synthetic 200.000 dòng | 1 job, 999 lượt gộp; p95 POST < 300 ms |
| `spam` | 1 người bấm 50 lần, mỗi lần một báo cáo khác | 5 lượt 202, 45 lượt 429 có `Retry-After` |
| `distinct` | 1.000 báo cáo **khác nhau**, mỗi báo cáo 20.000 dòng | Khoảng 500 lượt 202, còn lại 503 có `Retry-After`; worker xả hàng đợi theo tốc độ cố định |

Kịch bản `same`, `spam` và `distinct` đều chạy probe song song. **Chỉ số quan trọng nhất:** p95 probe không tăng quá 20% so với `baseline`, tức là xuất báo cáo không làm chậm luồng đặt phòng.

Chỉ dùng loại `synthetic`: dòng giả sinh bằng `generate_series` trong Postgres, không đọc hay ghi bảng nghiệp vụ nào.

## Không làm bẩn dữ liệu, không để lại quyền

- 50 tài khoản `bench-export-NNN@tripflix.local` có quyền superadmin, chỉ dùng trong giờ đo. Sau buổi đo, chạy `lock-bench-staff.sql`: thu quyền và khoá tài khoản, không xoá (RULES §8).
- `lock-bench-staff.sql` cũng cho file synthetic hết hạn ngay. Job dọn mỗi giờ sẽ xoá các file đó khỏi S3. Dòng job vẫn giữ lại làm số liệu.
- Synthetic chỉ bật qua `compose.bench.yaml` trong giờ đo. Sau buổi đo, trả về cấu hình mặc định.
- Ước tính dung lượng S3: khoảng 500 file × khoảng 200 KB, cộng một file 200.000 dòng. Tổng dưới 150 MB, bị xoá trong vòng 1 giờ sau khi khoá.

## Trước buổi đo

1. Báo team giờ đo và **không deploy develop trong giờ đo**.
2. Laptop, trong repo:
   ```bash
   BENCH_PASSWORD=<mật khẩu mạnh> node tools/bench/report-export/gen-bench-staff-sql.mjs 50 > bench-staff.sql
   ```
   Trên PowerShell, ghi file bằng `| Set-Content -Encoding ascii` để file không có BOM.
3. Server:
   ```bash
   dc exec -T postgres psql -U postgres -d core < bench-staff.sql
   ```
   Không commit file `bench-staff.sql`.
4. Server: bật cấu hình đo:
   ```bash
   cd ~/tripflix-be && docker compose -f deploy/compose.server.yaml -f tools/bench/report-export/compose.bench.yaml \
     --env-file deploy/.env.server --env-file deploy/.env.web --profile api up -d core-api
   ```
5. Server: thêm router bỏ rate limit cho IP VM `tripflix-k6`, như hướng dẫn trong `tools/loadtest/README.md`. Nhớ backup `deploy/traefik/server.yml` trước, và ghi file bằng `cat file.moi > server.yml`.
6. Server: chép `sample.sh` lên rồi chạy nền:
   ```bash
   nohup sh sample.sh > /dev/null 2>&1 & echo $! > sampler.pid
   ```
7. Bật VM `tripflix-k6` và chép thư mục này lên, như TF120 (`tools/bench/feed-load/README.md`).

## Chạy (trên VM k6)

```bash
PASSWORD=<BENCH_PASSWORD> PROBE_PATH=/api/hotels/<slug khách sạn có thật> sh run.sh all
```

- Thứ tự chạy: `baseline`, `same`, `spam`, `distinct`. Sau mỗi lượt nghỉ `DRAIN` giây (mặc định 300) cho worker xả hàng đợi.
- Muốn chạy riêng một kịch bản: `sh run.sh same`.
- Muốn thử cấu hình khác: đặt `ANALYTICS_EXPORT_CONCURRENCY=4` trên server rồi bật lại core-api bằng lệnh ở bước 4.
- Nếu probe lỗi quá 1% hoặc web thật không vào được thì dừng ngay, không chạy tiếp.

## Sau buổi đo

1. Server: dừng sampler: `kill "$(cat sampler.pid)"`.
2. Server: trả cấu hình mặc định: `dc --profile api up -d core-api`.
3. Server: chạy `dc exec -T postgres psql -U postgres -d core < tools/bench/report-export/lock-bench-staff.sql`.
4. Server: trả `server.yml` từ bản backup. Kiểm tra `grep -c loadtest-bypass` = 0.
5. Chép về laptop thư mục mẫu `~/bench/export-<giờ>/` (đường dẫn nằm trong `~/bench/CURRENT`) và thư mục `out/` của VM.
6. Laptop: `node tools/bench/report-export/analyze.mjs <thư mục mẫu>`. Dán bảng in ra vào evidence TF123.
7. Tắt VM k6.

## Đọc kết quả

| Cột | Ý nghĩa |
|---|---|
| `202 (gộp)` | Số yêu cầu được nhận, trong ngoặc là số yêu cầu gộp vào job có sẵn |
| `429`, `503` | Số yêu cầu bị từ chối vì một người quá 5 file (429) hoặc vì hàng đợi đầy (503) |
| `job tạo` | Số job thật sự được tạo. Với `same` phải là 1 |
| `xả hàng đợi (s)` | Từ lúc bắt đầu tới lúc không còn job chờ hay đang chạy |
| `RAM core-api đỉnh` | Phải gần như không đổi giữa file 20.000 dòng và file 200.000 dòng |
| `kết nối export đỉnh` | Không vượt `ANALYTICS_EXPORT_CONCURRENCY + 1`. Đây là bằng chứng của bulkhead |
| `probe so với baseline` | Mức chậm thêm của luồng đặt phòng trong lúc nhiều người đang xuất |
