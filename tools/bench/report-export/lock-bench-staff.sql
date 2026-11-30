-- TF123, sau buổi đo: thu quyền và khoá tài khoản bench thay vì xoá (RULES §8 cấm xoá dữ liệu trên server).
-- Tài khoản bị khoá không đăng nhập, không refresh được nữa. Buổi đo sau chạy lại bench-staff.sql để mở.
UPDATE access.users SET status = 'locked', role = 'member', updated_at = now()
WHERE email LIKE 'bench-export-%@tripflix.local';

-- File synthetic của buổi đo: cho hết hạn ngay để job dọn (mỗi giờ) xoá khỏi S3, không đợi 7 ngày. Không xoá dòng.
UPDATE analytics.report_exports SET expires_at = now()
WHERE kind = 'synthetic' AND status = 'succeeded';

SELECT count(*) FILTER (WHERE status = 'locked') AS locked_bench_staff
FROM access.users WHERE email LIKE 'bench-export-%@tripflix.local';
