begin;
-- AUTO-CONTACT-ORCHESTRATOR-01 (local, additive). Orchestration support for the automatic contact selection.
--
-- Nothing here decides a contact: the only writer of a decision stays record_authoritative_backlink_auto_contact_decision (R3-C2).
-- This migration adds, for the dedicated login norixo_auto_contact_selection_writer only:
--   1. list_backlink_auto_contact_selection_candidates: completed multi-candidate resolution sources still undecided, due for an attempt;
--   2. record_backlink_auto_contact_selection_attempt: the bounded, server-side retry schedule of a source (no client-chosen delay);
--   3. list_backlink_auto_contact_decisions_for_resume / prepare_backlink_auto_contact_decision_resume: the persisted AUTO_SELECTED
--      decisions still to bridge into the contact-validation path, re-validated against the CURRENT facts (scope, contact, evidence).
-- Schedule (server-side constants):
--   created / replayed / SOURCE_ALREADY_DECIDED -> 'decided' (never attempted again; the effective decision is reported)
--   NOT_SELECTED + BLOCKED, IDEMPOTENCY_CONFLICT -> 'blocked' (terminal for automation; the human path is unchanged)
--   NOT_SELECTED + DEFERRED -> retry after 24 h (no hand-off to a human queue: ORCHESTRATOR-02, product decision)
--   PRECONDITION_FAILED -> retry after min(60 s * 2^(n-1), 1 h), never terminal
--   ('exhausted' stays an accepted value for compatibility but is no longer produced)
--   LOCK_TIMEOUT / RETRY_LATER (contention) -> retry after min(60 s * 2^(n-1), 1 h); NEVER terminal
-- A source is attempted at most once per listing (one row per source), never before next_attempt_at: no immediate retry loop.

create table public.backlink_auto_contact_selection_attempts (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  source_resolution_task_id uuid not null references public.automation_tasks(id) on delete cascade,
  attempt_count integer not null check (attempt_count >= 1),
  category text not null check (category in ('decided','blocked','deferred','precondition','contention')),
  consecutive_count integer not null check (consecutive_count >= 1),
  last_disposition text not null check (last_disposition in ('created','replayed','NOT_SELECTED','PRECONDITION_FAILED','LOCK_TIMEOUT','RETRY_LATER','SOURCE_ALREADY_DECIDED','IDEMPOTENCY_CONFLICT')),
  last_outcome text check (last_outcome is null or last_outcome in ('AUTO_SELECTED','DEFERRED','BLOCKED')),
  last_reason_codes jsonb not null check (jsonb_typeof(last_reason_codes) = 'array'),
  state text not null check (state in ('decided','retry_scheduled','blocked','exhausted')),
  next_attempt_at timestamptz,
  updated_at timestamptz not null,
  primary key (workspace_id, source_resolution_task_id),
  check ((state = 'retry_scheduled') = (next_attempt_at is not null))
);
alter table public.backlink_auto_contact_selection_attempts enable row level security;
revoke all on public.backlink_auto_contact_selection_attempts from public, anon, authenticated, service_role;

create function public._backlink_auto_contact_orchestration_enabled(p_workspace uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.automation_workspace_controls c where c.workspace_id = p_workspace
    and c.backlinks_enabled is true and c.backlink_autonomy_enabled is true and c.disabled_reason is null)
$$;
revoke all on function public._backlink_auto_contact_orchestration_enabled(uuid) from public, anon, authenticated, service_role;

create function public.list_backlink_auto_contact_selection_candidates(p_workspace uuid, p_limit integer)
returns table(source_resolution_task_id uuid, source_autonomy_run_id uuid, candidate_count integer)
language plpgsql stable security definer set search_path = '' as $$
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if p_workspace is null or p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT'; end if;
  if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
  return query
    select t.id, t.run_id, c.n::integer
    from public.automation_tasks t
    join public.automation_runs r on r.id = t.run_id and r.workspace_id = t.workspace_id and r.system = 'backlinks' and r.run_kind = 'backlinks.autonomy' and r.status = 'completed'
    cross join lateral (
      select count(distinct v) as n from (
        select jsonb_array_elements_text(case when jsonb_typeof(t.output->'createdContactIds') = 'array' then t.output->'createdContactIds' else '[]'::jsonb end)
        union all
        select jsonb_array_elements_text(case when jsonb_typeof(t.output->'existingContactIds') = 'array' then t.output->'existingContactIds' else '[]'::jsonb end)
      ) x(v)
    ) c
    left join public.backlink_auto_contact_selection_attempts s on s.workspace_id = t.workspace_id and s.source_resolution_task_id = t.id
    where t.workspace_id = p_workspace and t.system = 'backlinks' and t.task_kind = 'backlinks.contact_resolution' and t.status = 'completed'
      and c.n >= 2
      and not exists (select 1 from public.backlink_contact_selection_decisions h where h.workspace_id = t.workspace_id and h.source_resolution_task_id = t.id)
      and not exists (select 1 from public.backlink_auto_contact_decisions a where a.workspace_id = t.workspace_id and a.source_resolution_task_id = t.id and a.outcome = 'AUTO_SELECTED')
      and (s.source_resolution_task_id is null or (s.state = 'retry_scheduled' and s.next_attempt_at <= pg_catalog.clock_timestamp()))
    order by s.next_attempt_at asc nulls first, t.id asc
    limit p_limit;
end $$;

create function public.record_backlink_auto_contact_selection_attempt(
  p_workspace uuid, p_task uuid, p_disposition text, p_outcome text, p_reason_codes jsonb
) returns table(state text, next_attempt_at timestamptz, attempt_count integer, effective_decision_kind text, effective_decision_id uuid)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_prev public.backlink_auto_contact_selection_attempts%rowtype;
  v_cat text; v_state text; v_next timestamptz; v_consec integer; v_count integer;
  v_human uuid; v_auto uuid;
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if p_workspace is null or p_task is null or p_disposition is null or p_reason_codes is null or jsonb_typeof(p_reason_codes) <> 'array'
     or (p_outcome is not null and p_outcome not in ('AUTO_SELECTED','DEFERRED','BLOCKED')) then
    raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT';
  end if;
  if not exists (select 1 from public.automation_tasks t where t.id = p_task and t.workspace_id = p_workspace and t.system = 'backlinks' and t.task_kind = 'backlinks.contact_resolution') then
    raise exception 'AUTO_CONTACT_ORCHESTRATION_SCOPE_INVALID';
  end if;
  -- serialised with the writer and the human RPC on the same source
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:attempt:' || p_workspace::text || ':' || p_task::text, 0));
  select h.id into v_human from public.backlink_contact_selection_decisions h where h.workspace_id = p_workspace and h.source_resolution_task_id = p_task;
  select a.id into v_auto from public.backlink_auto_contact_decisions a where a.workspace_id = p_workspace and a.source_resolution_task_id = p_task and a.outcome = 'AUTO_SELECTED';

  v_cat := case
    when p_disposition in ('created','replayed','SOURCE_ALREADY_DECIDED') then 'decided'
    when p_disposition = 'IDEMPOTENCY_CONFLICT' or (p_disposition = 'NOT_SELECTED' and p_outcome = 'BLOCKED') then 'blocked'
    when p_disposition = 'NOT_SELECTED' and p_outcome = 'DEFERRED' then 'deferred'
    when p_disposition = 'PRECONDITION_FAILED' then 'precondition'
    when p_disposition in ('LOCK_TIMEOUT','RETRY_LATER') then 'contention'
    else null end;
  if v_cat is null then raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT'; end if;
  -- a reported decision must exist; a reported non-decision must not contradict one (the caller cannot close a source by lying)
  if v_cat = 'decided' and v_human is null and v_auto is null then raise exception 'AUTO_CONTACT_ORCHESTRATION_DECISION_MISSING'; end if;
  if v_cat <> 'decided' and (v_human is not null or v_auto is not null) then v_cat := 'decided'; end if;

  select * into v_prev from public.backlink_auto_contact_selection_attempts s where s.workspace_id = p_workspace and s.source_resolution_task_id = p_task for update;
  v_count := coalesce(v_prev.attempt_count, 0) + 1;
  v_consec := case when v_prev.category = v_cat then v_prev.consecutive_count + 1 else 1 end;
  v_state := case v_cat
    when 'decided' then 'decided'
    when 'blocked' then 'blocked'
    else 'retry_scheduled' end;
  v_next := case when v_state <> 'retry_scheduled' then null
    when v_cat = 'deferred' then v_now + interval '24 hours'
    else v_now + pg_catalog.make_interval(secs => least(60 * power(2, least(v_consec, 7) - 1), 3600)) end;

  insert into public.backlink_auto_contact_selection_attempts as s (workspace_id, source_resolution_task_id, attempt_count, category, consecutive_count,
      last_disposition, last_outcome, last_reason_codes, state, next_attempt_at, updated_at)
    values (p_workspace, p_task, v_count, v_cat, v_consec, p_disposition, p_outcome, p_reason_codes, v_state, v_next, v_now)
  on conflict (workspace_id, source_resolution_task_id) do update set attempt_count = excluded.attempt_count, category = excluded.category,
      consecutive_count = excluded.consecutive_count, last_disposition = excluded.last_disposition, last_outcome = excluded.last_outcome,
      last_reason_codes = excluded.last_reason_codes, state = excluded.state, next_attempt_at = excluded.next_attempt_at, updated_at = excluded.updated_at;
  return query select v_state, v_next, v_count,
    case when v_human is not null then 'human' when v_auto is not null then 'automatic' else null end,
    coalesce(v_human, v_auto);
end $$;

create function public.list_backlink_auto_contact_decisions_for_resume(p_workspace uuid, p_limit integer)
returns table(decision_id uuid)
language plpgsql stable security definer set search_path = '' as $$
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if p_workspace is null or p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT'; end if;
  if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
  return query
    select d.id from public.backlink_auto_contact_decisions d
    where d.workspace_id = p_workspace and d.outcome = 'AUTO_SELECTED'
      and not exists (select 1 from public.automation_runs r join public.automation_tasks k on k.run_id = r.id and k.workspace_id = r.workspace_id
        where r.workspace_id = d.workspace_id and r.system = 'backlinks' and r.run_kind = 'backlinks.autonomy'
          and r.idempotency_key = 'backlinks-autonomy:auto-contact-selection-resume:' || d.id::text and k.task_kind = 'backlinks.contact_validation')
    order by d.created_at asc, d.id asc
    limit p_limit;
end $$;

-- Re-validates a persisted automatic decision against the CURRENT facts before it may enter the contact-validation path.
create function public.prepare_backlink_auto_contact_decision_resume(p_workspace uuid, p_decision uuid)
returns table(status text, reason_codes jsonb, source_autonomy_run_id uuid, source_resolution_task_id uuid, promotion_application_id uuid,
  domain_id uuid, opportunity_id uuid, selected_contact_id uuid)
language plpgsql stable security definer set search_path = '' as $$
declare
  d public.backlink_auto_contact_decisions%rowtype;
  t public.automation_tasks%rowtype;
  a public.backlink_promotion_applications%rowtype;
  v_domain uuid; v_eval jsonb;
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if p_workspace is null or p_decision is null then raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT'; end if;
  select * into d from public.backlink_auto_contact_decisions x where x.id = p_decision and x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED';
  if not found then return query select 'REFUSED'::text, '["DECISION_NOT_FOUND"]'::jsonb, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid; return; end if;
  if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then
    return query select 'REFUSED'::text, '["WORKSPACE_AUTONOMY_DISABLED"]'::jsonb, null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid; return;
  end if;
  if exists (select 1 from public.backlink_contact_selection_decisions h where h.workspace_id = p_workspace and h.source_resolution_task_id = d.source_resolution_task_id) then
    return query select 'REFUSED'::text, '["HUMAN_DECISION_EXISTS"]'::jsonb, null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid; return;
  end if;
  select * into t from public.automation_tasks x where x.id = d.source_resolution_task_id and x.workspace_id = p_workspace
    and x.system = 'backlinks' and x.task_kind = 'backlinks.contact_resolution' and x.status = 'completed';
  select * into a from public.backlink_promotion_applications x where x.id = d.promotion_application_id and x.workspace_id = p_workspace;
  v_domain := case when t.input->>'domainId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (t.input->>'domainId')::uuid end;
  if t.id is null or a.id is null or v_domain is null
     or t.input->>'opportunityId' is distinct from d.opportunity_id::text
     or t.input->>'promotionApplicationId' is distinct from d.promotion_application_id::text
     or a.opportunity_id is distinct from d.opportunity_id or a.domain_id is distinct from v_domain
     or not exists (select 1 from public.backlink_opportunities o where o.id = d.opportunity_id and o.workspace_id = p_workspace and o.domain_id = v_domain)
     or not exists (select 1 from public.automation_runs r where r.id = t.run_id and r.workspace_id = p_workspace and r.system = 'backlinks' and r.run_kind = 'backlinks.autonomy') then
    return query select 'REFUSED'::text, '["SOURCE_SCOPE_INVALID"]'::jsonb, null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid; return;
  end if;
  if not exists (select 1 from public.backlink_contacts c where c.id = d.selected_contact_id and c.workspace_id = p_workspace and c.domain_id = v_domain) then
    return query select 'REFUSED'::text, '["SELECTED_CONTACT_SCOPE_INVALID"]'::jsonb, null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid; return;
  end if;
  -- the authoritative evaluator, on the current facts and the current time: exclusions (suppression, opposition, archival,
  -- solicitation, attempts) and evidence freshness are re-proved; the persisted contact must still be the one PostgreSQL selects
  v_eval := public._backlink_contact_selection_evaluate_internal(p_workspace, d.source_resolution_task_id, pg_catalog.clock_timestamp());
  if v_eval->>'outcome' is distinct from 'AUTO_SELECTED' or v_eval->>'selectedContactId' is distinct from d.selected_contact_id::text then
    return query select 'REFUSED'::text,
      jsonb_build_array('REVALIDATION_FAILED', coalesce(v_eval->>'outcome', 'NONE')) || coalesce(v_eval->'reasonCodes', '[]'::jsonb),
      null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid; return;
  end if;
  return query select 'READY'::text, '[]'::jsonb, t.run_id, t.id, d.promotion_application_id, v_domain, d.opportunity_id, d.selected_contact_id;
end $$;

revoke all on function public.list_backlink_auto_contact_selection_candidates(uuid,integer) from public, anon, authenticated, service_role;
revoke all on function public.record_backlink_auto_contact_selection_attempt(uuid,uuid,text,text,jsonb) from public, anon, authenticated, service_role;
revoke all on function public.list_backlink_auto_contact_decisions_for_resume(uuid,integer) from public, anon, authenticated, service_role;
revoke all on function public.prepare_backlink_auto_contact_decision_resume(uuid,uuid) from public, anon, authenticated, service_role;
do $$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_auto_contact_selection_writer' and rolcanlogin and not rolsuper and not rolbypassrls) then
    grant usage on schema public to norixo_auto_contact_selection_writer;
    grant execute on function public.list_backlink_auto_contact_selection_candidates(uuid,integer) to norixo_auto_contact_selection_writer;
    grant execute on function public.record_backlink_auto_contact_selection_attempt(uuid,uuid,text,text,jsonb) to norixo_auto_contact_selection_writer;
    grant execute on function public.list_backlink_auto_contact_decisions_for_resume(uuid,integer) to norixo_auto_contact_selection_writer;
    grant execute on function public.prepare_backlink_auto_contact_decision_resume(uuid,uuid) to norixo_auto_contact_selection_writer;
  end if;
end $$;
commit;
