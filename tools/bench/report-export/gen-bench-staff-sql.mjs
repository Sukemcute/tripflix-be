// TF123: sinh bench-staff.sql tạo N tài khoản superadmin tạm bench-export-NNN@tripflix.local cho buổi đo xuất báo cáo.
// Đuôi .local: không gửi được email thật. Chạy trên laptop trong repo (dùng argon2 của core-api):
//   BENCH_PASSWORD=... node tools/bench/report-export/gen-bench-staff-sql.mjs 50 > bench-staff.sql
// Chạy lại không tạo trùng; tài khoản đã bị khoá ở buổi trước thì mở lại. Sau buổi đo chạy lock-bench-staff.sql.
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../../apps/core-api/package.json', import.meta.url));
const argon2 = require('argon2');

const count = Number(process.argv[2] ?? 50);
const password = process.env.BENCH_PASSWORD;
if (!password || password.length < 12) throw new Error('Cần BENCH_PASSWORD (ít nhất 12 ký tự): tài khoản có quyền superadmin');
if (!Number.isInteger(count) || count < 1 || count > 200) throw new Error('Số tài khoản phải từ 1 đến 200');

const hash = await argon2.hash(password, { type: argon2.argon2id });

process.stdout.write(`-- ${count} tài khoản superadmin tạm cho đo xuất báo cáo (TF123). Khoá lại ngay sau buổi đo.
INSERT INTO access.users (email, password_hash, display_name, email_verified_at, role)
SELECT format('bench-export-%s@tripflix.local', lpad(i::text, 3, '0')), '${hash}', 'Bench export ' || i, now(), 'superadmin'
FROM generate_series(1, ${count}) AS i
ON CONFLICT (email) DO UPDATE SET status = 'active', role = 'superadmin', password_hash = EXCLUDED.password_hash, updated_at = now();
SELECT count(*) AS bench_staff FROM access.users WHERE email LIKE 'bench-export-%@tripflix.local' AND status = 'active';
`);
