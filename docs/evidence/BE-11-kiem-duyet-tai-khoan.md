# BE-11 — Chế tài tài khoản theo quyết định kiểm duyệt

- Nhánh `trang/BE-11-kiem-duyet-tai-khoan`
- Ngày kiểm tra 30/11/2026
- [Chính sách vận hành kiểm duyệt tài khoản](../account-moderation-policy.md)

## Đối chiếu hành vi

| Tình huống | Kết quả đã kiểm tra |
| --- | --- |
| Gửi dồn dập hoặc nhiều lượt khớp bộ lọc từ tục | Chặn gửi và sửa bình luận 15 phút, trả `429` kèm `Retry-After`. Tài khoản vẫn đăng nhập được và không có strike. |
| Ẩn tạm và gỡ nội dung | Ẩn tạm không tạo strike. Gỡ vì vi phạm ghi một strike hiệu lực 90 ngày và lần đầu hạn chế bình luận 24 giờ. Giao lại sự kiện không tạo thêm strike. |
| Tái phạm hoặc vi phạm nghiêm trọng | Vi phạm mới sau khi hết hạn hạn chế có thể dẫn đến khóa và thu hồi phiên. Vi phạm lừa đảo hoặc cực đoan do `superadmin` xác nhận với căn cứ có thể khóa ngay. |
| Khiếu nại được chấp nhận | Gỡ strike và chế tài dựa trên quyết định bị đảo. Sau khi mở khóa, phiên đăng nhập mới hoạt động và phiên đã thu hồi vẫn bị chặn. |
| Thông báo | Mailpit nhận ba loại email thử về hạn chế bình luận, strike và khóa. Kiểm tra nội dung lý do, thời hạn và liên kết khiếu nại. |

## Kiểm tra

- `pnpm exec turbo run lint typecheck test --filter=@tripflix/core-api --filter=@tripflix/notification-service --filter=@tripflix/contracts`. Hoàn thành 19 tác vụ. Core API có 3.400 test đạt và 4 test bỏ qua. Notification Service có 164 test đạt. Contracts có 27 test đạt.
- `pnpm contracts:build`. Hoàn thành, sinh OpenAPI và JSON Schema sự kiện.
- Chạy kiểm thử luồng qua API với PostgreSQL, Redis và Mailpit local. Sau khi cập nhật `develop`, áp dụng lại toàn bộ migration Access trên PostgreSQL 16.15 sạch và xác nhận đủ các bảng kiểm duyệt, trường khóa và cột outbox `traceparent`.

## Khi triển khai

Áp dụng migration Access và triển khai Core API cùng worker kiểm duyệt. Frontend Admin dùng API mẫu email mới. Các email thông báo dẫn tới trang chính sách trong PR Frontend đi kèm.
