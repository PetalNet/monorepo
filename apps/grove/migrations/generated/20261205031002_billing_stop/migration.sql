ALTER TABLE "grove_engine_accounts" ADD COLUMN "billing_stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "grove_engine_accounts" ADD COLUMN "billing_stop_reason" text;