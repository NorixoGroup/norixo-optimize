-- OWNER ONLY. Dedicated login of the contact observation producer. Idempotent, contains no secret.
-- After running it, set the password interactively:  \password norixo_contact_observation_producer
-- Least privilege: the context RPC records the observation and its context atomically; nothing else is granted.
begin;
do $$ begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'norixo_contact_observation_producer') then
    create role norixo_contact_observation_producer login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls;
  end if;
end $$;
grant usage on schema public to norixo_contact_observation_producer;
grant execute on function public.record_backlink_contact_observation_context(uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,text,text,text,text),
  public.read_backlink_contact_observation_context(uuid,uuid) to norixo_contact_observation_producer;
commit;
