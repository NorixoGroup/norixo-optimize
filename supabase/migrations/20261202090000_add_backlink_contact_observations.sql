-- Contact observations are inert evidence, not a selection or authorization.
-- Provision a dedicated LOGIN role named norixo_contact_observation_producer
-- separately; no service_role or user receives its privileges by this migration.
begin;
create table public.backlink_contact_observations (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id),
  domain_id uuid not null references public.backlink_domains(id),
  opportunity_id uuid not null references public.backlink_opportunities(id),
  contact_id uuid not null references public.backlink_contacts(id),
  source_task_id uuid not null references public.automation_tasks(id),
  producer text not null,
  source_url text not null,
  observation_type text not null check (observation_type in ('mailto','visible_email')),
  facts jsonb not null check (jsonb_typeof(facts) = 'object'),
  contract_version text not null check (contract_version = 'contact-observation-sql-v1'),
  collected_at timestamptz not null,
  fingerprint text not null check (fingerprint ~ '^[a-f0-9]{64}$'),
  unique (workspace_id, source_task_id, fingerprint)
);
alter table public.backlink_contact_observations enable row level security;
revoke all on public.backlink_contact_observations from public, anon, authenticated, service_role;

create function public.reject_backlink_contact_observation_mutation() returns trigger
language plpgsql set search_path = '' as $$
begin raise exception 'CONTACT_OBSERVATION_IMMUTABLE'; end;
$$;
revoke all on function public.reject_backlink_contact_observation_mutation() from public, anon, authenticated, service_role;
create trigger backlink_contact_observation_immutable before update or delete on public.backlink_contact_observations
for each row execute function public.reject_backlink_contact_observation_mutation();

-- The identity is session_user (the authenticated database login), never an
-- argument, current_user, JWT text, worker id, or source_reference.
-- Role membership/SET ROLE cannot impersonate the dedicated login.
create function public.record_backlink_contact_observation(
 p_workspace_id uuid, p_domain_id uuid, p_opportunity_id uuid, p_contact_id uuid,
 p_source_task_id uuid, p_source_url text, p_type text, p_facts jsonb, p_collected_at timestamptz
) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_host text; v_email text; v_task public.automation_tasks%rowtype;
 v_now timestamptz; v_hash text; v_id uuid;
begin
 if session_user <> 'norixo_contact_observation_producer' then
   raise exception 'CONTACT_OBSERVATION_PRODUCER_FORBIDDEN';
 end if;
 select * into v_task from public.automation_tasks
  where id=p_source_task_id and workspace_id=p_workspace_id for update;
 v_now := pg_catalog.clock_timestamp();
 if not found or v_task.system <> 'backlinks' or v_task.task_kind <> 'backlinks.contact_resolution'
    or v_task.status <> 'running' or v_task.lease_expires_at is null or v_task.lease_expires_at <= v_now
    or v_task.input->>'domainId' is distinct from p_domain_id::text
    or v_task.input->>'opportunityId' is distinct from p_opportunity_id::text then
   raise exception 'CONTACT_OBSERVATION_TASK_INVALID';
 end if;
 select d.hostname, c.email_normalized into v_host, v_email
 from public.backlink_domains d
 join public.backlink_opportunities o on o.domain_id=d.id and o.workspace_id=d.workspace_id
 join public.backlink_contacts c on c.domain_id=d.id and c.workspace_id=d.workspace_id
 where d.id=p_domain_id and d.workspace_id=p_workspace_id and o.id=p_opportunity_id and c.id=p_contact_id;
 if not found then raise exception 'CONTACT_OBSERVATION_SCOPE_INVALID'; end if;
 if p_collected_at is null or p_collected_at > v_now or p_collected_at < v_task.claimed_at
    or p_collected_at < v_now - interval '10 minutes' then raise exception 'CONTACT_OBSERVATION_TIME_INVALID'; end if;
 if p_source_url is null or p_source_url !~ ('^https://' || pg_catalog.replace(v_host,'.','[.]') || '([/?#]|$)')
    or p_type not in ('mailto','visible_email') or p_type is null or jsonb_typeof(p_facts) is distinct from 'object'
    or p_facts <> jsonb_build_object('value', v_email) or v_email is null then
   raise exception 'CONTACT_OBSERVATION_FACTS_INVALID';
 end if;
 -- PostgreSQL's jsonb text representation is canonical for this SQL contract.
 -- The digest is an integrity/idempotency key, not authentication.
 v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(jsonb_build_array('contact-observation-sql-v1',p_workspace_id,p_domain_id,
   p_opportunity_id,p_contact_id,p_source_task_id,session_user,p_source_url,p_type,p_facts,p_collected_at)::text,'UTF8')), 'hex');
 insert into public.backlink_contact_observations(workspace_id,domain_id,opportunity_id,contact_id,source_task_id,
   producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
 values(p_workspace_id,p_domain_id,p_opportunity_id,p_contact_id,p_source_task_id,session_user,
   p_source_url,p_type,p_facts,'contact-observation-sql-v1',p_collected_at,v_hash)
 on conflict (workspace_id,source_task_id,fingerprint) do nothing returning id into v_id;
 if v_id is null then
   select id into v_id from public.backlink_contact_observations where workspace_id=p_workspace_id
      and source_task_id=p_source_task_id and fingerprint=v_hash;
 end if;
 return v_id;
end; $$;
revoke all on function public.record_backlink_contact_observation(uuid,uuid,uuid,uuid,uuid,text,text,jsonb,timestamptz)
 from public, anon, authenticated, service_role;
do $$ begin
 if exists (select 1 from pg_catalog.pg_roles where rolname='norixo_contact_observation_producer' and rolcanlogin and not rolsuper and not rolbypassrls) then
   grant usage on schema public to norixo_contact_observation_producer;
   grant execute on function public.record_backlink_contact_observation(uuid,uuid,uuid,uuid,uuid,text,text,jsonb,timestamptz) to norixo_contact_observation_producer;
 end if;
end $$;
commit;
