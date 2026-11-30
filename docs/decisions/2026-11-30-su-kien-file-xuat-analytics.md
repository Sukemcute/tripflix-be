# Đề xuất: đường phát sự kiện khi file xuất của analytics chạy xong

**Ngày:** 2026-11-30 · **Trạng thái:** Đề xuất, chờ Dũng (chủ `libs/`, `notification-service`) chốt · **Người viết:** Trang · **Task:** TF122 (SCRUM-194)

## Bối cảnh

Trang quản trị sẽ cho xuất file lớn (hành vi người dùng, phễu đặt chỗ, chi phí AI, hàng chờ kiểm duyệt) bằng job chạy nền, không bắt trình duyệt chờ. Xuất xong thì admin phải được báo: một dòng trong hộp thông báo, và đẩy qua WebSocket nếu đang mở trang.

Hiện tại:

- Xuất CSV kiểm duyệt làm ngay trên trình duyệt (`apps/admin/.../operations-csv`), chưa có job xuất chạy nền.
- `STREAMS` trong `libs/event-bus` chưa có stream của analytics. Module analytics chỉ nghe, chưa phát sự kiện nào.
- `notification-service` nghe `stream:core.access`, `stream:core.content`, `stream:core.commerce` bằng group `notification`.

## Ba cách

|                                                                      | A. Stream riêng `stream:core.analytics`   | B. Phát lên stream có sẵn                                                | C. Gọi HTTP nội bộ notification-service  |
| -------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------- |
| Đúng nguyên tắc "stream theo nguồn phát" (docs/architecture/10 §3.9) | Có                                        | Không: sự kiện analytics nằm trong stream của module khác                | Không dùng stream                        |
| Group khác phải đọc thừa                                             | Không                                     | Có: moderation, discovery, feed-trend, analytics cùng đọc stream content | Không                                    |
| Notification tắt lúc xuất xong                                       | Sự kiện nằm trong stream, bật lại thì gửi | Như A                                                                    | Mất thông báo, analytics phải tự thử lại |
| Việc phía notification                                               | Thêm 1 stream vào group, 1 handler        | 1 handler                                                                | 1 endpoint nội bộ + xác thực service     |
| Việc phía libs                                                       | Thêm 1 dòng `STREAMS.analytics`           | Không                                                                    | Không                                    |

**Đề xuất: A.** Tốn thêm đúng một dòng trong `STREAMS` và một stream trong consumer của notification, đổi lại không làm bẩn stream của module khác và không thêm phụ thuộc đồng bộ.

## Hợp đồng sự kiện đề xuất

`analytics.export.completed` v1, trên `stream:core.analytics`:

| Trường         | Kiểu                                                                    | Ghi chú                                                                                                                                                                        |
| -------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `exportId`     | uuid                                                                    | Mã lượt xuất                                                                                                                                                                   |
| `requestedBy`  | uuid                                                                    | Admin bấm xuất, người nhận thông báo                                                                                                                                           |
| `kind`         | `user_activity` \| `booking_funnel` \| `ai_usage` \| `moderation_queue` | Loại file                                                                                                                                                                      |
| `fileName`     | string                                                                  | Tên hiện trong thông báo                                                                                                                                                       |
| `rowCount`     | int ≥ 0                                                                 |                                                                                                                                                                                |
| `downloadPath` | string                                                                  | Đường dẫn tải qua core-api, ví dụ `/api/analytics/exports/<exportId>/file`. Không đưa URL S3 ký sẵn vào sự kiện: URL hết hạn sau vài phút, còn thông báo nằm trong hộp lâu hơn |
| `expiresAt`    | ISO datetime                                                            | Sau thời điểm này file bị xoá                                                                                                                                                  |

`analytics.export.failed` v1: `exportId`, `requestedBy`, `kind`, `reason` (chữ hiện cho admin, không chứa dữ liệu người dùng).

Payload không chứa email, số điện thoại hay nội dung file.

## Phía analytics (Trang)

- Bảng `analytics.exports` (trạng thái lượt xuất) và `analytics.outbox`: đổi trạng thái `done` và ghi sự kiện trong cùng transaction (RULES.md §10), relay bằng `libs/outbox` lên `STREAMS.analytics`.
- Endpoint tải file kiểm tra người gọi đúng là `requestedBy` hoặc superadmin.

## Phía notification-service (Dũng)

- Thêm `STREAMS.analytics` vào `streams` của group `notification`. `ensureGroups` tự tạo stream và group (`MKSTREAM`), không cần bước tay trước khi merge.
- Handler: lưu inbox loại `admin.export_ready` / `admin.export_failed` cho `requestedBy`, phát `notification.created` qua `/ws`. Chống gửi trùng theo `eventId` như các handler khác.

## Cần Dũng chốt

1. Tên stream `stream:core.analytics` và tên hằng `STREAMS.analytics`.
2. Loại inbox `admin.export_ready`, `admin.export_failed`. Hộp thông báo và `/ws` có dùng được cho tài khoản staff (superadmin, moderator) như member không?
3. Ai thêm dòng vào `STREAMS`: Dũng, hay Trang thêm trong PR làm job xuất rồi Dũng duyệt.

## Chưa làm trong TF122

Chưa thêm `STREAMS.analytics`, chưa có job xuất chạy nền. Làm sau khi chốt, ở một task riêng.
