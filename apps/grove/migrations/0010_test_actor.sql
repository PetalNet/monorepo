-- effect-db:up
-- A test actor (the grove-smoke user) runs only on fake engine accounts and sees only its own
-- threads, so a smoke check can never spend a real plan or read anyone's work.
create table grove_test_actors (
	actor_id text primary key not null
		constraint grove_test_actors_actor_id_fkey references grove_actors(id) on delete cascade,
	created_at timestamptz not null default now()
);

-- effect-db:down
drop table grove_test_actors;
