begin;
-- AUTO-CONTACT-ORCHESTRATOR-02 (local, additive). Durable, fair and idempotent lifecycle of the automatic decision resumes.
--
-- Problem solved: list_backlink_auto_contact_decisions_for_resume (ORCHESTRATOR-01) re-lists every AUTO_SELECTED decision without a
-- contact-validation task, so durably refused decisions could fill the per-workspace limit forever and starve the next ones.
--
-- One lifecycle row per decision (the immutable decisions are never modified):
--   pending               resume authorised; while next_attempt_at is in the future it is an in-flight lease (5 min) taken by begin
--   retry_scheduled       temporary refusal; listed again only once next_attempt_at is due
--   resumed               TERMINAL: run + contact-validation task verified in the database by complete_...
--   refused               TERMINAL for automation: demonstrated scope inconsistency, or a human decision owns the source
--   alternative_required  TERMINAL for THIS decision: the selected contact is no longer usable (archived, opposed, suppressed,
--                         already solicited, address changed, evidence expired, selection no longer authoritative). The opportunity
--                         is NOT abandoned: this is the input state of the future ALTERNATIVE-CONTACT-01 (not implemented here).
-- Temporary refusals (never terminal): LOCK_TIMEOUT, RETRY_LATER, WORKSPACE_AUTONOMY_DISABLED, CANONICAL_READ_FAILED,
-- CANONICAL_SNAPSHOT_INVALID when no cause is attributable to the selected contact, RESUME_CHAIN_ERROR.
-- Retry delay (unchanged policy): min(60 s * 2^(n-1), 1 h), n = consecutive temporary refusals. In-flight lease: 5 min.
-- Terminal rows cannot change state (trigger); every transition is appended to an immutable event history.

create table public.backlink_auto_contact_decision_resumes (
  decision_id uuid primary key references public.backlink_auto_contact_decisions(id),
  workspace_id uuid not null references public.workspaces(id),
  source_resolution_task_id uuid not null references public.automation_tasks(id),
  state text not null check (state in ('pending','retry_scheduled','resumed','refused','alternative_required')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  consecutive_temporary_count integer not null default 0 check (consecutive_temporary_count >= 0),
  last_reason_codes jsonb not null default '[]'::jsonb check (jsonb_typeof(last_reason_codes) = 'array'),
  last_attempt_at timestamptz,
  next_attempt_at timestamptz,
  resume_run_id uuid references public.automation_runs(id),
  resume_task_id uuid references public.automation_tasks(id),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  resumed_at timestamptz,
  terminal_at timestamptz,
  check ((state = 'retry_scheduled') <= (next_attempt_at is not null)),
  check ((state = 'resumed') = (resume_run_id is not null and resume_task_id is not null and resumed_at is not null)),
  check ((state in ('resumed','refused','alternative_required')) = (terminal_at is not null)),
  check (state not in ('resumed','refused','alternative_required') or next_attempt_at is null)
);
create index backlink_auto_contact_decision_resumes_queue_idx on public.backlink_auto_contact_decision_resumes (workspace_id, state, next_attempt_at);

create table public.backlink_auto_contact_decision_resume_events (
  id bigint generated always as identity primary key,
  decision_id uuid not null references public.backlink_auto_contact_decisions(id),
  workspace_id uuid not null references public.workspaces(id),
  from_state text,
  to_state text not null,
  reason_codes jsonb not null check (jsonb_typeof(reason_codes) = 'array'),
  resume_run_id uuid,
  resume_task_id uuid,
  producer text not null,
  created_at timestamptz not null default pg_catalog.clock_timestamp()
);

create function public._guard_backlink_auto_contact_decision_resume() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'AUTO_CONTACT_RESUME_HISTORY_IMMUTABLE'; end if;
  if tg_table_name = 'backlink_auto_contact_decision_resume_events' then raise exception 'AUTO_CONTACT_RESUME_HISTORY_IMMUTABLE'; end if;
  if old.state in ('resumed','refused','alternative_required') then raise exception 'AUTO_CONTACT_RESUME_TERMINAL'; end if;
  if new.decision_id <> old.decision_id or new.workspace_id <> old.workspace_id or new.source_resolution_task_id <> old.source_resolution_task_id then
    raise exception 'AUTO_CONTACT_RESUME_IDENTITY_IMMUTABLE';
  end if;
  return new;
end $$;
create trigger trg_backlink_auto_contact_decision_resumes_guard before update or delete on public.backlink_auto_contact_decision_resumes
  for each row execute function public._guard_backlink_auto_contact_decision_resume();
create trigger trg_backlink_auto_contact_decision_resume_events_guard before update or delete on public.backlink_auto_contact_decision_resume_events
  for each row execute function public._guard_backlink_auto_contact_decision_resume();

alter table public.backlink_auto_contact_decision_resumes enable row level security;
alter table public.backlink_auto_contact_decision_resume_events enable row level security;
revoke all on public.backlink_auto_contact_decision_resumes, public.backlink_auto_contact_decision_resume_events from public, anon, authenticated, service_role;
revoke all on function public._guard_backlink_auto_contact_decision_resume() from public, anon, authenticated, service_role;

-- single state-transition point (internal): updates the row and appends the event
create function public._backlink_auto_contact_resume_transition(
  p_decision uuid, p_state text, p_reasons jsonb, p_next timestamptz, p_attempted boolean, p_temporary boolean,
  p_run uuid default null, p_task uuid default null
) returns public.backlink_auto_contact_decision_resumes
language plpgsql volatile security definer set search_path = '' as $$
declare r public.backlink_auto_contact_decision_resumes%rowtype; v_now timestamptz := pg_catalog.clock_timestamp(); v_from text;
begin
  select x.state into v_from from public.backlink_auto_contact_decision_resumes x where x.decision_id = p_decision;
  update public.backlink_auto_contact_decision_resumes x set
      state = p_state,
      attempt_count = x.attempt_count + case when p_attempted then 1 else 0 end,
      consecutive_temporary_count = case when p_temporary then x.consecutive_temporary_count + 1 else 0 end,
      last_reason_codes = p_reasons,
      last_attempt_at = case when p_attempted then v_now else x.last_attempt_at end,
      next_attempt_at = p_next,
      resume_run_id = coalesce(p_run, x.resume_run_id),
      resume_task_id = coalesce(p_task, x.resume_task_id),
      updated_at = v_now,
      resumed_at = case when p_state = 'resumed' then v_now else x.resumed_at end,
      terminal_at = case when p_state in ('resumed','refused','alternative_required') then v_now else null end
    where x.decision_id = p_decision
    returning x.* into r;
  insert into public.backlink_auto_contact_decision_resume_events(decision_id, workspace_id, from_state, to_state, reason_codes, resume_run_id, resume_task_id, producer)
    values (p_decision, r.workspace_id, v_from, p_state, p_reasons, r.resume_run_id, r.resume_task_id, session_user);
  return r;
end $$;
revoke all on function public._backlink_auto_contact_resume_transition(uuid,text,jsonb,timestamptz,boolean,boolean,uuid,uuid) from public, anon, authenticated, service_role;

create function public._backlink_auto_contact_resume_backoff(p_consecutive integer) returns interval
language sql immutable set search_path = '' as $$
  select pg_catalog.make_interval(secs => least(60 * power(2, least(greatest(p_consecutive, 1), 7) - 1), 3600))
$$;
revoke all on function public._backlink_auto_contact_resume_backoff(integer) from public, anon, authenticated, service_role;

-- Fair queue: only non-terminal resumes that are due; terminal and already-resumed decisions never occupy the per-workspace limit.
create function public.list_backlink_auto_contact_resume_candidates(p_workspace uuid, p_limit integer)
returns table(decision_id uuid, resume_state text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if p_workspace is null or p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT'; end if;
  if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
  return query
    select d.id, coalesce(r.state, 'pending')
    from public.backlink_auto_contact_decisions d
    left join public.backlink_auto_contact_decision_resumes r on r.decision_id = d.id
    where d.workspace_id = p_workspace and d.outcome = 'AUTO_SELECTED'
      and (r.decision_id is null or (r.state in ('pending','retry_scheduled') and (r.next_attempt_at is null or r.next_attempt_at <= pg_catalog.clock_timestamp())))
    order by r.next_attempt_at asc nulls first, d.created_at asc, d.id asc
    limit p_limit;
end $$;

create function public.begin_backlink_auto_contact_decision_resume(p_workspace uuid, p_decision uuid)
returns table(status text, reason_codes jsonb, resume_state text, next_attempt_at timestamptz, attempt_count integer,
  source_autonomy_run_id uuid, source_resolution_task_id uuid, promotion_application_id uuid, domain_id uuid, opportunity_id uuid,
  selected_contact_id uuid, resume_run_id uuid, resume_task_id uuid)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_prev_timeout text := pg_catalog.current_setting('lock_timeout');
  d public.backlink_auto_contact_decisions%rowtype;
  r public.backlink_auto_contact_decision_resumes%rowtype;
  v_now timestamptz; v_source_locked boolean := true; v_locked boolean := false; v_try integer;
  p record; v_snap jsonb; v_cand jsonb; v_reasons text[] := array[]::text[]; v_fresh boolean; v_mismatch boolean; v_temp text;
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
  if p_workspace is null or p_decision is null then raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT'; end if;
  select * into d from public.backlink_auto_contact_decisions x where x.id = p_decision and x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED';
  if not found then
    return query select 'NOT_FOUND'::text, '["DECISION_NOT_FOUND"]'::jsonb, null::text, null::timestamptz, null::integer,
      null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid; return;
  end if;

  -- per-decision serialisation: a concurrent begin/complete on the same decision is in flight -> nothing written here
  perform pg_catalog.set_config('lock_timeout', '5s', true);
  begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_auto_contact_resume:' || p_workspace::text || ':' || p_decision::text, 0));
  exception when lock_not_available then
    perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
    return query select 'IN_PROGRESS'::text, '["RESUME_IN_PROGRESS"]'::jsonb, null::text, null::timestamptz, null::integer,
      null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid; return;
  end;
  -- same source lock as the writer and the human RPC (arbitration with a concurrent decision on the source)
  begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || p_workspace::text || ':' || d.source_resolution_task_id::text, 0));
  exception when lock_not_available then v_source_locked := false;
  end;
  perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);

  insert into public.backlink_auto_contact_decision_resumes(decision_id, workspace_id, source_resolution_task_id, state)
    values (d.id, d.workspace_id, d.source_resolution_task_id, 'pending') on conflict on constraint backlink_auto_contact_decision_resumes_pkey do nothing;
  select * into r from public.backlink_auto_contact_decision_resumes x where x.decision_id = d.id for update;
  if r.state in ('resumed','refused','alternative_required') then
    return query select upper(r.state), r.last_reason_codes, r.state, r.next_attempt_at, r.attempt_count,
      null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid, r.resume_run_id, r.resume_task_id; return;
  end if;
  v_now := pg_catalog.clock_timestamp();
  if r.next_attempt_at is not null and r.next_attempt_at > v_now then
    return query select case when r.state = 'pending' then 'IN_PROGRESS' else 'NOT_DUE' end, r.last_reason_codes, r.state, r.next_attempt_at, r.attempt_count,
      null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid; return;
  end if;

  if not v_source_locked then
    v_temp := 'LOCK_TIMEOUT';
  else
    -- the same fact-table protection as the writer: NOWAIT in a bounded loop, never wait while holding
    for v_try in 1..120 loop
      begin
        lock table public.automation_runs, public.automation_tasks, public.backlink_contact_observation_context,
                   public.backlink_contact_observations, public.backlink_contacts, public.backlink_domains,
                   public.backlink_email_suppressions, public.backlink_opportunities, public.backlink_outreach,
                   public.backlink_outreach_attempts, public.backlink_promotion_applications
          in share mode nowait;
        v_locked := true;
      exception when lock_not_available then v_locked := false;
      end;
      exit when v_locked;
      perform pg_catalog.pg_sleep(0.025);
    end loop;
    if not v_locked then v_temp := 'RETRY_LATER'; end if;
  end if;

  if v_temp is null then
    -- authoritative revalidation (ORCHESTRATOR-01), on a snapshot taken after every lock
    select * into p from public.prepare_backlink_auto_contact_decision_resume(p_workspace, p_decision);
    if p.status = 'READY' then
      r := public._backlink_auto_contact_resume_transition(d.id, 'pending', '[]'::jsonb, pg_catalog.clock_timestamp() + interval '5 minutes', true, false);
      return query select 'READY'::text, '[]'::jsonb, r.state, r.next_attempt_at, r.attempt_count, p.source_autonomy_run_id, p.source_resolution_task_id,
        p.promotion_application_id, p.domain_id, p.opportunity_id, p.selected_contact_id, null::uuid, null::uuid; return;
    end if;
    if p.reason_codes->>0 = 'WORKSPACE_AUTONOMY_DISABLED' then
      v_temp := 'WORKSPACE_AUTONOMY_DISABLED';
    elsif p.reason_codes->>0 in ('HUMAN_DECISION_EXISTS','SOURCE_SCOPE_INVALID','SELECTED_CONTACT_SCOPE_INVALID','DECISION_NOT_FOUND') then
      r := public._backlink_auto_contact_resume_transition(d.id, 'refused', p.reason_codes, null, true, false);
      return query select 'REFUSED'::text, r.last_reason_codes, r.state, null::timestamptz, r.attempt_count,
        null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid; return;
    else
      -- REVALIDATION_FAILED: classify from the canonical snapshot; unavailable data is never taken for an exclusion
      begin
        v_snap := public._backlink_contact_selection_snapshot_internal(p_workspace, d.source_resolution_task_id, pg_catalog.clock_timestamp());
      exception when others then v_snap := null;
      end;
      if v_snap is null or jsonb_typeof(v_snap->'candidates') <> 'array' or p.reason_codes ? 'CANONICAL_READ_FAILED' then
        v_temp := 'CANONICAL_READ_FAILED';
      else
        select e into v_cand from jsonb_array_elements(v_snap->'candidates') t(e) where e->>'id' = d.selected_contact_id::text;
        if v_cand is null then
          r := public._backlink_auto_contact_resume_transition(d.id, 'refused', jsonb_build_array('SELECTED_CONTACT_NOT_IN_SOURCE'), null, true, false);
          return query select 'REFUSED'::text, r.last_reason_codes, r.state, null::timestamptz, r.attempt_count,
            null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid; return;
        end if;
        if v_cand->>'archivedAt' is not null or v_cand->>'status' = 'archived' or v_cand->'eligibility'->'reasons' ? 'ARCHIVED' then v_reasons := v_reasons || 'CONTACT_ARCHIVED'::text; end if;
        if v_cand->>'doNotContactAt' is not null or v_cand->>'status' = 'do_not_contact' or v_cand->'eligibility'->'reasons' ? 'DO_NOT_CONTACT' then v_reasons := v_reasons || 'CONTACT_OPPOSED'::text; end if;
        if v_cand->'eligibility'->'reasons' ? 'RECIPIENT_SUPPRESSED' then v_reasons := v_reasons || 'EMAIL_SUPPRESSED'::text; end if;
        if v_cand->'eligibility'->'reasons' ?| array['PRIOR_SOLICITATION','PRIOR_ATTEMPT','OUTREACH_DUPLICATE'] then v_reasons := v_reasons || 'CONTACT_ALREADY_SOLICITED'::text; end if;
        if cardinality(v_reasons) = 0 and v_cand->'eligibility'->>'status' is distinct from 'ELIGIBLE' then v_reasons := v_reasons || 'CONTACT_INELIGIBLE'::text; end if;
        select coalesce(bool_or(o->>'email' is distinct from v_cand->>'email'), false),
               coalesce(bool_or((o->>'observedAt')::timestamptz >= pg_catalog.clock_timestamp()
                 - pg_catalog.make_interval(days => (public._backlink_contact_selection_policy_internal()->>'maxEvidenceAgeDays')::int)), false)
          into v_mismatch, v_fresh from jsonb_array_elements(coalesce(v_cand->'observations', '[]'::jsonb)) t(o);
        if v_mismatch then v_reasons := v_reasons || 'ADDRESS_CHANGED'::text; end if;
        if not v_fresh then v_reasons := v_reasons || 'EVIDENCE_EXPIRED'::text; end if;
        if cardinality(v_reasons) = 0 and p.reason_codes ? 'CANONICAL_SNAPSHOT_INVALID' then
          -- inconsistent canonical data NOT attributable to the selected contact: never taken for an exclusion
          v_temp := 'CANONICAL_SNAPSHOT_INVALID';
        end if;
      end if;
      if v_temp is null then
        if cardinality(v_reasons) = 0 then v_reasons := array['SELECTION_NO_LONGER_AUTHORITATIVE']; end if;
        r := public._backlink_auto_contact_resume_transition(d.id, 'alternative_required',
          pg_catalog.to_jsonb(v_reasons) || jsonb_build_array('EVALUATION_' || coalesce(p.reason_codes->>1, 'NONE')), null, true, false);
        return query select 'ALTERNATIVE_REQUIRED'::text, r.last_reason_codes, r.state, null::timestamptz, r.attempt_count,
          null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid; return;
      end if;
    end if;
  end if;

  -- temporary refusal: bounded, progressive, never terminal
  r := public._backlink_auto_contact_resume_transition(d.id, 'retry_scheduled', jsonb_build_array(v_temp),
    pg_catalog.clock_timestamp() + public._backlink_auto_contact_resume_backoff(r.consecutive_temporary_count + 1), true, true);
  return query select 'RETRY_SCHEDULED'::text, r.last_reason_codes, r.state, r.next_attempt_at, r.attempt_count,
    null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid;
end $$;

-- The resume is declared done ONLY when the expected chain is proven in the database (idempotent for the same chain).
create function public.complete_backlink_auto_contact_decision_resume(p_workspace uuid, p_decision uuid, p_run uuid, p_task uuid)
returns table(status text, resume_state text, resume_run_id uuid, resume_task_id uuid)
language plpgsql volatile security definer set search_path = '' as $$
declare d public.backlink_auto_contact_decisions%rowtype; r public.backlink_auto_contact_decision_resumes%rowtype; v_prev_timeout text := pg_catalog.current_setting('lock_timeout');
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if p_workspace is null or p_decision is null or p_run is null or p_task is null then raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT'; end if;
  select * into d from public.backlink_auto_contact_decisions x where x.id = p_decision and x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED';
  if not found then raise exception 'AUTO_CONTACT_RESUME_DECISION_NOT_FOUND'; end if;
  perform pg_catalog.set_config('lock_timeout', '5s', true);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_auto_contact_resume:' || p_workspace::text || ':' || p_decision::text, 0));
  perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
  select * into r from public.backlink_auto_contact_decision_resumes x where x.decision_id = d.id for update;
  if not found then raise exception 'AUTO_CONTACT_RESUME_NOT_STARTED'; end if;
  if r.state = 'resumed' then
    if r.resume_run_id = p_run and r.resume_task_id = p_task then
      return query select 'RESUMED'::text, r.state, r.resume_run_id, r.resume_task_id; return;
    end if;
    raise exception 'AUTO_CONTACT_RESUME_CHAIN_MISMATCH';
  end if;
  if r.state not in ('pending','retry_scheduled') then raise exception 'AUTO_CONTACT_RESUME_STATE_INVALID'; end if;
  if not exists (select 1 from public.automation_runs x where x.id = p_run and x.workspace_id = p_workspace and x.system = 'backlinks'
       and x.run_kind = 'backlinks.autonomy' and x.idempotency_key = 'backlinks-autonomy:auto-contact-selection-resume:' || d.id::text
       and x.mode = 'dry_run' and x.trigger_source = 'internal' and x.requested_by is null)
     or not exists (select 1 from public.automation_tasks k where k.id = p_task and k.run_id = p_run and k.workspace_id = p_workspace
       and k.task_kind = 'backlinks.contact_validation' and k.depends_on_task_id is null
       and k.task_key = 'contact-validation:' || d.opportunity_id::text || ':' || d.selected_contact_id::text
       and k.input->>'contactId' = d.selected_contact_id::text and k.input->>'opportunityId' = d.opportunity_id::text)
     or (select count(*) from public.automation_tasks k where k.run_id = p_run) <> 1 then
    raise exception 'AUTO_CONTACT_RESUME_CHAIN_INVALID';
  end if;
  r := public._backlink_auto_contact_resume_transition(d.id, 'resumed', '[]'::jsonb, null, false, false, p_run, p_task);
  return query select 'RESUMED'::text, r.state, r.resume_run_id, r.resume_task_id;
end $$;

-- A failure while creating the chain (after READY): temporary, never terminal; only an in-flight resume can be reported.
create function public.record_backlink_auto_contact_decision_resume_error(p_workspace uuid, p_decision uuid)
returns table(resume_state text, next_attempt_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
declare r public.backlink_auto_contact_decision_resumes%rowtype;
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if p_workspace is null or p_decision is null then raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_auto_contact_resume:' || p_workspace::text || ':' || p_decision::text, 0));
  select * into r from public.backlink_auto_contact_decision_resumes x where x.decision_id = p_decision and x.workspace_id = p_workspace for update;
  if not found or r.state <> 'pending' then raise exception 'AUTO_CONTACT_RESUME_STATE_INVALID'; end if;
  r := public._backlink_auto_contact_resume_transition(p_decision, 'retry_scheduled', '["RESUME_CHAIN_ERROR"]'::jsonb,
    pg_catalog.clock_timestamp() + public._backlink_auto_contact_resume_backoff(r.consecutive_temporary_count + 1), false, true);
  return query select r.state, r.next_attempt_at;
end $$;

revoke all on function public.list_backlink_auto_contact_resume_candidates(uuid,integer) from public, anon, authenticated, service_role;
revoke all on function public.begin_backlink_auto_contact_decision_resume(uuid,uuid) from public, anon, authenticated, service_role;
revoke all on function public.complete_backlink_auto_contact_decision_resume(uuid,uuid,uuid,uuid) from public, anon, authenticated, service_role;
revoke all on function public.record_backlink_auto_contact_decision_resume_error(uuid,uuid) from public, anon, authenticated, service_role;
do $$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_auto_contact_selection_writer' and rolcanlogin and not rolsuper and not rolbypassrls) then
    grant execute on function public.list_backlink_auto_contact_resume_candidates(uuid,integer) to norixo_auto_contact_selection_writer;
    grant execute on function public.begin_backlink_auto_contact_decision_resume(uuid,uuid) to norixo_auto_contact_selection_writer;
    grant execute on function public.complete_backlink_auto_contact_decision_resume(uuid,uuid,uuid,uuid) to norixo_auto_contact_selection_writer;
    grant execute on function public.record_backlink_auto_contact_decision_resume_error(uuid,uuid) to norixo_auto_contact_selection_writer;
  end if;
end $$;
commit;
