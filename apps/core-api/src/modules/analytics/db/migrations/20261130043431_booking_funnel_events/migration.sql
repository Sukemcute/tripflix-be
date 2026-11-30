CREATE TABLE "analytics"."booking_funnel_events" (
	"id" uuid PRIMARY KEY,
	"stage" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"post_id" text,
	"actor_key" text,
	"user_id" uuid,
	"hotel_id" text,
	"order_id" uuid,
	"amount" bigint,
	"surface" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_booking_funnel_events_occurred" ON "analytics"."booking_funnel_events" ("occurred_at");--> statement-breakpoint
CREATE INDEX "idx_booking_funnel_events_post_occurred" ON "analytics"."booking_funnel_events" ("post_id","occurred_at");--> statement-breakpoint
CREATE INDEX "idx_booking_funnel_events_order" ON "analytics"."booking_funnel_events" ("order_id");