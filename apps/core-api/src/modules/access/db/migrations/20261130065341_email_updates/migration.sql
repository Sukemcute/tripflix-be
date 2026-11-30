CREATE TABLE "access"."idempotency_keys" (
	"scope" text,
	"key" text,
	"request_hash" text NOT NULL,
	"status" text NOT NULL,
	"response_status" integer,
	"response_body" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pk_idempotency_keys" PRIMARY KEY("scope","key"),
	CONSTRAINT "ck_idempotency_keys_status" CHECK ("status" in ('processing', 'completed'))
);
--> statement-breakpoint
CREATE TABLE "access"."email_update_drafts" (
	"template" text PRIMARY KEY,
	"version" uuid NOT NULL,
	"content" jsonb NOT NULL,
	CONSTRAINT "ck_email_update_drafts_template" CHECK ("template" in ('feature', 'maintenance', 'custom'))
);
--> statement-breakpoint
CREATE TABLE "access"."email_update_images" (
	"id" uuid PRIMARY KEY,
	"base64" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "access"."email_update_publications" (
	"id" uuid PRIMARY KEY,
	"template" text NOT NULL,
	"content" jsonb NOT NULL,
	"published_by" uuid NOT NULL,
	"recipient_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "access"."email_update_subscriptions" (
	"user_id" uuid PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_idempotency_keys_expires_at" ON "access"."idempotency_keys" ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_email_update_publications_created_at" ON "access"."email_update_publications" ("created_at");--> statement-breakpoint
ALTER TABLE "access"."email_update_subscriptions" ADD CONSTRAINT "fk_email_update_subscriptions_user_id" FOREIGN KEY ("user_id") REFERENCES "access"."users"("id") ON DELETE CASCADE;