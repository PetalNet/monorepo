-- effect-db:up
-- Engine usage reads recent engine events by time (the newest limit readings, the last day's
-- turns); without this every usage call scans the whole event log.
create index grove_thread_events_engine_created_at_idx on grove_thread_events (created_at)
	where type = 'engine';

-- effect-db:down
drop index grove_thread_events_engine_created_at_idx;
