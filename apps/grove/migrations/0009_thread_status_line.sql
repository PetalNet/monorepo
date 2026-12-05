-- effect-db:up
-- The latest thing each thread did, in one line, kept with its state so a list needs no event scan.
alter table grove_threads add column status_line text;

-- effect-db:down
alter table grove_threads drop column status_line;
