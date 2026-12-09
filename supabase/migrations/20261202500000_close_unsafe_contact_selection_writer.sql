-- Fail closed until an authoritative, transactionally revalidated writer exists.
-- The old function accepts caller-supplied scores and hashes; it cannot safely
-- remain executable as an alternate path. This migration creates no new writer.
begin;
revoke all on function public.record_backlink_auto_contact_decision(uuid,uuid,uuid,uuid,uuid,text,text,integer,jsonb,uuid[],text,text)
  from public,anon,authenticated,service_role;
do $$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_auto_contact_decision_producer') then
    revoke all on function public.record_backlink_auto_contact_decision(uuid,uuid,uuid,uuid,uuid,text,text,integer,jsonb,uuid[],text,text)
      from norixo_auto_contact_decision_producer;
  end if;
end $$;
commit;
