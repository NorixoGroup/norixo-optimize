begin;
-- AUTO-CONTACT-SELECTION R3-C2 (local, additive). Authoritative automatic decision writer.
--
-- The caller supplies ONLY identifiers, an idempotency key and, optionally, the SQL snapshot digest it saw (a precondition).
-- PostgreSQL decides: the outcome, the selected contact, the score and the margin come from the authoritative evaluator
-- (_backlink_contact_selection_evaluate_internal, R3-C1), recomputed INSIDE this transaction after every protection is held.
--
-- Transactional protocol (READ COMMITTED only; any other isolation is refused because its snapshot would predate the locks):
--   1. session_user must be the dedicated writer login.
--   2. advisory lock 'idempotency' then advisory lock 'source' (same keys and same order as the human RPC and its guard trigger,
--      so human/automatic arbitration is serialised); bounded by lock_timeout -> controlled LOCK_TIMEOUT, nothing written.
--   3. SHARE lock on EVERY fact table, in one fixed alphabetical order. SHARE conflicts with ROW EXCLUSIVE, i.e. with every
--      INSERT / UPDATE / DELETE: it waits for writers already in flight to finish and blocks any new writer (including INSERTs of new
--      suppressions, attempts, outreach, observations, contexts) until this transaction ends. Locks are taken with NOWAIT inside a
--      bounded retry loop: this transaction NEVER waits for a table lock while holding one, so it cannot take part in a deadlock
--      cycle; after the budget it answers RETRY_LATER and writes nothing.
--   4. clock_timestamp() AFTER the locks is the reference time (freshness of the evidence is recomputed then).
--   5. the evaluator runs in a NEW statement, hence on a snapshot taken after the locks were granted: every fact it reads cannot
--      change before COMMIT, which is the linearisation point of the decision.
-- Cost (local, conservative): while held (one evaluation + two inserts), writes to the 11 fact tables are blocked workspace-wide.

create function public.record_authoritative_backlink_auto_contact_decision(
  p_workspace uuid, p_task uuid, p_idempotency_key text, p_expected_snapshot_digest text default null
) returns table(decision_id uuid, disposition text, outcome text, snapshot_digest text, reason_codes jsonb)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_prev_timeout text := pg_catalog.current_setting('lock_timeout');
  v_locked boolean := false;
  v_try integer;
  v_now timestamptz;
  v_eval jsonb;
  v_existing public.backlink_auto_contact_decisions%rowtype;
  v_task public.automation_tasks%rowtype;
  v_id uuid;
  v_selected uuid;
  v_obs uuid[];
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_WRITER_FORBIDDEN'; end if;
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
  if p_workspace is null or p_task is null or p_idempotency_key is null or char_length(p_idempotency_key) not between 16 and 255
     or p_idempotency_key <> pg_catalog.btrim(p_idempotency_key)
     or (p_expected_snapshot_digest is not null and p_expected_snapshot_digest !~ '^[a-f0-9]{64}$') then
    raise exception 'AUTO_CONTACT_WRITER_INVALID_INPUT';
  end if;
  -- scope (re-proved under the locks by the canonical snapshot builder)
  if not exists (select 1 from public.automation_tasks t where t.id = p_task and t.workspace_id = p_workspace and t.system = 'backlinks' and t.task_kind = 'backlinks.contact_resolution') then
    raise exception 'AUTO_CONTACT_WRITER_SCOPE_INVALID';
  end if;

  -- 2. arbitration locks (same protocol as the human RPC), bounded wait
  perform pg_catalog.set_config('lock_timeout', '5s', true);
  begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:idempotency:' || p_workspace::text || ':' || p_idempotency_key, 0));
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || p_workspace::text || ':' || p_task::text, 0));
  exception when lock_not_available then
    perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
    return query select null::uuid, 'LOCK_TIMEOUT'::text, null::text, null::text, '[]'::jsonb; return;
  end;
  perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);

  -- 3. fact-table protection: NOWAIT in a bounded loop (never wait while holding)
  for v_try in 1..120 loop
    begin
      lock table public.automation_runs, public.automation_tasks, public.backlink_contact_observation_context,
                 public.backlink_contact_observations, public.backlink_contacts, public.backlink_domains,
                 public.backlink_email_suppressions, public.backlink_opportunities, public.backlink_outreach,
                 public.backlink_outreach_attempts, public.backlink_promotion_applications
        in share mode nowait;
      v_locked := true;
    exception when lock_not_available then
      v_locked := false;  -- the sub-transaction rollback released every table lock taken by this attempt
    end;
    exit when v_locked;
    perform pg_catalog.pg_sleep(0.025);
  end loop;
  if not v_locked then
    return query select null::uuid, 'RETRY_LATER'::text, null::text, null::text, '[]'::jsonb; return;
  end if;

  -- idempotent replay / contradictory replay (under every protection)
  select * into v_existing from public.backlink_auto_contact_decisions a where a.workspace_id = p_workspace and a.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.source_resolution_task_id = p_task
       and (p_expected_snapshot_digest is null or p_expected_snapshot_digest = v_existing.facts_fingerprint) then
      return query select v_existing.id, 'replayed'::text, v_existing.outcome, v_existing.facts_fingerprint, v_existing.reasons; return;
    end if;
    insert into public.backlink_auto_contact_decision_refusals(workspace_id, source_resolution_task_id, reason, producer)
      values (p_workspace, p_task, 'IDEMPOTENCY_CONFLICT', session_user);
    return query select null::uuid, 'IDEMPOTENCY_CONFLICT'::text, null::text, null::text, '[]'::jsonb; return;
  end if;
  -- existing human or automatic decision for this source
  if exists (select 1 from public.backlink_contact_selection_decisions h where h.workspace_id = p_workspace and h.source_resolution_task_id = p_task)
     or exists (select 1 from public.backlink_auto_contact_decisions a where a.workspace_id = p_workspace and a.source_resolution_task_id = p_task and a.outcome = 'AUTO_SELECTED') then
    insert into public.backlink_auto_contact_decision_refusals(workspace_id, source_resolution_task_id, reason, producer)
      values (p_workspace, p_task, 'SOURCE_ALREADY_DECIDED', session_user);
    return query select null::uuid, 'SOURCE_ALREADY_DECIDED'::text, null::text, null::text, '[]'::jsonb; return;
  end if;

  -- 4./5. authoritative recomputation on a snapshot taken AFTER the locks, with the time AFTER the locks
  v_now := pg_catalog.clock_timestamp();
  v_eval := public._backlink_contact_selection_evaluate_internal(p_workspace, p_task, v_now);
  if p_expected_snapshot_digest is not null and p_expected_snapshot_digest is distinct from v_eval->>'snapshotDigest' then
    return query select null::uuid, 'PRECONDITION_FAILED'::text, v_eval->>'outcome', v_eval->>'snapshotDigest', coalesce(v_eval->'reasonCodes', '[]'::jsonb); return;
  end if;
  if v_eval->>'outcome' is distinct from 'AUTO_SELECTED' then
    -- DEFERRED / BLOCKED: no effective selection is recorded
    return query select null::uuid, 'NOT_SELECTED'::text, v_eval->>'outcome', v_eval->>'snapshotDigest', coalesce(v_eval->'reasonCodes', '[]'::jsonb); return;
  end if;

  v_selected := (v_eval->>'selectedContactId')::uuid;
  select t.* into v_task from public.automation_tasks t where t.id = p_task and t.workspace_id = p_workspace;
  select coalesce(array_agg(o.id order by o.id), array[]::uuid[]) into v_obs from public.backlink_contact_observations o
    where o.workspace_id = p_workspace and o.source_task_id = p_task and o.contact_id = v_selected;
  insert into public.backlink_auto_contact_decisions(workspace_id, promotion_application_id, opportunity_id, source_resolution_task_id,
      selected_contact_id, outcome, policy_version, score, reasons, observation_ids, facts_fingerprint, producer, idempotency_key)
    values (p_workspace, (v_task.input->>'promotionApplicationId')::uuid, (v_task.input->>'opportunityId')::uuid, p_task,
      v_selected, 'AUTO_SELECTED', v_eval->>'policyVersion', (v_eval->>'topScore')::int, v_eval->'reasonCodes', v_obs,
      v_eval->>'snapshotDigest', session_user, p_idempotency_key)
    returning id into v_id;
  insert into public.backlink_auto_contact_decision_events(decision_id, workspace_id, event_type, producer) values (v_id, p_workspace, 'RECORDED', session_user);
  return query select v_id, 'created'::text, 'AUTO_SELECTED'::text, v_eval->>'snapshotDigest', v_eval->'reasonCodes';
end $$;

revoke all on function public.record_authoritative_backlink_auto_contact_decision(uuid,uuid,text,text) from public, anon, authenticated, service_role;
do $$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_auto_contact_selection_writer' and rolcanlogin and not rolsuper and not rolbypassrls) then
    grant usage on schema public to norixo_auto_contact_selection_writer;
    grant execute on function public.record_authoritative_backlink_auto_contact_decision(uuid,uuid,text,text) to norixo_auto_contact_selection_writer;
  end if;
end $$;
commit;
