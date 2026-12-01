# TF28 — Dừng khẩn cấp ở pha đọc của recommend_build

- Notion: TF28 · Nhánh: `duy/TF28-dung-ngay-khi-doc` · Người làm: Duy (dùng AI: có) · Ngày: 2026-12-01

## Đã làm

Sau PR #354 (`TF28-tinh-trong-thread`), trên staging job `recommend_build` đôi lúc vẫn dừng chậm khoảng 5–6 giây sau khi bấm "Dừng khẩn cấp". Nguyên nhân là phần đọc và chuẩn bị trước khi mở `worker_thread` chưa kiểm `AbortSignal`:

1. `BuildFeaturesJob.run` gọi `this.products.runCycle()` mà không truyền `signal` (chỉ kiểm sau khi dựng xong toàn bộ hồ sơ khách sạn và chuyến bay).
2. `BuildFeaturesUseCases.readAll` không kiểm `signal` giữa các trang đọc `catalog.listPosts` (41k bài) và `catalog.listHotelProvinces`.
3. `BuildFeaturesUseCases.resolveCaptionBins` không kiểm `signal` giữa các lô đọc/nhúng vector caption (`VECTOR_READ_CHUNK = 1000`), và nếu `signal` bị huỷ trong lúc gọi AI/DB thì bị nuốt thành cảnh báo "bỏ nguồn caption" thay vì dừng cả lượt.

Các thay đổi trong `apps/core-api/src/modules/discovery/recommend/`:

- `jobs/build-features.job.ts`: truyền `signal` vào `this.products.runCycle(undefined, signal)`.
- `application/build-product-features.use-cases.ts`:
  - `runCycle(now, signal?)` truyền `signal` xuống `build` và `runBuilder`.
  - `readAll` kiểm `signal?.throwIfAborted()` trước mỗi trang `listHotelProfiles` / `listFlightProfiles`.
  - `runBuilder` kiểm `signal?.throwIfAborted()` trước khi dựng và trước khi gọi `replaceProductFeatures`; trong `catch`, nếu `signal?.aborted` thì ném tiếp thay vì ghi `lastError` cho builder.
- `application/build-features.use-cases.ts`:
  - `readAll` kiểm `signal?.throwIfAborted()` trước mỗi trang `listPosts` / `listHotelProvinces`.
  - `resolveCaptionBins` nhận `signal`, kiểm `signal?.throwIfAborted()` trước mỗi lô `VECTOR_READ_CHUNK`; trong `catch`, nếu `signal?.aborted` thì ném tiếp để cả lượt dừng.
- Test mới:
  - `application/build-features.use-cases.spec.ts`: dừng giữa các trang đọc bài (không đọc trang sau, không tính, không ghi); dừng lúc đang lấy vector caption (ném lý do dừng, không nuốt lỗi, không ghi điểm).
  - `application/build-product-features.use-cases.spec.ts`: dừng giữa các trang khách sạn (không đọc trang sau, không gọi chuyến bay, không ghi, không ghi `lastError`); dừng sau khi tính xong và trước khi ghi (không ghi hồ sơ).

## Đối chiếu "Xong khi"

| Tiêu chí | Đạt | Bằng chứng |
|---|---|---|
| Bấm dừng trong pha đọc thì dừng ở trang/lô kế tiếp thay vì chờ đọc hết | Đạt | Bench Postgres 0,2 CPU mốc 10 s: giảm từ `8,8 s` xuống `2,0 s` (`cancelled`); 4 unit test mới pass |
| Dừng lúc đang lấy vector caption không bị coi là lỗi AI rồi chạy tiếp | Đạt | Unit test `dừng khẩn cấp lúc đang lấy vector caption` trong `build-features.use-cases.spec.ts` |
| Dừng khi đang đọc sản phẩm không ghi `lastError` giả cho builder | Đạt | Unit test trong `build-product-features.use-cases.spec.ts` |
| Thời gian chạy bình thường không chậm đi | Đạt | Bench 4 vCPU không giới hạn: `7,5–7,9 s` (trước sửa: `8,0–10,1 s`) |

## Kết quả kiểm tra

### 1. Bench mô phỏng đọc chậm (`tripflix-postgres-1` giới hạn `0,2` CPU)

Chạy `JOB=recommend_build node stop-timing.mjs` trên cùng DB bench (`cpuset 0–3`, 41.314 bài, 1.084–1.085 người dùng, 2.214 khách sạn, 162 chuyến bay), so sánh image trước sửa (`tripflix-core-api:bench-before`) và sau sửa (`tripflix-core-api:bench-readstop`):

- **Lượt chạy thường (không bấm dừng):**
  - Trước sửa: `73.576 ms` (cache nguội), `38.649 ms` (cache ấm).
  - Sau sửa: `105.700 ms` (lượt đầu sau khi dựng lại container), `46.944 ms` (cache ấm).

- **Thời gian từ lúc bấm dừng tới lúc lượt kết thúc (`stopToEndMs`):**

| Mốc bấm dừng | Trước sửa (`bench-before`) | Sau sửa (`bench-readstop`) |
|---|---|---|
| 1 s | `1.805 ms` (`cancelled`, tổng `2.821 ms`) | `1.183 ms` (`cancelled`, tổng `2.191 ms`) |
| 3 s | `1.794 ms` (`cancelled`, tổng `4.809 ms`) | `1.086 ms` (`cancelled`, tổng `4.096 ms`) |
| 6 s | `3.075 ms` (`cancelled`, tổng `9.081 ms`) | `2.070 ms` (`cancelled`, tổng `8.085 ms`) |
| 10 s | `8.787 ms` (`cancelled`, tổng `18.792 ms` — trễ sang lúc ghi `hot@v2`) | **`1.999 ms`** (`cancelled`, tổng `12.007 ms` — dừng ngay ở pha đọc) |
| 15 s | `1.692 ms` (`cancelled`, tổng `16.774 ms` — cuối ghi `hot@v2`) | `5.476 ms` (`cancelled`, tổng `20.490 ms` — đang trong transaction ghi `hot@v2` dài `9.143 ms`) |

*Ghi chú mốc 15 s:* Trên `0,2` CPU Postgres, ở giây 15 của bản sau (lượt ấm `46,9 s`), pha đọc và thread tính đã xong, job đang nằm trong một transaction Postgres đơn lẻ `replacePostScores('hot@v2')` (log ghi `Builder hot@v2: 9143 ms`), nên dừng sau khi transaction đó xong rồi mới ngắt trước `post_profile@v1`.

### 2. Bench không giới hạn CPU Postgres (`4` vCPU `0–3`) trên bản sau sửa

- 2 lượt chạy thường: `7.852 ms`, `7.474 ms` (trước sửa: `10.107 ms`, `7.959 ms`).
- Bấm dừng ở `1 / 3 / 5 s`: `1.009 / 1.003 / 1.071 ms`, tất cả đều `cancelled`.

### 3. Lint, typecheck, unit test

- `pnpm turbo run lint typecheck --filter=@tripflix/core-api`: `12 successful, 12 total`; `0` lỗi lint (135 cảnh báo có sẵn trước nhánh).
- `npx vitest run src/modules/discovery` (trong `apps/core-api`): 60 file pass, 2 file skip, 1 file timeout (`recommend-eval.spec.ts` vượt 5.000 ms khi chạy song song cả 63 file); 544 test pass, 4 skip.
- Chạy riêng `npx vitest run src/modules/discovery/recommend/eval/recommend-eval.spec.ts`: 8/8 pass (`688 ms`).
- Chạy `npx vitest run src/modules/discovery/recommend/application src/modules/discovery/recommend/jobs`: 9 file pass, 105/105 test pass.

## Cách kiểm lại

1. Trong `tripflix-be`:
   ```bash
   pnpm turbo run lint typecheck --filter=@tripflix/core-api
   cd apps/core-api && npx vitest run src/modules/discovery/recommend/application src/modules/discovery/recommend/jobs
   ```
2. Build image bench và bật stack bench (`tools/discovery-load/compose.bench.yaml`):
   ```bash
   docker build -f apps/core-api/Dockerfile --target prod -t tripflix-core-api:bench .
   docker compose -f deploy/compose.yaml -f ../tools/discovery-load/compose.bench.yaml up -d --no-deps postgres redis typesense core-api
   ```
3. (Tuỳ chọn mô phỏng đọc chậm) Giới hạn CPU Postgres, chạy `stop-timing.mjs`, rồi trả lại cấu hình Postgres:
   ```bash
   docker update --cpus=0.2 tripflix-postgres-1
   JOB=recommend_build node ../tools/discovery-load/stop-timing.mjs 1000 3000 6000 10000 15000
   docker compose -f deploy/compose.yaml -f ../tools/discovery-load/compose.bench.yaml up -d --no-deps --force-recreate postgres
   ```

## Ảnh / video

- Không đổi giao diện.

## Ảnh hưởng tới phần của người khác

- Không. Chỉ sửa trong `apps/core-api/src/modules/discovery/recommend/`.
- Không đổi API, sự kiện, schema DB, `platform/`, Dockerfile hay compose.
