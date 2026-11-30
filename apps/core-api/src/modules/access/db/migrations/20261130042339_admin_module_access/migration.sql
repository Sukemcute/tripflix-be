CREATE TABLE "access"."admin_role_modules" (
	"role" text PRIMARY KEY,
	"modules" text[] NOT NULL
);
--> statement-breakpoint
ALTER TABLE "access"."users" ADD COLUMN "extra_admin_modules" text[];