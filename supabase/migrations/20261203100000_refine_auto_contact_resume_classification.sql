begin;
-- ALT-01-B (local, additive). ORCHESTRATOR-02 adjustments + chain exclusions.
--
-- 1. begin_backlink_auto_contact_decision_resume (create or replace): IDENTICAL to 20261202900000 except
--    a. its fact-table protection also holds SHARE on backlink_contact_exclusions and backlink_contact_mailbox_verifications;
--    b. new contact-level reasons MAILBOX_UNDELIVERABLE and EXCLUDED_IN_CHAIN (real exclusions);
--    c. SELECTION_NO_LONGER_AUTHORITATIVE is split, for a contact that is still admissible, into
--       RANKING_CHANGED (another contact now selected), SCORE_TIE (margin 0), MARGIN_INSUFFICIENT (0 < margin < 20),
--       SCORE_INSUFFICIENT (top score < 85); SELECTION_NO_LONGER_AUTHORITATIVE remains only for any other evaluator outcome;
--    d. durable supervision of repeated canonical inconsistencies (CANONICAL_READ_FAILED / CANONICAL_SNAPSHOT_INVALID):
--       from the 5th CONSECUTIVE one the next attempt is 24 h later and the row carries supervision_reason
--       CANONICAL_INCONSISTENCY_PERSISTENT (+ supervision_since); still temporary, never an exclusion; cleared on the next READY.
-- 2. record_backlink_chain_exclusion: REJECTED_IN_CHAIN (scope opportunity) from an automatic decision durably refused by the resume
--    lifecycle (state alternative_required), for the decided contact WITH the address observed at decision time. Refused when the
--    only contact-level reason is EVIDENCE_EXPIRED (renewable evidence is never a definitive exclusion).
-- 3. list_backlink_auto_contact_decisions_for_resume (ORCHESTRATOR-01) is no longer used by any caller: EXECUTE revoked from every
--    role including the writer login (the function itself and the internal ones are kept).

alter table public.backlink_auto_contact_decision_resumes
  add column supervision_reason text check (supervision_reason is null or supervision_reason in ('CANONICAL_INCONSISTENCY_PERSISTENT')),
  add column supervision_since timestamptz,
  add constraint backlink_auto_contact_decision_resumes_supervision_check check ((supervision_reason is null) = (supervision_since is null));

create or replace function public.begin_backlink_auto_contact_decision_resume(p_workspace uuid, p_decision uuid)
returns table(status text, reason_codes jsonb, resume_state text, next_attempt_at timestamptz, attempt_count integer,
  source_autonomy_run_id uuid, source_resolution_task_id uuid, promotion_application_id uuid, domain_id uuid, opportunity_id uuid,
  selected_contact_id uuid, resume_run_id uuid, resume_task_id uuid)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_prev_timeout text := pg_catalog.current_setting('lock_timeout');
  d public.backlink_auto_contact_decisions%rowtype;
  r public.backlink_auto_contact_decision_resumes%rowtype;
  v_now timestamptz; v_source_locked boolean := true; v_locked boolean := false; v_try integer;
  p record; v_snap jsonb; v_cand jsonb; v_reasons text[] := array[]::text[]; v_fresh boolean; v_mismatch boolean; v_temp text; v_eval jsonb;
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
        lock table public.automation_runs, public.automation_tasks, public.backlink_contact_exclusions,
                   public.backlink_contact_mailbox_verifications, public.backlink_contact_observation_context,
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
      if r.supervision_reason is not null then
        update public.backlink_auto_contact_decision_resumes x set supervision_reason = null, supervision_since = null where x.decision_id = d.id returning x.* into r;
      end if;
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
        if v_cand->'eligibility'->'reasons' ? 'MAILBOX_UNDELIVERABLE' then v_reasons := v_reasons || 'MAILBOX_UNDELIVERABLE'::text; end if;
        if v_cand->'eligibility'->'reasons' ? 'EXCLUDED_IN_CHAIN' then v_reasons := v_reasons || 'EXCLUDED_IN_CHAIN'::text; end if;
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
        if cardinality(v_reasons) = 0 then
          -- the selected contact is still admissible: say precisely why it is no longer the authoritative choice (ALT-01-B)
          v_eval := public._backlink_contact_selection_evaluate_internal(p_workspace, d.source_resolution_task_id, pg_catalog.clock_timestamp());
          v_reasons := array[case
            when v_eval->>'outcome' = 'AUTO_SELECTED' and v_eval->>'selectedContactId' is distinct from d.selected_contact_id::text then 'RANKING_CHANGED'
            when v_eval->'reasonCodes' ? 'GAP_BELOW_THRESHOLD' and (v_eval->>'margin')::int = 0 then 'SCORE_TIE'
            when v_eval->'reasonCodes' ? 'GAP_BELOW_THRESHOLD' then 'MARGIN_INSUFFICIENT'
            when v_eval->'reasonCodes' ? 'SCORE_BELOW_THRESHOLD' then 'SCORE_INSUFFICIENT'
            else 'SELECTION_NO_LONGER_AUTHORITATIVE' end];
        end if;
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
  -- durable supervision of repeated canonical inconsistencies: from the 5th consecutive one, slow cadence (24 h) and a
  -- supervision flag; it stays temporary (never an exclusion) and is cleared by the next successful revalidation
  if v_temp in ('CANONICAL_READ_FAILED','CANONICAL_SNAPSHOT_INVALID') and r.consecutive_temporary_count >= 5 then
    update public.backlink_auto_contact_decision_resumes x set next_attempt_at = pg_catalog.clock_timestamp() + interval '24 hours',
        supervision_reason = 'CANONICAL_INCONSISTENCY_PERSISTENT', supervision_since = coalesce(x.supervision_since, pg_catalog.clock_timestamp())
      where x.decision_id = d.id returning x.* into r;
  end if;
  return query select 'RETRY_SCHEDULED'::text, r.last_reason_codes, r.state, r.next_attempt_at, r.attempt_count,
    null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid;
end $$;
revoke all on function public.begin_backlink_auto_contact_decision_resume(uuid,uuid) from public, anon, authenticated, service_role;

create function public.list_backlink_auto_contact_resume_supervision(p_workspace uuid, p_limit integer)
returns table(decision_id uuid, supervision_reason text, supervision_since timestamptz, consecutive_temporary_count integer, next_attempt_at timestamptz, last_reason_codes jsonb)
language plpgsql stable security definer set search_path = '' as $$
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if p_workspace is null or p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT'; end if;
  return query select r.decision_id, r.supervision_reason, r.supervision_since, r.consecutive_temporary_count, r.next_attempt_at, r.last_reason_codes
    from public.backlink_auto_contact_decision_resumes r
    where r.workspace_id = p_workspace and r.supervision_reason is not null and r.state in ('pending','retry_scheduled')
    order by r.supervision_since asc, r.decision_id asc limit p_limit;
end $$;

create function public.record_backlink_chain_exclusion(p_workspace uuid, p_decision uuid)
returns table(exclusion_id uuid, disposition text)
language plpgsql volatile security definer set search_path = '' as $$
declare d public.backlink_auto_contact_decisions%rowtype; r public.backlink_auto_contact_decision_resumes%rowtype;
  v_email text; v_contact_reasons jsonb; v_id uuid;
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'BACKLINK_CONTACT_EXCLUSION_FORBIDDEN'; end if;
  if p_workspace is null or p_decision is null then raise exception 'BACKLINK_CONTACT_EXCLUSION_INVALID_INPUT'; end if;
  select * into d from public.backlink_auto_contact_decisions x where x.id = p_decision and x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED';
  if not found then raise exception 'BACKLINK_CONTACT_EXCLUSION_EVIDENCE_NOT_FOUND'; end if;
  select * into r from public.backlink_auto_contact_decision_resumes x where x.decision_id = d.id and x.workspace_id = p_workspace;
  if not found or r.state <> 'alternative_required' then raise exception 'BACKLINK_CONTACT_EXCLUSION_EVIDENCE_NOT_DEFINITIVE'; end if;
  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_contact_reasons from jsonb_array_elements_text(r.last_reason_codes) t(e) where e not like 'EVALUATION\_%';
  if v_contact_reasons = '[]'::jsonb or v_contact_reasons = '["EVIDENCE_EXPIRED"]'::jsonb then raise exception 'BACKLINK_CONTACT_EXCLUSION_EVIDENCE_RENEWABLE'; end if;
  -- the address the decision was made on: the observed value of the decision's own observations (all must agree)
  select min(lower(btrim(o.facts->>'value'))) into v_email from public.backlink_contact_observations o
    where o.id = any(d.observation_ids) and o.workspace_id = p_workspace and o.contact_id = d.selected_contact_id;
  if v_email is null or (select count(distinct lower(btrim(o.facts->>'value'))) from public.backlink_contact_observations o where o.id = any(d.observation_ids)) <> 1 then
    raise exception 'BACKLINK_CONTACT_EXCLUSION_EVIDENCE_INCONSISTENT';
  end if;
  insert into public.backlink_contact_exclusions(workspace_id, scope, opportunity_id, contact_id, email_fingerprint, reason, evidence_kind, evidence_id, provenance)
    values (p_workspace, 'opportunity', d.opportunity_id, d.selected_contact_id, encode(sha256(convert_to(v_email, 'UTF8')), 'hex'),
            'REJECTED_IN_CHAIN', 'auto_decision_resume', d.id, session_user)
    on conflict do nothing returning id into v_id;
  if v_id is not null then return query select v_id, 'created'::text; return; end if;
  return query select x.id, 'replayed'::text from public.backlink_contact_exclusions x
    where x.workspace_id = p_workspace and x.reason = 'REJECTED_IN_CHAIN' and x.evidence_kind = 'auto_decision_resume' and x.evidence_id = d.id and x.opportunity_id = d.opportunity_id;
end $$;

revoke all on function public.list_backlink_auto_contact_resume_supervision(uuid,integer) from public, anon, authenticated, service_role;
revoke all on function public.record_backlink_chain_exclusion(uuid,uuid) from public, anon, authenticated, service_role;
revoke all on function public.list_backlink_auto_contact_decisions_for_resume(uuid,integer) from public, anon, authenticated, service_role;
do $$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_auto_contact_selection_writer') then
    revoke execute on function public.list_backlink_auto_contact_decisions_for_resume(uuid,integer) from norixo_auto_contact_selection_writer;
  end if;
  if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_auto_contact_selection_writer' and rolcanlogin and not rolsuper and not rolbypassrls) then
    grant execute on function public.list_backlink_auto_contact_resume_supervision(uuid,integer) to norixo_auto_contact_selection_writer;
    grant execute on function public.record_backlink_chain_exclusion(uuid,uuid) to norixo_auto_contact_selection_writer;
  end if;
end $$;
commit;
