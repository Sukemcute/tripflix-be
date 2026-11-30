CREATE TABLE "access"."account_comment_cooldowns" (
	"user_id" uuid PRIMARY KEY,
	"until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "access"."account_lock_email_templates" (
	"reason" text PRIMARY KEY,
	"subject" text NOT NULL,
	"heading" text NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "ck_account_lock_email_templates_reason" CHECK ("reason" in ('comment_flood', 'repeated_profanity'))
);
--> statement-breakpoint
CREATE TABLE "access"."account_strikes" (
	"target_type" text,
	"target_id" uuid,
	"author_id" uuid NOT NULL,
	"last_decision_id" uuid NOT NULL,
	"last_decision_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"restricted_until" timestamp with time zone,
	"ban_source" uuid,
	"revoked_sids" uuid[],
	"prerequisite_target_type" text,
	"prerequisite_target_id" uuid,
	CONSTRAINT "account_strikes_pkey" PRIMARY KEY("target_type","target_id")
);
--> statement-breakpoint
ALTER TABLE "access"."users" ADD COLUMN "moderation_lock_source" uuid;--> statement-breakpoint
CREATE INDEX "idx_account_strikes_author_expiry" ON "access"."account_strikes" ("author_id","expires_at");--> statement-breakpoint
ALTER TABLE "access"."account_comment_cooldowns" ADD CONSTRAINT "account_comment_cooldowns_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "access"."users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "access"."account_strikes" ADD CONSTRAINT "account_strikes_author_id_users_id_fkey" FOREIGN KEY ("author_id") REFERENCES "access"."users"("id") ON DELETE CASCADE;