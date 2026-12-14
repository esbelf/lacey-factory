ALTER TABLE "order_items" ADD COLUMN "qty_recorded" integer;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "hs_code" text;--> statement-breakpoint
-- Lines already recorded were recorded at their current quantity.
UPDATE "order_items" SET "qty_recorded" = "qty_ordered" WHERE "state" = 'recorded';
