# TF125 — Dead-letter "Giao quá N lần" ghi kèm lỗi của lần xử lý cuối

- Jira: [SCRUM-197](https://tripflix.atlassian.net/browse/SCRUM-197) · Nhánh: `trang/TF125-dead-letter-loi-cuoi` · Người làm: Trang (dùng AI: có) · Ngày: 2026-12-01

## Đã làm

- Trang admin theo dõi dây chuyền sự kiện có bảng Dead-letter. Dòng của `core-moderation` chỉ ghi "Giao quá 5 lần", không cho biết lần xử lý cuối lỗi gì. Phát hiện cùng TF124 (SCRUM-196, bên `tripflix-ai`).
- `libs/event-bus/src/consumer.ts` (`RedisStreamsConsumer`): khi handler ném lỗi, consumer nhớ thông điệp lỗi gần nhất của sự kiện đó (khoá `stream:messageId`, cắt 300 ký tự, giữ tối đa 1.000 sự kiện, bản cũ nhất bị bỏ trước). Khi giao quá `maxDeliveries`, lý do dead-letter là `Giao quá N lần. Lỗi lần cuối: <thông điệp>`. Xử lý xong hoặc vào dead-letter thì xoá khỏi bộ nhớ.
- Không đổi chữ ký public của `RedisStreamsConsumerOptions`/`EventHandler`, không đổi schema sự kiện hay các field của `stream:dead-letter`; chỉ nội dung `reason`.
- Giới hạn có chủ ý: lỗi chỉ nhớ trong bộ nhớ của từng replica. Sự kiện đổi replica giữa các lần giao, hoặc replica khởi động lại, thì lý do vẫn là `Giao quá N lần` như trước. Không thêm lệnh ghi Redis ở đường lỗi.

## Đối chiếu "Xong khi"

| Tiêu chí | Đạt | Bằng chứng |
|---|---|---|
| Handler lỗi liên tục thì dead-letter có lý do kèm lỗi cuối (có test) | Đạt | `consumer.int.spec.ts`: "lỗi quá maxDeliveries thì chuyển sang stream:dead-letter và XACK" (lý do `Giao quá 3 lần. Lỗi lần cuối: luôn lỗi`), "lý do dead-letter cắt lỗi dài và lấy lỗi của lần giao cuối" |
| Consumer khởi động lại (mất bộ nhớ lỗi) vẫn ghi `Giao quá N lần` như cũ, không vỡ | Đạt | `consumer.int.spec.ts`: "consumer mới (mất bộ nhớ lỗi) vẫn chuyển dead-letter với lý do Giao quá N lần như cũ" |
| lint, typecheck, test pass | Đạt | Mục "Kết quả kiểm tra" |
| Evidence và PR vào `develop`, Dũng duyệt | Chờ | PR chưa mở |

## Kết quả kiểm tra

- `pnpm test:int` trong `libs/event-bus` (Redis thật qua testcontainers): 2 file, 12 test pass.
- `pnpm turbo run lint typecheck test --affected`: 49/49 task thành công.
- Lần chạy đầu `core-api#typecheck` lỗi `Cannot find module '@opentelemetry/api'` ở `report-export` (TF123): do `node_modules` máy cũ, không liên quan thay đổi này. Chạy `pnpm install --frozen-lockfile` rồi chạy lại thì pass.

## Cách kiểm lại

1. Bật Docker, chạy `pnpm --filter @tripflix/event-bus test:int`.
2. Trên staging: làm một consumer luôn lỗi cho đến khi vào dead-letter, trang admin hiển thị lý do kèm lỗi cuối.

## Ảnh / video

- Không đổi giao diện.

## Ảnh hưởng tới phần của người khác

- Có: `libs/event-bus` (chủ: Dũng, backup: Duy). Chỉ thêm logic bên trong `RedisStreamsConsumer`, không đổi API công khai hay hợp đồng sự kiện. Mọi consumer dùng lib (notification, analytics, moderation, discovery…) chỉ thấy khác ở nội dung `reason` của dead-letter. Người làm đã được người dùng (Trang) đồng ý; Dũng duyệt trong PR.
