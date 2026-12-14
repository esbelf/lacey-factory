CREATE TYPE "public"."shipstation_push_status" AS ENUM('pushed', 'problem', 'canceled', 'error');--> statement-breakpoint
CREATE TABLE "shipstation_pushes" (
	"order_id" uuid PRIMARY KEY NOT NULL,
	"status" "shipstation_push_status" NOT NULL,
	"problem" text,
	"ss_shipment_id" text,
	"mode" text NOT NULL,
	"packages" jsonb,
	"request_hash" text,
	"pushed_at" timestamp with time zone,
	"canceled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shipstation_pushes" ADD CONSTRAINT "shipstation_pushes_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;