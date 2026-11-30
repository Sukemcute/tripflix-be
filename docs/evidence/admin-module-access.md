# Phân quyền module Admin

Nhánh `trang/phan-quyen-module-admin` · 2026-11-30

## Thay đổi

- Superadmin lưu danh sách module theo vai trò Kiểm duyệt viên hoặc cấp thêm cho một tài khoản.
- API kiểm tra quyền hiệu lực khi truy cập module. Thay đổi cấu hình được ghi vào nhật ký.
- Migration thêm bảng cấu hình vai trò và cột quyền bổ sung của người dùng.

## Kiểm tra

- Kiểm thử HTTP xác nhận cấp theo vai trò, cấp riêng, thu hồi và trả 403 khi gọi trực tiếp vào module chưa được cấp.
- Chạy migration trên PostgreSQL local và xác nhận API trả quyền mặc định cho tài khoản đã có từ trước.
- Sinh lại hợp đồng OpenAPI và kiểm tra Drizzle xác nhận schema khớp với migration.

Triển khai Core API và áp dụng migration trước khi triển khai Admin Portal.
