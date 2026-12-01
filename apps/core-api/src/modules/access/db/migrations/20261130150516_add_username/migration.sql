-- Thêm nullable trước, sinh username cho tài khoản cũ, rồi mới NOT NULL (bản sinh bằng drizzle-kit thêm NOT NULL ngay, hỏng khi bảng có dữ liệu).
ALTER TABLE "access"."users" ADD COLUMN "username" text;--> statement-breakpoint
-- Unique trước khi điền để vòng lặp tra tên trùng dùng index; NULL không tính trùng.
ALTER TABLE "access"."users" ADD CONSTRAINT "uq_users_username" UNIQUE("username");--> statement-breakpoint
-- Cùng luật với buildUsernameBase/buildUsernameCandidate (account/domain/username.ts): bỏ dấu, ký tự lạ thành _,
-- cắt 30, quá ngắn hay từ cấm thì "user"; trùng thì thêm số. Điền theo lô (mặc định 500 dòng, đổi bằng
-- SET tripflix.username_backfill_batch) theo thứ tự đăng ký, nên người đăng ký trước giữ tên không số.
DO $$
DECLARE
  batch_size int := coalesce(nullif(current_setting('tripflix.username_backfill_batch', true), '')::int, 500);
  reserved text[] := ARRAY['admin', 'administrator', 'root', 'system', 'support', 'help', 'helpdesk', 'tripflix', 'tripflix_official', 'tripflixofficial', 'tripi', 'official', 'moderator', 'mod', 'staff', 'security', 'api', 'www', 'mail', 'null', 'undefined', 'me', 'settings', 'login', 'logout', 'register', 'signup', 'search', 'explore', 'about'];
  r record;
  base text;
  candidate text;
  n int;
BEGIN
  LOOP
    FOR r IN
      SELECT "id", "display_name" FROM "access"."users" WHERE "username" IS NULL ORDER BY "created_at", "id" LIMIT batch_size
    LOOP
      base := left(trim(both '_' from regexp_replace(
        translate(lower(r."display_name"), 'àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴÈÉẸẺẼÊỀẾỆỂỄÌÍỊỈĨÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠÙÚỤỦŨƯỪỨỰỬỮỲÝỴỶỸĐ', 'aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyydaaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyyd'),
        '[^a-z0-9]+', '_', 'g')), 30);
      IF length(base) < 3 OR base = ANY(reserved) THEN base := 'user'; END IF;
      n := 1;
      candidate := base;
      WHILE EXISTS (SELECT 1 FROM "access"."users" WHERE "username" = candidate) LOOP
        n := n + 1;
        candidate := left(base, 30 - length(n::text)) || n;
      END LOOP;
      UPDATE "access"."users" SET "username" = candidate WHERE "id" = r."id";
    END LOOP;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM "access"."users" WHERE "username" IS NULL);
  END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "access"."users" ALTER COLUMN "username" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "access"."users" ADD CONSTRAINT "ck_users_username" CHECK ("username" ~ '^[a-z0-9_][a-z0-9_.]{1,28}[a-z0-9_]$');