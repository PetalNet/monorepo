CREATE TABLE "grove_test_actors" (
	"actor_id" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "grove_test_actors" ADD CONSTRAINT "grove_test_actors_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "grove_actors"("id") ON DELETE CASCADE;