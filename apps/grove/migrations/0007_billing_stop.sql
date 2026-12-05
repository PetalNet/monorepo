-- effect-db:up
-- Paid usage stops a whole engine account, not one thread, and the stop survives a restart. The
-- owner clears it (both columns back to null) once usage credits are off on that plan.
alter table grove_engine_accounts add column billing_stopped_at timestamptz;
alter table grove_engine_accounts add column billing_stop_reason text;

-- effect-db:down
-- A billing stop must not be lifted by a downgrade.
do $$ begin
  if exists(select 1 from grove_engine_accounts where billing_stopped_at is not null) then
    raise exception 'an engine account is stopped for billing; rollback refused';
  end if;
end $$;
alter table grove_engine_accounts drop column billing_stop_reason;
alter table grove_engine_accounts drop column billing_stopped_at;
