-- Dọn dòng order trùng đơn (nếu có) trước khi đặt unique, giữ dòng sớm nhất; nếu không, CREATE UNIQUE INDEX lỗi khi deploy.
DELETE FROM "analytics"."booking_funnel_events" AS later
USING "analytics"."booking_funnel_events" AS earlier
WHERE later."stage" = 'order'
  AND earlier."stage" = 'order'
  AND later."order_id" = earlier."order_id"
  AND (later."occurred_at", later."id") > (earlier."occurred_at", earlier."id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_booking_funnel_events_order_paid" ON "analytics"."booking_funnel_events" ("order_id") WHERE "stage" = 'order';
