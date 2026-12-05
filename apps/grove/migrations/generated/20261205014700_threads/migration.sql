CREATE TABLE "grove_engine_accounts" (
	"id" text PRIMARY KEY,
	"label" text NOT NULL,
	"engine" text NOT NULL,
	"billing" text NOT NULL,
	"config_volume" text NOT NULL,
	"max_running" integer DEFAULT 2 NOT NULL,
	"held_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "grove_engine_accounts_engine_check" CHECK (engine = ANY (ARRAY['claude'::text, 'fake'::text])),
	CONSTRAINT "grove_engine_accounts_billing_check" CHECK (billing = ANY (ARRAY['plan'::text, 'api_key'::text])),
	CONSTRAINT "grove_engine_accounts_max_running_check" CHECK (max_running > 0)
);
--> statement-breakpoint
CREATE TABLE "grove_thread_events" (
	"thread_id" uuid,
	"seq" bigint,
	"id" uuid NOT NULL CONSTRAINT "grove_thread_events_id_key" UNIQUE,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "grove_thread_events_pkey" PRIMARY KEY("thread_id","seq")
);
--> statement-breakpoint
CREATE TABLE "grove_threads" (
	"id" uuid PRIMARY KEY,
	"title" text NOT NULL,
	"account_id" text NOT NULL,
	"model" text,
	"repository" text,
	"created_by_actor_id" text NOT NULL,
	"on_behalf_of_actor_id" text NOT NULL,
	"session_id" uuid NOT NULL CONSTRAINT "grove_threads_session_id_key" UNIQUE,
	"state" text DEFAULT 'queued' NOT NULL,
	"held_until" timestamp with time zone,
	"container_id" text,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "grove_threads_state_check" CHECK (state = ANY (ARRAY['queued'::text, 'starting'::text, 'running'::text, 'idle'::text, 'held_quota'::text, 'stopped'::text, 'stopped_billing'::text, 'failed'::text]))
);
--> statement-breakpoint
CREATE INDEX "grove_threads_state_idx" ON "grove_threads" ("state" text_ops);--> statement-breakpoint
ALTER TABLE "grove_thread_events" ADD CONSTRAINT "grove_thread_events_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "grove_threads"("id");--> statement-breakpoint
ALTER TABLE "grove_threads" ADD CONSTRAINT "grove_threads_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "grove_engine_accounts"("id");--> statement-breakpoint
ALTER TABLE "grove_threads" ADD CONSTRAINT "grove_threads_created_by_actor_id_fkey" FOREIGN KEY ("created_by_actor_id") REFERENCES "grove_actors"("id");--> statement-breakpoint
ALTER TABLE "grove_threads" ADD CONSTRAINT "grove_threads_on_behalf_of_actor_id_fkey" FOREIGN KEY ("on_behalf_of_actor_id") REFERENCES "grove_actors"("id");