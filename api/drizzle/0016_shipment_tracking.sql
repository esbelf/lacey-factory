ALTER TABLE "shipments" ADD COLUMN "label_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "tracking_status" text;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "tracking_updated_at" timestamp with time zone;--> statement-breakpoint
UPDATE "shipments" SET "label_created_at" = ("raw"->'label'->>'created_at')::timestamptz WHERE "label_created_at" IS NULL AND coalesce("raw"->'label'->>'created_at', '') <> '';--> statement-breakpoint
UPDATE "shipments" SET "tracking_status" = "raw"->'label'->>'tracking_status', "tracking_updated_at" = "synced_at" WHERE "tracking_status" IS NULL AND "raw"->'label'->>'tracking_status' IN ('in_transit', 'delivered', 'error');
