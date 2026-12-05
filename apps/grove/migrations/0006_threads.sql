-- effect-db:up
create table grove_engine_accounts (
  id text primary key,
  label text not null,
  engine text not null,
  billing text not null,
  config_volume text not null,
  max_running integer default 2 not null,
  held_until timestamptz,
  created_at timestamptz default now() not null,
  constraint grove_engine_accounts_engine_check check (engine = any (array['claude'::text, 'fake'::text])),
  constraint grove_engine_accounts_billing_check check (billing = any (array['plan'::text, 'api_key'::text])),
  constraint grove_engine_accounts_max_running_check check (max_running > 0)
);
create table grove_threads (
  id uuid primary key,
  title text not null,
  account_id text not null,
  model text,
  repository text,
  created_by_actor_id text not null,
  on_behalf_of_actor_id text not null,
  session_id uuid not null constraint grove_threads_session_id_key unique,
  state text default 'queued' not null,
  held_until timestamptz,
  container_id text,
  last_seq bigint default 0 not null,
  created_at timestamptz default now() not null,
  updated_at timestamptz default now() not null,
  constraint grove_threads_state_check check (state = any (array['queued'::text, 'starting'::text, 'running'::text, 'idle'::text, 'held_quota'::text, 'stopped'::text, 'stopped_billing'::text, 'failed'::text]))
);
create index grove_threads_state_idx on grove_threads (state text_ops);
alter table grove_threads add constraint grove_threads_account_id_fkey
  foreign key (account_id) references grove_engine_accounts(id);
alter table grove_threads add constraint grove_threads_created_by_actor_id_fkey
  foreign key (created_by_actor_id) references grove_actors(id);
alter table grove_threads add constraint grove_threads_on_behalf_of_actor_id_fkey
  foreign key (on_behalf_of_actor_id) references grove_actors(id);
create table grove_thread_events (
  thread_id uuid,
  seq bigint,
  id uuid not null constraint grove_thread_events_id_key unique,
  type text not null,
  payload jsonb not null,
  created_at timestamptz default now() not null,
  constraint grove_thread_events_pkey primary key (thread_id, seq)
);
alter table grove_thread_events add constraint grove_thread_events_thread_id_fkey
  foreign key (thread_id) references grove_threads(id);
-- The event log is the source of truth; projections on grove_threads are derived from it.
create function grove_reject_thread_event_mutation() returns trigger language plpgsql as $$
begin raise exception 'grove thread events are append-only'; end $$;
create trigger grove_thread_events_append_only before update or delete on grove_thread_events
  for each row execute function grove_reject_thread_event_mutation();
create trigger grove_thread_events_reject_truncate before truncate on grove_thread_events
  for each statement execute function grove_reject_thread_event_mutation();
insert into grove_actor_capabilities(actor_id, capability)
select a.id, c.capability from grove_actors a cross join (values
  ('thread.accounts'), ('thread.create'), ('thread.list'), ('thread.events'), ('thread.message'), ('thread.stop')
) c(capability) on conflict do nothing;

-- effect-db:down
-- Thread history is durable: never silently erase it on downgrade.
do $$ begin
  if exists(select 1 from grove_thread_events) then
    raise exception 'thread history cannot be represented by the previous schema; rollback refused';
  end if;
end $$;
delete from grove_actor_capabilities where capability in
  ('thread.accounts', 'thread.create', 'thread.list', 'thread.events', 'thread.message', 'thread.stop');
drop trigger grove_thread_events_reject_truncate on grove_thread_events;
drop trigger grove_thread_events_append_only on grove_thread_events;
drop function grove_reject_thread_event_mutation();
drop table grove_thread_events;
drop table grove_threads;
drop table grove_engine_accounts;
