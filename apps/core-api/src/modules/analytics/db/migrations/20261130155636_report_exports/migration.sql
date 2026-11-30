CREATE TABLE "analytics"."idempotency_keys" (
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
CREATE TABLE "analytics"."report_export_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"export_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics"."report_exports" (
	"id" uuid PRIMARY KEY,
	"kind" text NOT NULL,
	"params" jsonb NOT NULL,
	"dedupe_key" text NOT NULL,
	"dedupe_active" boolean DEFAULT true NOT NULL,
	"reusable_until" timestamp with time zone,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"snapshot_at" timestamp with time zone NOT NULL,
	"expected_rows" integer,
	"progress_rows" integer DEFAULT 0 NOT NULL,
	"row_count" integer,
	"file_name" text NOT NULL,
	"file_key" text,
	"file_bytes" bigint,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	CONSTRAINT "ck_report_exports_status" CHECK ("status" IN ('queued', 'running', 'succeeded', 'failed', 'expired'))
);
--> statement-breakpoint
CREATE INDEX "idx_idempotency_keys_expires_at" ON "analytics"."idempotency_keys" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_report_export_requests_export_user" ON "analytics"."report_export_requests" ("export_id","requested_by");--> statement-breakpoint
CREATE INDEX "idx_report_export_requests_user" ON "analytics"."report_export_requests" ("requested_by","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_report_exports_dedupe_key" ON "analytics"."report_exports" ("dedupe_key") WHERE "dedupe_active";--> statement-breakpoint
CREATE INDEX "idx_report_exports_claim" ON "analytics"."report_exports" ("status","run_after") WHERE "status" IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX "idx_report_exports_expires" ON "analytics"."report_exports" ("expires_at") WHERE "status" = 'succeeded';--> statement-breakpoint
ALTER TABLE "analytics"."report_export_requests" ADD CONSTRAINT "fk_report_export_requests_export_id" FOREIGN KEY ("export_id") REFERENCES "analytics"."report_exports"("id");