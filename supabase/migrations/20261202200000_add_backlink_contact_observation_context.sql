-- Extracted context is asserted by the dedicated producer; it is not independent proof of the fetch.
begin;
create table public.backlink_contact_observation_context (
 observation_id uuid primary key references public.backlink_contact_observations(id),
 role_title text not null check (length(btrim(role_title)) between 1 and 200),
 context_text text not null check (length(btrim(context_text)) between 1 and 2000),
 extractor_version text not null check (extractor_version='contact-resolution-selection-v1'),
 content_fingerprint text not null check (content_fingerprint ~ '^[a-f0-9]{64}$'),
 recorded_at timestamptz not null default pg_catalog.clock_timestamp(),
 context_fingerprint text not null check (context_fingerprint ~ '^[a-f0-9]{64}$')
);
alter table public.backlink_contact_observation_context enable row level security;
revoke all on public.backlink_contact_observation_context from public,anon,authenticated,service_role;
create trigger backlink_contact_observation_context_immutable before update or delete on public.backlink_contact_observation_context for each row execute function public.reject_backlink_contact_observation_mutation();
create function public.record_backlink_contact_observation_context(
 p_workspace uuid,p_domain uuid,p_opportunity uuid,p_contact uuid,p_task uuid,p_url text,p_type text,p_email text,p_observed_at timestamptz,
 p_role text,p_context text,p_extractor text,p_content_hash text
) returns uuid language plpgsql security definer set search_path='' as $$
declare v_id uuid; v_hash text; v_existing text;
begin
 if session_user <> 'norixo_contact_observation_producer' then raise exception 'CONTACT_OBSERVATION_PRODUCER_FORBIDDEN'; end if;
 if p_role is null or length(btrim(p_role)) not between 1 and 200 or p_context is null or length(btrim(p_context)) not between 1 and 2000
   or p_extractor is distinct from 'contact-resolution-selection-v1' or p_content_hash is null or p_content_hash !~ '^[a-f0-9]{64}$'
   or position(p_email in p_context)=0 or position(p_role in p_context)=0 then raise exception 'CONTACT_OBSERVATION_CONTEXT_INVALID'; end if;
 v_id := public.record_backlink_contact_observation(p_workspace,p_domain,p_opportunity,p_contact,p_task,p_url,p_type,jsonb_build_object('value',p_email),p_observed_at);
 v_hash := encode(sha256(convert_to(jsonb_build_array(v_id,p_role,p_context,p_extractor,p_content_hash)::text,'UTF8')),'hex');
 insert into public.backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
 values(v_id,p_role,p_context,p_extractor,p_content_hash,v_hash) on conflict(observation_id) do nothing;
 select context_fingerprint into v_existing from public.backlink_contact_observation_context where observation_id=v_id;
 if v_existing is distinct from v_hash then raise exception 'CONTACT_OBSERVATION_CONTEXT_CONFLICT'; end if;
 return v_id;
end $$;
create function public.read_backlink_contact_observation_context(p_workspace uuid,p_observation uuid)
 returns jsonb language plpgsql security definer set search_path='' as $$
declare v_result jsonb;
begin
 if session_user <> 'norixo_contact_observation_producer' then raise exception 'CONTACT_OBSERVATION_PRODUCER_FORBIDDEN'; end if;
 select jsonb_build_object('id',o.id,'workspaceId',o.workspace_id,'domainId',o.domain_id,'opportunityId',o.opportunity_id,
 'contactId',o.contact_id,'sourceTaskId',o.source_task_id,'sourceUrl',o.source_url,'kind',o.observation_type,
 'email',o.facts->>'value','observedAt',o.collected_at,'roleTitle',c.role_title,'context',c.context_text,
 'extractorVersion',c.extractor_version,'contentFingerprint',c.content_fingerprint,'recordedAt',c.recorded_at,
 'fingerprint',c.context_fingerprint) into v_result
 from public.backlink_contact_observations o join public.backlink_contact_observation_context c on c.observation_id=o.id
 where o.workspace_id=p_workspace and o.id=p_observation;
 return v_result;
end $$;
revoke all on function public.record_backlink_contact_observation_context(uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,text,text,text,text),public.read_backlink_contact_observation_context(uuid,uuid) from public,anon,authenticated,service_role;
do $$ begin
 if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_contact_observation_producer' and rolcanlogin and not rolsuper and not rolbypassrls) then
  grant execute on function public.record_backlink_contact_observation_context(uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,text,text,text,text),public.read_backlink_contact_observation_context(uuid,uuid) to norixo_contact_observation_producer;
 end if;
end $$;
commit;
