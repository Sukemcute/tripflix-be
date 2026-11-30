# TF28 — Phần tính nặng của job discovery chạy trong worker_thread, dừng khẩn cấp trong 2 giây

- Notion: TF28 · Nhánh: `duy/TF28-tinh-trong-thread` · Người làm: Duy (dùng AI: có) · Ngày: 2026-11-30

## Đã làm

Trên staging, bấm "Dừng khẩn cấp" job dựng chỉ mục tìm kiếm (`explore`) phải chờ tới 43 giây. Đo lại trên bench (4 vCPU, dữ liệu 44.053 tài liệu), bản `develop` (sau #349) có ba vấn đề:

- `explore` chạy `buildIndex` ngay trên event loop, chặn liền 12,2 giây; bước so khớp với Typesense chặn thêm 3,6 giây. Trong lúc đó cả process đứng im, kể cả request bấm dừng. `/health` có lúc chờ 11 giây.
- Bấm dừng ở giây 1, 8 hay 12 thì lượt vẫn chạy tới khoảng giây 15,6 mới dừng.
- Bấm ở giây 4 và giây 16 thì lượt còn ghi là "thành công".

`recommend_build` đã ổn từ #349 (dừng trong 0,6–1,7 giây), vì phần tính điểm bài của nó đã chạy trong thread.

### Ba pha: luồng chính đọc → thread tính → luồng chính ghi

Mỗi job tách thành ba pha. Discovery vẫn chỉ đọc dữ liệu module khác qua facade, và chỉ ghi bảng/chỉ mục của chính mình:

1. **Đọc**: ở luồng chính, qua facade như cũ. Giữa các trang đọc có kiểm lệnh dừng.
2. **Tính**: chép dữ liệu đã đọc sang một `worker_thread`. Thread chỉ chạy hàm thuần của discovery, không dựng Nest, không đụng DB hay module khác. Kết quả gửi về từng lô nhỏ, để luồng chính mỗi lần chỉ nhận một ít. Bấm dừng thì `terminate()` thread ngay, giống Ctrl+C.
3. **Ghi**: ở luồng chính. Giữa các lô ghi có kiểm lệnh dừng; request Typesense đang chờ thì bị cắt bằng `AbortSignal`.

Các file:

- `discovery/cpu-tasks/cpu-tasks.ts`: bảng các phần tính nặng, mỗi phần một khoá:
  - `recommend.postScores`: chạy các post builder;
  - `explore.index`: dựng chỉ mục cho Postgres;
  - `explore.typesensePlan`: dựng chỉ mục, tính `content_hash`, chỉ nối NDJSON cho mục mới hoặc đổi, trả id cần xoá.
- `discovery/cpu-tasks/cpu-task-runner.ts`: một runner chung.
  - `ThreadCpuTaskRunner` (prod): mỗi lượt một thread.
  - `InProcessCpuTaskRunner` (test, vì vitest không nạp được file worker `.ts`).
- `discovery/cpu-tasks/cpu-task.worker.ts`: điểm vào của thread.
- Store explore (`typesense-explore.store.ts`, `drizzle-explore.store.ts`) nhận object nguồn thay cho chỉ mục đã dựng: `replaceAll(objects, signal) → số tài liệu | null`. Đây là port nội bộ của discovery, không đổi API hay sự kiện.
- `typesense.client.ts`:
  - thêm `importNdjson` (nạp lô NDJSON đã nối sẵn);
  - thêm tham số `signal` cho `exportDocuments` và các request bulk.
- Recommend chuyển sang runner chung. Port `PostBuildRunner` riêng của #349 được gỡ: ý tưởng giữ nguyên, chỉ gom về một chỗ.

Chi phí chép dữ liệu, đo trên dữ liệu bench (`tools/discovery-load/explore-clone-cost.mjs`):

| Chiều | Dữ liệu | Luồng chính mất |
|---|---|---|
| Đi | 28,5 MB object nguồn | 98 ms gửi |
| Đi | 3,9 MB hash đang có trên Typesense | 9 ms |
| Về | 260 MB NDJSON | 113 ms gửi / 313 ms deserialize nếu một khối, nên gửi theo lô 1.000 dòng |

Gửi về nguyên `BuiltIndex` dạng object (72 MB) thì mất 1,1 giây deserialize, nên không dùng.

### Hướng đã thử và bỏ

Trước đó có thử chạy cả lượt job trong thread, bằng cách dựng `AppModule` trong thread (nhánh local `duy/TF28-job-chay-trong-thread`, chưa push). Kết quả:

- Dừng cũng nhanh.
- Dựng app tốn khoảng 1 giây và 205 MB mỗi lượt.
- Thread phải khởi tạo luôn facade và module của các nhóm khác. Đã thấy hai tác dụng phụ:
  - `CalendarSnapshot` của commerce tự nạp lịch vào RAM;
  - `CommerceMetrics` ghi đè số đo của process chính, vì thread dùng chung pid với process chính.

Như vậy là discovery quản lý cả phần của người khác, nên hướng này bị bỏ.

## Đối chiếu "Xong khi"

| Tiêu chí | Đạt | Bằng chứng |
|---|---|---|
| Bấm dừng thì lượt dừng hẳn trong 2–3 giây, ở bất cứ bước nào | Đạt | Bảng đo bên dưới: explore ≤ 2,0 s, recommend_build ≤ 2,2 s |
| Lượt đã bấm dừng giữa chừng không ghi "thành công" | Đạt | Mọi mốc bấm trước khi lượt xong đều là `cancelled` (xem ghi chú mốc cuối) |
| API không bị treo khi job chạy | Đạt | `/health` max khi chạy explore: 11.033 ms → 457 ms |
| Dừng xong không để sót khoá hay collection dở | Đạt | `after-kill.sh` sau khi dừng ở giây 10 |
| Thời gian chạy bình thường không chậm đi | Đạt | explore 17,0–18,9 s, recommend_build 7,1–7,3 s (develop: 16,5–18,8 s và 7,6–7,9 s) |

## Kết quả kiểm tra

Bench local (`tools/discovery-load/compose.bench.yaml`, cpuset 0–3), image `tripflix-core-api:bench` build từ nhánh này, ngày 30/11.

**explore**: thời gian từ lúc bấm dừng tới khi lượt dừng hẳn (`stop-timing.mjs`).

| Bấm ở giây | develop (#349) | Nhánh này |
|---|---|---|
| 1 | 14,6 s | 1,0 s, cancelled |
| 4 | 13,1 s, **succeeded** | 2,0 s, cancelled |
| 8 | 7,7 s | 2,0 s, cancelled |
| 12 | 3,6 s | 2,0 s, cancelled |
| 16 | 0,6 s, succeeded | 1,0 s, succeeded* |

\* Lượt này xong ở giây 17,0, trước nhịp kiểm lệnh dừng kế tiếp. Nhịp đó cách 2 giây, đặt trong `JobRuns.track`, và không đổi ở nhánh này. Lúc đó lượt đã ghi xong, nên ghi "thành công" là đúng.

**recommend_build**:

| Bấm ở giây | Nhánh này |
|---|---|
| 0,5 | 1,6 s, cancelled |
| 1,5 | 0,6 s, cancelled |
| 3 | 1,0 s, cancelled |
| 4,5 | 2,2 s, cancelled |
| 6 | 1,0 s, succeeded* (lượt xong ở giây 7,0) |

**Event loop** (`stop-check.mjs lag`, gọi `/health` mỗi 50 ms trong lúc job chạy):

| Job | develop: max | Nhánh này: p50 / p99 / max |
|---|---|---|
| explore | 11.033 ms | 3 / 83 / 457 ms |
| recommend_build | 383 ms | 3 / 175 / 312 ms |

**Sau khi dừng explore ở giây 10** (`after-kill.sh`):

- 0 advisory lock;
- kết nối core-api đều `idle`;
- khoá Redis `discovery:explore:rebuild-lock` đã được nhả;
- Typesense chỉ còn đúng collection mà alias `explore` trỏ tới.

**Chất lượng search và recommend không đổi.**

Cách đo:
- Hai image cùng gốc: `8d78da8` (gốc của nhánh) và nhánh này, chạy trên cùng DB bench.
- Image gốc chạy hai lượt liền nhau (base1, base2) để đo phần số liệu tự trôi theo thời gian. Image nhánh chạy một lượt ngay sau.
- Mỗi lượt chạy trọn `explore` và `recommend_build`, rồi chụp lại:
  - 50 câu của bộ đo TF13 qua `POST /api/search` (cách hiểu câu, top 10 mỗi vùng, total) và `POST /api/search/posts` (top 20);
  - toàn bộ `recommend_post_scores`, `recommend_user_features`, `recommend_product_features`.

| Đầu ra | base1 → base2 | base2 → nhánh |
|---|---|---|
| 50 câu search: kết quả khác | 0 | 0 |
| Chỉ mục Typesense: đối soát ghi / xoá | 0 / 0 trên 44.053 | 0 / 0 trên 44.053 |
| Điểm bài (`hot@v0..v2`, `post_profile@v1`): chênh lớn nhất | 0 | 0 |
| Số dòng mỗi builder, dòng chỉ có ở một bên | bằng nhau, 0 | bằng nhau, 0 |
| Đặc trưng sản phẩm (khách sạn, chuyến bay): dòng khác | 0 | 0 |
| Trường `features` lệch | chỉ `ageHours` và trọng số suy giảm theo thời gian của `trip_profile` | giống bên trái; không bản ghi nào khác bộ khoá |

- Cột phải lệch nhiều dòng hơn cột trái vì hai lượt cách nhau khoảng 3 phút, trong khi hai lượt base chỉ cách nhau khoảng 1 phút.
- `trip_profile` là user builder: nó vẫn chạy ở luồng chính và nhánh này không sửa.

Bộ đo offline cũng chạy lại trên nhánh:
- `recommend-eval.spec.ts` sinh lại `report.md` trùng khớp bản đã commit.
- `SEARCH_BENCH=1 typo-bench` chạy được.

Nhánh không sửa `recommend/domain`, `search/domain` hay thư mục `eval`. Công cụ đo nằm ngoài repo (`tools/discovery-load/quality-snapshot.mjs`, `quality-db.sh`, `quality-compare.py`).

**Test:**

- `npx tsc --noEmit -p tsconfig.json` (core-api): sạch.
- `pnpm --filter @tripflix/core-api lint`: 0 lỗi. Các cảnh báo đều có sẵn trước nhánh này.
- `npx vitest run src/modules/discovery`:
  - 540 pass, 4 skip, 1 fail (`recommend-eval.spec.ts` timeout 5 s khi bench đang chạy song song);
  - chạy riêng file đó: 8/8 pass.
- `npx vitest run src/modules/discovery/cpu-tasks src/modules/discovery/search src/modules/discovery/recommend/application`: 296 pass, 4 skip.
- Test mới (`cpu-tasks/cpu-tasks.spec.ts`):
  - `explore.index` khớp `buildIndex`;
  - `explore.typesensePlan` bỏ mục cùng hash và trả id cần xoá;
  - builder lỗi chỉ hỏng phần của nó;
  - runner trong process không tính khi signal đã huỷ;
  - runner thread (Worker giả):
    - nhận từng phần, đóng thread khi xong;
    - bấm dừng thì kill ngay và bỏ phần gửi muộn;
    - task lỗi hoặc thread chết thì reject;
    - signal đã huỷ thì không mở thread.
- Spec cập nhật:
  - `typesense-explore.store.spec.ts`: nạp bằng `importNdjson`; dừng khi đang nạp thì xoá collection dở;
  - `build-features.use-cases.spec.ts`: post builder qua CPU runner; thread bị kill thì không ghi điểm;
  - `explore.use-cases.spec.ts`: fake store nhận object nguồn.

## Cách kiểm lại

1. Build image bench:

   ```bash
   docker build -f apps/core-api/Dockerfile --target prod -t tripflix-core-api:bench .
   ```

2. Chạy core-api bằng image đó:

   ```bash
   docker compose -f deploy/compose.yaml -f <compose bench> up -d --no-deps --force-recreate core-api
   ```

3. Vào `/admin` → Discovery → Jobs. Bấm "Chạy" job dựng chỉ mục tìm kiếm, chờ vài giây rồi bấm "Dừng khẩn cấp". Lượt phải chuyển sang "Đã dừng" trong khoảng 2 giây, và tìm kiếm vẫn trả kết quả bình thường.
4. Trong lúc job chạy, gọi `GET /api/health` liên tục: phải luôn trả lời dưới 0,5 giây.

## Ảnh / video

- Không đổi giao diện.

## Ảnh hưởng tới phần của người khác

- Không. Chỉ sửa trong `apps/core-api/src/modules/discovery/`.
- Không đổi API, sự kiện, schema DB, `platform/`, Dockerfile hay compose.
