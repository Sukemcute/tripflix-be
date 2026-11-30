# Chính sách vận hành kiểm duyệt tài khoản Tripflix

Bản 1.0 · Cập nhật ngày 30/11/2026

Áp dụng cho đội kiểm duyệt và hỗ trợ xử lý bài viết, bình luận, chế tài tài khoản và khiếu nại. Website Tripflix có hai trang dành cho người dùng, **Quy tắc cộng đồng** tại `/quy-tac-cong-dong` và **Kiểm duyệt và khiếu nại** tại `/chinh-sach-kiem-duyet`.

## Ghi nhận quyết định

1. Mở hồ sơ kiểm duyệt, đọc nội dung gốc, ngữ cảnh và các báo cáo liên quan. Xem bộ lọc tự động và báo cáo là tín hiệu để kiểm tra. Số lượt báo cáo tự nó không xác nhận vi phạm.
2. Nếu chưa đủ căn cứ, giữ hoặc ẩn tạm thời khi cần. Nếu nội dung được phép hiển thị, dùng thao tác khôi phục hoặc đóng hồ sơ phù hợp. Các thao tác này không tạo strike.
3. Khi xác nhận vi phạm, chọn **Gỡ nội dung**, chọn lý do phù hợp và ghi căn cứ đủ để người xử lý tiếp theo hiểu được. Gỡ cả luồng bình luận chỉ tạo strike cho nội dung được quyết định gỡ. Phản hồi bị ảnh hưởng do gỡ cả luồng không tự tạo strike cho tác giả phản hồi.
4. Với lừa đảo hoặc cực đoan nghiêm trọng, chuyển hồ sơ cho `superadmin` nếu cần xem xét khóa ngay. Để áp dụng mức này, `superadmin` gỡ nội dung với mã `SCAM` hoặc `EXTREMISM` và ghi căn cứ. Giữ thông tin cá nhân và nội dung nhạy cảm trong hồ sơ nội bộ.

## Mức xử lý và thời hạn

| Điều kiện                                                                                                                             | Xử lý                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 30 lượt gửi bình luận trong cửa sổ 30 giây, hoặc 10 lượt khớp luật từ tục trong cửa sổ 10 phút                                        | Chặn gửi và sửa bình luận trong 15 phút. Tài khoản giữ quyền đăng nhập. Không phát sinh strike.                                                           |
| Gỡ nội dung sau khi xác nhận vi phạm                                                                                                  | Ghi một strike có hiệu lực 90 ngày kể từ quyết định. Nếu tài khoản đang hoạt động và chưa có hạn chế bình luận do strike còn hiệu lực, áp hạn chế 24 giờ. |
| Xác nhận một vi phạm mới đối với nội dung xuất hiện sau khi hạn chế do strike trước đã kết thúc, trong lúc strike đó vẫn còn hiệu lực | Khóa tài khoản và thu hồi phiên đăng nhập. Xử lý tiếp nội dung cũ tồn tại trước lúc hết hạn không đủ điều kiện khóa vì tái phạm.                          |
| Gỡ nội dung nghiêm trọng theo đúng quyền và căn cứ ở trên                                                                             | Có thể khóa ngay từ vi phạm đầu tiên.                                                                                                                     |

Một quyết định được giao lại không tạo thêm strike. Khóa tài khoản không tự hết hạn. Khi khiếu nại được chấp nhận, gỡ strike và chế tài dựa trên quyết định bị đảo. Kiểm tra các quyết định còn hiệu lực trước khi hướng dẫn người dùng.

## Tiếp nhận khiếu nại

- **Qua website.** Trong 30 ngày kể từ quyết định, người dùng còn đăng nhập được có thể mở **Tài khoản → Kiểm duyệt** và khiếu nại quyết định đủ điều kiện. Người đã ra quyết định gốc không duyệt khiếu nại cho chính quyết định đó.
- **Qua hỗ trợ.** Khi người dùng bị khóa, tiếp nhận yêu cầu tại [tripflixandgo@gmail.com](mailto:tripflixandgo@gmail.com) trong 30 ngày kể từ quyết định. Đối chiếu email đăng ký và mã quyết định trước khi trao đổi chi tiết tài khoản. Với chặn 15 phút không có mã quyết định, dùng thời điểm nhận email để đối chiếu.
- **Khi xem xét.** Đọc lại quyết định, nội dung và lý do khiếu nại. Ghi kết quả cùng căn cứ. Khi đồng ý khiếu nại, thực hiện khôi phục qua công cụ kiểm duyệt để hệ thống gỡ đúng strike và chế tài liên quan. Nếu tình trạng tài khoản vẫn còn hạn chế, kiểm tra nguồn hạn chế trước khi mở khóa thủ công.

## Nội dung thông báo

Email cho người dùng cần ghi hành vi hoặc nhóm vi phạm, tính năng bị hạn chế, thời điểm kết thúc theo giờ Việt Nam nếu có, mã quyết định nếu có và đường dẫn khiếu nại. Email khóa ghi rõ khóa không tự hết hạn và hướng dẫn liên hệ từ địa chỉ đã đăng ký. Khi chỉnh mẫu email trong Admin, kiểm tra nội dung xem trước và dùng ngôn ngữ dễ hiểu về hành vi đã được xác nhận.

## Đối chiếu khi phát hành

- Kiểm tra thời hạn trong tài liệu, trang web và mẫu email khớp chính sách đang chạy. Khi đổi thời hạn hoặc cách khiếu nại, cập nhật các nội dung này cùng thay đổi phần mềm.
- Kiểm tra worker kiểm duyệt xử lý quyết định đã được lưu và dịch vụ thông báo gửi được email. Thử cả hai ngưỡng bình luận, gỡ nội dung tạo strike, tái phạm, quyết định nghiêm trọng và khiếu nại được chấp nhận.

Tham khảo cách trình bày chế tài và quyền yêu cầu xem lại. [YouTube Help](https://support.google.com/youtube/answer/2802032) · [Discord Warning System](https://support.discord.com/hc/en-us/articles/18210965981847-Discord-Warning-System)
