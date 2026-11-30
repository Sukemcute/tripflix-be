# Email cập nhật trên Core API và Notification Service

- Nhánh `trang/email-cap-nhat-review` · 30/11/2026
- Chủ module theo RULES.md là Dũng cho Access và Notification Service. Yêu cầu triển khai do người dùng xác nhận trong chat.

## Luồng xử lý

- API quản trị yêu cầu superadmin. Core API xác thực mẫu, lưu nháp, đồng bộ phiên bản để tránh ghi đè và lưu mỗi phiên bản phát hành đúng một lần.
- Core API chọn tài khoản đang hoạt động, đã xác thực email và đăng ký nhận tin. Lịch sử và sự kiện gửi được ghi cùng giao dịch. Worker chuyển sự kiện sang Redis Streams để Notification Service gửi qua SMTP.
- Email có HTML, văn bản thuần, logo và liên kết về trang tùy chọn. Portal có thể tải ảnh JPEG đã nén lên Core API. Web phục vụ ảnh theo đường dẫn riêng.
- Lịch sử hiển thị số người nhận đã xếp hàng. Hủy đăng ký áp dụng cho đợt tiếp theo.

## Kiểm thử

- Playwright và Mailpit xác nhận gửi thử, phát hành, hủy đăng ký và định dạng thư. Kiểm tra HTTP 401/403, hai lượt lưu đồng thời, phát hành lặp và trường hợp hết người nhận.
- Bộ test dựng email kiểm tra Markdown, mẫu cũ, màu thương hiệu, logo, ảnh và liên kết. Bộ test Notification Service kiểm tra gửi từng người, lỗi SMTP và giao lại sự kiện.
- Đã chạy migration trên PostgreSQL local từ trạng thái develop đã có phân quyền Admin. Tạo đủ năm bảng và chạy lại migration thành công.
- Bộ kiểm tra Turbo cho Core API, Notification Service và contracts hoàn thành 19 tác vụ. Kiểm tra ranh giới module đạt.

## Xem lại email đã phát hành

- Endpoint chỉ đọc yêu cầu quyền superadmin và tìm theo ID của lần phát hành.
- Khi phát hành mới, lưu HTML đã xếp hàng gửi trong JSONB của bản phát hành. Không cần migration. Với email cũ, dựng lại từ nội dung lưu trong lịch sử và báo bản dựng lại.
- Ba ca Vitest kiểm tra HTML đã lưu, bản dựng lại và lỗi khi thiếu ID. Playwright kiểm tra mở lại email tính năng và Markdown, mã HTTP 401/404 và bản nháp đang soạn vẫn giữ nội dung.
