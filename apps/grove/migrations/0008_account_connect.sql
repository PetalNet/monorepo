-- effect-db:up
-- Connecting an engine account's subscription login is for people only; agents never get it.
insert into grove_actor_capabilities(actor_id, capability)
select a.id, 'account.connect' from grove_actors a where a.kind = 'person'
on conflict do nothing;

-- effect-db:down
delete from grove_actor_capabilities where capability = 'account.connect';
