# TF125 — Dead-letter "Giao quá N lần" ghi kèm lỗi của lần xử lý cuối

- Jira: [SCRUM-197](https://tripflix.atlassian.net/browse/SCRUM-197) · Nhánh: `trang/TF125-dead-letter-loi-cuoi` · Người làm: Trang (dùng AI: có) · Ngày: 2026-12-01

## Đã làm

- Trang admin theo dõi dây chuyền sự kiện có bảng Dead-letter. Dòng của `core-moderation` chỉ ghi "Giao quá 5 lần", không cho biết lần xử lý cuối lỗi gì. Phát hiện cùng TF124 (SCRUM-196, bên `tripflix-ai`).
- `libs/event-bus/src/consumer.ts` (`RedisStreamsConsumer`): khi handler ném lỗi, consumer ghi thông điệp lỗi (cắt 300 ký tự) vào Redis bằng `SET event-bus:last-error:<group>:<stream>:<messageId> ... EX 21600` (6 giờ). Khi giao quá `maxDeliveries`, replica chốt dead-letter đọc khoá đó và ghi lý do `Giao quá N lần. Lỗi lần cuối: <thông điệp>`, rồi xoá khoá.
- Lưu ở Redis (không phải RAM từng replica) để replica nào chốt dead-letter cũng thấy lỗi, kể cả khi các lần lỗi trước nằm ở replica khác hoặc replica đã khởi động lại. Khoá có group trong tên vì nhiều group cùng đọc một stream với cùng `messageId`.
- Chi phí: chỉ thêm 1 lệnh SET mỗi lần handler lỗi và 1 GET + 1 DEL khi vào dead-letter. Đường thành công không thêm lệnh nào; khoá của sự kiện sau đó xử lý xong tự hết hạn sau 6 giờ.
- Ghi hoặc đọc lỗi không được (Redis lỗi) thì chỉ gọi `onError`, việc thử lại và chuyển dead-letter vẫn chạy như trước, lý do lúc đó là `Giao quá N lần`.
- Không đổi chữ ký public của `RedisStreamsConsumerOptions`/`EventHandler`, không đổi schema sự kiện hay các field của `stream:dead-letter`; chỉ nội dung `reason` và thêm khoá `event-bus:last-error:*` có hạn sống.

## Đối chiếu "Xong khi"

| Tiêu chí | Đạt | Bằng chứng |
|---|---|---|
| Handler lỗi liên tục thì dead-letter có lý do kèm lỗi cuối (có test) | Đạt | `consumer.int.spec.ts`: "lỗi quá maxDeliveries thì chuyển sang stream:dead-letter và XACK" (lý do `Giao quá 3 lần. Lỗi lần cuối: luôn lỗi`), "lý do dead-letter cắt lỗi dài và lấy lỗi của lần giao cuối" |
| Replica khác hoặc replica khởi động lại chốt dead-letter vẫn ghi được lỗi cuối; Redis lỗi khi ghi thì không vỡ | Đạt | "replica khác chốt dead-letter vẫn ghi được lỗi cuối do replica trước gặp", "lỗi lưu trong Redis có hạn sống, và hai group không lấy nhầm lỗi của nhau", "không ghi được lỗi vào Redis thì vẫn thử lại và chuyển dead-letter như cũ" |
| lint, typecheck, test pass | Đạt | Mục "Kết quả kiểm tra" |
| Evidence và PR vào `develop`, Dũng duyệt | Chờ | PR chưa mở |

## Kết quả kiểm tra

- `pnpm test:int` trong `libs/event-bus` (Redis thật qua testcontainers): 2 file, 14 test pass. Chạy lại 9 lần liên tiếp đều 14/14.
- Lần chạy đầu tiên sau khi bật Docker có 2 test fail, một cái là `health.int.spec.ts` (kiểm tra dọn consumer, dùng cửa sổ thời gian 50 đến 80 ms); mình không kịp ghi tên test thứ hai. 9 lần chạy sau không tái hiện. Nhiều khả năng do Docker vừa khởi động nên chậm, nhưng chưa chứng minh được.
- `pnpm turbo run lint typecheck test --affected`: 49/49 task thành công.
- Lần chạy turbo đầu `core-api#typecheck` lỗi `Cannot find module '@opentelemetry/api'` ở `report-export` (TF123): do `node_modules` máy cũ, không liên quan thay đổi này. Chạy `pnpm install --frozen-lockfile` rồi chạy lại thì pass.

## Cách kiểm lại

1. Bật Docker, chạy `pnpm --filter @tripflix/event-bus test:int`.
2. Trên staging: làm một consumer luôn lỗi cho đến khi vào dead-letter, trang admin hiển thị lý do kèm lỗi cuối, kể cả khi có 2 replica core-api.

## Ảnh / video

- Không đổi giao diện.

## Ảnh hưởng tới phần của người khác

- Có: `libs/event-bus` (chủ: Dũng, backup: Duy). Chỉ thêm logic bên trong `RedisStreamsConsumer`, không đổi API công khai hay hợp đồng sự kiện. Mọi consumer dùng lib (notification, analytics, moderation, discovery…) chỉ thấy khác ở nội dung `reason` của dead-letter và thêm khoá Redis `event-bus:last-error:*` tự hết hạn. Người làm đã được người dùng (Trang) đồng ý; Dũng duyệt trong PR.
