-- Inert proposed decisions only. No downstream reservation or execution.
begin;
create table public.backlink_auto_contact_decisions (
 id uuid primary key default pg_catalog.gen_random_uuid(),
 workspace_id uuid not null references public.workspaces(id),
 promotion_application_id uuid not null references public.backlink_promotion_applications(id),
 opportunity_id uuid not null references public.backlink_opportunities(id),
 source_resolution_task_id uuid not null references public.automation_tasks(id),
 selected_contact_id uuid references public.backlink_contacts(id),
 outcome text not null check (outcome in ('AUTO_SELECTED','DEFERRED','BLOCKED')),
 policy_version text not null,
 score integer check (score between 0 and 100),
 reasons jsonb not null check (jsonb_typeof(reasons)='array'),
 observation_ids uuid[] not null,
 facts_fingerprint text not null check (facts_fingerprint ~ '^[a-f0-9]{64}$'),
 producer text not null,
 idempotency_key text not null,
 created_at timestamptz not null default pg_catalog.clock_timestamp(),
 check ((outcome='AUTO_SELECTED' and selected_contact_id is not null and score is not null)
   or (outcome<>'AUTO_SELECTED' and selected_contact_id is null)),
 unique(workspace_id,idempotency_key)
);
create unique index backlink_auto_contact_one_selected on public.backlink_auto_contact_decisions(workspace_id,source_resolution_task_id) where outcome='AUTO_SELECTED';
create table public.backlink_auto_contact_decision_events (
 id uuid primary key default pg_catalog.gen_random_uuid(),
 decision_id uuid not null references public.backlink_auto_contact_decisions(id),
 workspace_id uuid not null references public.workspaces(id),
 event_type text not null check(event_type='RECORDED'),
 producer text not null,
 created_at timestamptz not null default pg_catalog.clock_timestamp()
);
-- A business refusal is returned as data, allowing the caller to COMMIT its audit.
-- Authentication failures and technical errors still raise and do not persist here.
create table public.backlink_auto_contact_decision_refusals (
 id uuid primary key default pg_catalog.gen_random_uuid(),
 workspace_id uuid not null references public.workspaces(id),
 source_resolution_task_id uuid not null references public.automation_tasks(id),
 reason text not null check (reason in ('SOURCE_ALREADY_DECIDED','IDEMPOTENCY_CONFLICT')),
 producer text not null,
 created_at timestamptz not null default pg_catalog.clock_timestamp()
);
alter table public.backlink_auto_contact_decision_refusals enable row level security;
revoke all on public.backlink_auto_contact_decision_refusals from public,anon,authenticated,service_role;
alter table public.backlink_auto_contact_decisions enable row level security;
alter table public.backlink_auto_contact_decision_events enable row level security;
revoke all on public.backlink_auto_contact_decisions, public.backlink_auto_contact_decision_events from public,anon,authenticated,service_role;
create function public.reject_backlink_auto_decision_mutation() returns trigger language plpgsql set search_path='' as $$
begin raise exception 'AUTO_CONTACT_DECISION_IMMUTABLE'; end $$;
revoke all on function public.reject_backlink_auto_decision_mutation() from public,anon,authenticated,service_role;
create trigger auto_contact_decision_immutable before update or delete on public.backlink_auto_contact_decisions for each row execute function public.reject_backlink_auto_decision_mutation();
create trigger auto_contact_refusal_immutable before update or delete on public.backlink_auto_contact_decision_refusals for each row execute function public.reject_backlink_auto_decision_mutation();
create trigger auto_contact_event_immutable before update or delete on public.backlink_auto_contact_decision_events for each row execute function public.reject_backlink_auto_decision_mutation();

-- The human RPC already holds its idempotency lock then this source lock.
create function public.guard_human_contact_decision_against_auto() returns trigger language plpgsql security definer set search_path='' as $$
begin
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || new.workspace_id::text || ':' || new.source_resolution_task_id::text,0));
 if exists(select 1 from public.backlink_auto_contact_decisions a where a.workspace_id=new.workspace_id and a.source_resolution_task_id=new.source_resolution_task_id and a.outcome='AUTO_SELECTED') then
   raise exception 'AUTO_CONTACT_SELECTION_ALREADY_DECIDED';
 end if;
 return new;
end $$;
revoke all on function public.guard_human_contact_decision_against_auto() from public,anon,authenticated,service_role;
create trigger guard_human_contact_decision_against_auto before insert on public.backlink_contact_selection_decisions for each row execute function public.guard_human_contact_decision_against_auto();

create function public.record_backlink_auto_contact_decision(
 p_workspace uuid,p_promotion uuid,p_opportunity uuid,p_task uuid,p_contact uuid,p_outcome text,
 p_policy text,p_score integer,p_reasons jsonb,p_observations uuid[],p_fingerprint text,p_key text
) returns table(decision_id uuid,disposition text) language plpgsql security definer set search_path='' as $$
declare v_existing public.backlink_auto_contact_decisions%rowtype; v_id uuid; v_payload text;
begin
 if session_user <> 'norixo_auto_contact_decision_producer' then raise exception 'AUTO_CONTACT_PRODUCER_FORBIDDEN'; end if;
 if p_workspace is null or p_promotion is null or p_opportunity is null or p_task is null or
    p_outcome not in ('AUTO_SELECTED','DEFERRED','BLOCKED') or p_outcome is null or p_policy <> 'auto-contact-selection-v1' or
    p_key is null or length(p_key) not between 16 and 255 or p_key <> btrim(p_key) or
    p_fingerprint is null or p_fingerprint !~ '^[a-f0-9]{64}$' or
    p_reasons is null or jsonb_typeof(p_reasons)<>'array' or p_observations is null or
    (p_outcome='AUTO_SELECTED' and (p_contact is null or p_score is null or p_score<85 or cardinality(p_observations)=0)) or
    (p_outcome<>'AUTO_SELECTED' and p_contact is not null) then raise exception 'AUTO_CONTACT_INVALID_INPUT'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:idempotency:' || p_workspace::text || ':' || p_key,0));
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || p_workspace::text || ':' || p_task::text,0));
 select * into v_existing from public.backlink_auto_contact_decisions where workspace_id=p_workspace and idempotency_key=p_key;
 if found then
   if (v_existing.promotion_application_id,v_existing.opportunity_id,v_existing.source_resolution_task_id,v_existing.selected_contact_id,v_existing.outcome,v_existing.policy_version,v_existing.score,v_existing.reasons,v_existing.observation_ids,v_existing.facts_fingerprint)
      is not distinct from (p_promotion,p_opportunity,p_task,p_contact,p_outcome,p_policy,p_score,p_reasons,p_observations,p_fingerprint) then
     return query select v_existing.id,'replayed'::text; return;
   end if;
   insert into public.backlink_auto_contact_decision_refusals(workspace_id,source_resolution_task_id,reason,producer) values(p_workspace,p_task,'IDEMPOTENCY_CONFLICT',session_user);
   return query select null::uuid,'IDEMPOTENCY_CONFLICT'::text; return;
 end if;
 if exists(select 1 from public.backlink_contact_selection_decisions h where h.workspace_id=p_workspace and h.source_resolution_task_id=p_task) or
    exists(select 1 from public.backlink_auto_contact_decisions a where a.workspace_id=p_workspace and a.source_resolution_task_id=p_task and a.outcome='AUTO_SELECTED') then
   insert into public.backlink_auto_contact_decision_refusals(workspace_id,source_resolution_task_id,reason,producer) values(p_workspace,p_task,'SOURCE_ALREADY_DECIDED',session_user);
   return query select null::uuid,'SOURCE_ALREADY_DECIDED'::text; return;
 end if;
 if not exists(select 1 from public.automation_tasks t join public.automation_runs r on r.id=t.run_id and r.workspace_id=t.workspace_id
   join public.backlink_promotion_applications a on a.id=p_promotion and a.workspace_id=t.workspace_id
   where t.id=p_task and t.workspace_id=p_workspace and t.system='backlinks' and t.task_kind='backlinks.contact_resolution' and t.status='completed'
   and r.system='backlinks' and r.run_kind='backlinks.autonomy' and r.status='completed'
   and a.opportunity_id=p_opportunity and t.input->>'promotionApplicationId'=p_promotion::text
   and t.input->>'opportunityId'=p_opportunity::text and t.input->>'domainId'=a.domain_id::text) then raise exception 'AUTO_CONTACT_SCOPE_INVALID'; end if;
 if p_outcome='AUTO_SELECTED' and not exists(select 1 from public.automation_tasks t join public.backlink_contacts c on c.id=p_contact and c.workspace_id=t.workspace_id
   where t.id=p_task and (t.output->'createdContactIds' @> jsonb_build_array(p_contact::text) or t.output->'existingContactIds' @> jsonb_build_array(p_contact::text))
   and c.domain_id::text=t.input->>'domainId' and c.archived_at is null and c.do_not_contact_at is null and c.contact_status not in ('archived','do_not_contact')) then raise exception 'AUTO_CONTACT_CANDIDATE_INVALID'; end if;
 if exists(select 1 from unnest(p_observations) x(id) where not exists(select 1 from public.backlink_contact_observations o where o.id=x.id and o.workspace_id=p_workspace and o.opportunity_id=p_opportunity and o.source_task_id=p_task and (p_contact is null or o.contact_id=p_contact))) then raise exception 'AUTO_CONTACT_OBSERVATION_INVALID'; end if;
 insert into public.backlink_auto_contact_decisions(workspace_id,promotion_application_id,opportunity_id,source_resolution_task_id,selected_contact_id,outcome,policy_version,score,reasons,observation_ids,facts_fingerprint,producer,idempotency_key)
 values(p_workspace,p_promotion,p_opportunity,p_task,p_contact,p_outcome,p_policy,p_score,p_reasons,p_observations,p_fingerprint,session_user,p_key) returning id into v_id;
 insert into public.backlink_auto_contact_decision_events(decision_id,workspace_id,event_type,producer) values(v_id,p_workspace,'RECORDED',session_user);
 return query select v_id,'created'::text;
end $$;
revoke all on function public.record_backlink_auto_contact_decision(uuid,uuid,uuid,uuid,uuid,text,text,integer,jsonb,uuid[],text,text) from public,anon,authenticated,service_role;
do $$ begin
 if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_auto_contact_decision_producer' and rolcanlogin and not rolsuper and not rolbypassrls) then
  grant usage on schema public to norixo_auto_contact_decision_producer;
  grant execute on function public.record_backlink_auto_contact_decision(uuid,uuid,uuid,uuid,uuid,text,text,integer,jsonb,uuid[],text,text) to norixo_auto_contact_decision_producer;
 end if;
end $$;
commit;
