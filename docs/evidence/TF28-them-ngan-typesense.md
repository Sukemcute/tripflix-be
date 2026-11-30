# TF28 — Đưa ngăn kiểu chuyến (chi phí, đi cùng ai, độ dài) lên Typesense cho nguồn gu

- Notion: TF28 · Nhánh: `duy/TF28-them-ngan-typesense` · Người làm: Duy (dùng AI: có) · Ngày: 2026-11-30

## Đã làm

Gu của người xem (`trip_profile@v1`) trả lời 5 câu: đi đâu (`place`), thích trải nghiệm gì (`exp`), chi bao nhiêu (`cost`), đi với ai (`with`), đi bao lâu (`len`). Builder `post_profile@v1` cũng xếp bài vào đúng 5 chiều đó. Nhưng chỉ mục Typesense mới nhận 2 chiều `place` và `exp`. Hệ quả: khi lấy ứng viên theo gu, Typesense chỉ lọc theo nơi và chủ đề. Ba chiều còn lại chỉ được dùng lúc xếp lại trong Node, trên tập ứng viên chưa hề được chọn theo chúng.

Trên bench, ba chiều này phủ ít bài hơn nhưng nhiều user có:

| Chiều | Số bài có ngăn (trên 41.314) | Số user có gu ở chiều này (trên 1.315) |
|---|---|---|
| `cost` | 11.011 | 425 |
| `with` | 6.643 | 277 |
| `len` | 6.136 | 136 |

Thay đổi:

- `typesense-schema.ts`: thêm `cost_bins`, `with_bins`, `len_bins` (`string[]`, facet, optional).
  - Phiên bản schema tự đổi theo danh sách trường, nên lượt dựng đầu tiên tạo collection mới rồi đổi alias.
  - Các ngăn này chỉ đổi khi nội dung bài đổi, nên những lượt đối soát sau đó vẫn gần như không ghi gì.
- `typesense-mapper.ts`: `binFields` ghi đủ 5 chiều. Object nguồn đã mang sẵn mọi ngăn từ trước; trước đây mapper lọc lại còn hai chiều.
- `recommend/domain/candidates.ts`: `tasteOf` đọc thêm `answers.cost|with|len`, lấy tối đa 2 ngăn mỗi chiều, cùng ngưỡng 20% như nơi và tag. Kết quả trả thêm `style`.
- `typesense-taste.retrieval.ts`: thêm một nguồn thứ ba trong cùng `multi_search`:
  - lọc bài khớp **ít nhất một** chiều kiểu chuyến;
  - **neo** vào nơi người xem thích (không có nơi thì neo vào chủ đề), để không kéo bài khắp nơi chỉ vì cùng "bình dân";
  - không lọc cứng hai nguồn cũ, vì chỉ 15–27% bài có ngăn kiểu chuyến.
- Không đưa lên Typesense các điểm đổi theo từng lượt (`hot`, `velocity24h`, `ageHours`, số tương tác). Nếu đưa lên, mỗi lượt `recommend_build` sẽ làm hash của mọi tài liệu đổi, và đối soát phải ghi lại toàn bộ chỉ mục.

## Đối chiếu "Xong khi"

| Tiêu chí | Đạt | Bằng chứng |
|---|---|---|
| Typesense có đủ 5 chiều ngăn của bài | Đạt | `typesense-mapper.spec.ts`; bench: collection mới `explore_49845684_…` có 44.053 tài liệu |
| Ứng viên vòng 1 khớp kiểu chuyến của người xem tốt hơn | Đạt | Bảng đo bên dưới: khớp `with` 14,0% → 25,1%, `cost` 41,8% → 52,7% |
| Không mất ứng viên cũ | Đạt | 100% ứng viên cũ vẫn có trong tập mới |
| Feed vẫn chạy | Đạt | `GET /recommendations/posts` trả 200, 10–14/20 mục từ nguồn gu cho user seed có gu |

## Kết quả kiểm tra

**Chất lượng ứng viên vòng 1** (bench, `tools/discovery-load/taste-retrieval-quality.mjs`):

- Script dùng code thật trong `dist` (`tasteOf` và `TypesenseTasteRetrieval`), tối đa 150 bài mỗi nguồn như prod.
- "Cũ" là cùng truy vấn nhưng bỏ phần kiểu chuyến.
- Tính trên 544 user có kiểu chuyến, trong tổng 1.315 user có `trip_profile`.
- "Khớp" là tỉ lệ ứng viên có ít nhất một ngăn trùng với gu của user ở chiều đó.

| | Cũ (nơi + chủ đề) | Mới (+ kiểu chuyến) |
|---|---|---|
| Ứng viên trung bình mỗi người | 273 | 362 |
| Khớp `place` | 54,9% | 65,7% |
| Khớp `exp` | 80,6% | 76,1% |
| Khớp `cost` | 41,8% | 52,7% |
| Khớp `with` | 14,0% | 25,1% |
| Khớp `len` | 12,0% | 18,6% |
| Khớp mọi chiều kiểu chuyến mà user có | 17,5% | 28,4% |
| `multi_search` p50 / p95 | 27,5 / 36,7 ms | 38,8 / 48,6 ms |
| Ứng viên cũ còn trong tập mới | — | 100% |

Cách đọc bảng:

- **Tập mới chứa trọn tập cũ.** Khoảng 89 ứng viên thêm mỗi người khớp kiểu chuyến và khớp nơi, nên tỉ lệ khớp ở 4 chiều tăng.
- **Khớp `exp` giảm 4,5 điểm** vì nguồn mới neo theo nơi, không bắt khớp chủ đề. Đây là pha loãng tỉ lệ, không phải mất bài: mọi bài khớp chủ đề của tập cũ vẫn còn.
- **Chi phí:**
  - một search con thêm, khoảng 11 ms trong `multi_search`;
  - khoảng 33% ứng viên thêm cho bước đọc điểm từ Postgres và bước xếp lại;
  - feed của user seed vẫn trả trong 160–230 ms trên bench.

**Dựng collection mới trên bench:**

- Image mới khởi động, thấy phiên bản schema khác, nên dựng ngay.
- Collection mới `explore_49845684_1796024678986` có 44.053 tài liệu. Alias đã đổi, collection cũ đã xoá, không còn khoá Redis.
- Lượt dựng mất 43,8 s, chạy cùng lúc job `suggest` dựng lúc khởi động. Chạy riêng thì mất 18,4 s.

**Dừng khẩn cấp khi đang dựng collection mới.**

Cách đo:
- Tạm cho core-api bench dùng một alias thử (`TYPESENSE_COLLECTION_ALIAS=explore_stoptest*`). Alias này chưa có collection, nên lượt nào cũng đi nhánh dựng mới.
- Lượt tự chạy lúc khởi động bị dừng trước, để không lượt nào tạo được alias.
- Trong lúc đo, `watch-collections.mjs` liệt kê collection mỗi 250 ms.
- Đo xong thì trả alias về `explore` và xoá collection thử.

| Bấm ở giây | Dừng hẳn sau | Kết quả | Collection dở |
|---|---|---|---|
| 1 / 4 / 8 / 12 | 1,0 / 2,0 / 2,0 / 2,0 s | cancelled | chưa tạo (đang đọc hoặc đang tính trong thread) |
| 13 | 1,0 s | cancelled | chưa tạo |
| 15 | 1,1 s | cancelled | đã tạo, 0 tài liệu → bị xoá |
| 16 | 2,0 s | cancelled | chưa tạo (vòng đo đầu) |
| 16,5 | 1,8 s | cancelled | đã tạo, đã nạp 1.000 tài liệu → bị xoá |
| 17,5 | 0,6 s | cancelled | đã tạo, đã nạp 1.000 tài liệu → bị xoá |
| 20 / 25 | — | succeeded | lượt đã xong ở giây 18,4, trước khi bấm |

Sau mọi lượt bị dừng:
- không còn collection dở nào;
- alias thử không được tạo;
- khoá Redis đã nhả, không còn advisory lock;
- alias `explore` thật vẫn trỏ collection cũ.

**Test:**

- `npx tsc --noEmit -p tsconfig.json` (core-api): sạch.
- `pnpm --filter @tripflix/core-api lint`: 0 lỗi mới.
- `npx vitest run src/modules/discovery`: 545 pass, 4 skip. Một lần chạy khác có `recommend-eval.spec.ts` timeout 5 s khi máy bận; chạy riêng thì pass.
- Test mới hoặc sửa:
  - `candidates.spec.ts`: `tasteOf` đọc kiểu chuyến, tối đa 2 ngăn mỗi chiều; chỉ có kiểu chuyến thì không đủ để neo nguồn gu;
  - `typesense-taste.retrieval.spec.ts`: nguồn kiểu chuyến neo vào nơi hoặc chủ đề; không có chiều nào thì không thêm nguồn;
  - `typesense-mapper.spec.ts`: ghi `cost_bins`;
  - `post-recommendations.use-cases.spec.ts`: truy vấn mang `style`.

## Cách kiểm lại

1. Chạy core-api với `SEARCH_BACKEND=typesense`. Lượt `explore` đầu tiên sẽ dựng collection mới.
2. Mở `GET /collections/explore` của Typesense: schema có `cost_bins`, `with_bins`, `len_bins`.
3. Đăng nhập bằng một user có `trip_profile` (ví dụ user seed `usr_*@sim.tripflix.local`) rồi gọi `GET /api/recommendations/posts`: có mục `source: taste`.

## Ảnh / video

- Không đổi giao diện.

## Ảnh hưởng tới phần của người khác

- Không. Chỉ sửa trong `apps/core-api/src/modules/discovery/`.
- Không đổi API, sự kiện hay schema DB. Schema collection Typesense đổi phiên bản; job tự dựng lại, không cần thao tác tay.
