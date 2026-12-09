begin;
-- AUTO-CONTACT-ALT-01-C-02-C (local, additive "M-E"). Durable recovery read for the automatic resume chain (F6).
-- ONE read-only writer RPC: it lists the dry-run, unattributed autonomy runs that the ORCHESTRATOR-02 resume built for AUTO_SELECTED
-- decisions of a workspace and that are still NON-TERMINAL (queued / running). Such a run belongs to the worker until it ends:
-- the state 'resumed' of its decision is never listed again by the resume queue, so without this read a crash between
-- complete_..._resume and the hand-over to the worker loses the run for good.
-- It creates nothing, changes nothing, takes no lock, charges no budget and never lists a terminal run. The decision origin comes from
-- M-D (_backlink_auto_contact_decision_origin): root | successor (continuation proven) | unproven (never listed: the function is asked
-- for ONE origin and 'unproven' is not an accepted value). Only the replaced inventory function of M-D is touched, re-emitted with every
-- earlier entry plus this function; no earlier table, grant or function is altered.
create function public.list_backlink_auto_contact_recoverable_runs(p_workspace uuid, p_limit integer, p_origin text)
returns table(decision_id uuid, origin text, run_id uuid, run_status text, total_tasks integer, open_tasks integer, actor_missing boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_RECOVERY_FORBIDDEN'; end if;
 if p_workspace is null or p_limit is null or p_limit not between 1 and 100 or p_origin is null or p_origin not in ('root','successor') then raise exception 'AUTO_CONTACT_RECOVERY_INVALID_INPUT'; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
 return query
  select r.decision_id, o.origin, run.id, run.status,
   (select count(*)::integer from public.automation_tasks t where t.run_id = run.id and t.workspace_id = run.workspace_id),
   (select count(*)::integer from public.automation_tasks t where t.run_id = run.id and t.workspace_id = run.workspace_id and t.status in ('queued','running')),
   exists (select 1 from public.automation_tasks t where t.run_id = run.id and t.workspace_id = run.workspace_id and t.status = 'completed'
     and pg_catalog.jsonb_typeof(t.output -> 'reasonCodes') = 'array' and pg_catalog.jsonb_exists(t.output -> 'reasonCodes', 'AUTONOMY_ACTOR_MISSING'))
  from public.backlink_auto_contact_decision_resumes r
  join public.automation_runs run on run.id = r.resume_run_id and run.workspace_id = r.workspace_id
  cross join lateral (select public._backlink_auto_contact_decision_origin(r.decision_id) as origin) o
  where r.workspace_id = p_workspace and r.state = 'resumed' and o.origin = p_origin
    and run.status in ('queued','running') and run.mode = 'dry_run' and run.requested_by is null and run.system = 'backlinks' and run.run_kind = 'backlinks.autonomy'
  order by run.updated_at asc, run.id asc
  limit p_limit;
end $$;

create or replace function public._backlink_auto_contact_continuation_expected_objects()
returns table(object_kind text, object_identity text, writer_rpc boolean)
language sql immutable set search_path = '' as $$
 values
  ('function','public._backlink_auto_contact_chain(uuid)',false),
  ('function','public._backlink_auto_contact_continuation_assert_acl()',false),
  ('function','public._backlink_auto_contact_continuation_attempt_failure(uuid,text)',false),
  ('function','public._backlink_auto_contact_continuation_check(uuid,uuid)',false),
  ('function','public._backlink_auto_contact_continuation_expected_objects()',false),
  ('function','public._backlink_auto_contact_continuation_notice(uuid,uuid,text,boolean)',false),
  ('function','public._backlink_auto_contact_continuation_protected_objects()',false),
  ('function','public._backlink_auto_contact_continuation_transition(uuid,text,jsonb,timestamp with time zone,boolean,boolean,boolean,text,text,uuid)',false),
  ('function','public._backlink_auto_contact_decision_fingerprint(uuid)',false),
  ('function','public._backlink_auto_contact_preparation_attempt_failure(uuid,text)',false),
  ('function','public._backlink_auto_contact_preparation_failure(uuid,uuid,text)',false),
  ('function','public._backlink_auto_contact_resume_stop_notice()',false),
  ('function','public._backlink_auto_contact_resume_stop_record(uuid,uuid,text,jsonb,text)',false),
  ('function','public._backlink_contact_selection_context_internal(uuid,uuid,uuid)',false),
  ('function','public._backlink_contact_selection_evaluate_internal(uuid,uuid,timestamp with time zone)',false),
  ('function','public._backlink_contact_selection_evaluate_internal(uuid,uuid,timestamp with time zone,uuid)',false),
  ('function','public._backlink_contact_selection_resume_anchor_internal(uuid,uuid)',false),
  ('function','public._backlink_contact_selection_snapshot_internal(uuid,uuid,timestamp with time zone)',false),
  ('function','public._backlink_contact_selection_snapshot_internal(uuid,uuid,timestamp with time zone,uuid)',false),
  ('function','public._guard_backlink_auto_contact_continuation()',false),
  ('function','public._guard_backlink_auto_contact_continuation_attempt()',false),
  ('function','public._guard_backlink_auto_contact_lineage()',false),
  ('function','public._prepare_backlink_auto_contact_continuation_internal(uuid,uuid)',false),
  ('function','public._record_authoritative_auto_contact_continuation_internal(uuid,uuid)',false),
  ('function','public.begin_backlink_auto_contact_continuation_attempt(uuid,uuid)',true),
  ('function','public.begin_backlink_auto_contact_continuation_preparation(uuid,uuid)',true),
  ('function','public.begin_backlink_auto_contact_decision_resume(uuid,uuid)',true),
  ('function','public.discover_backlink_auto_contact_continuations(uuid,integer)',true),
  ('function','public.list_backlink_auto_contact_continuation_candidates(uuid,integer)',true),
  ('function','public.list_backlink_auto_contact_continuation_notes(uuid,bigint,bigint,integer)',true),
  ('function','public.list_backlink_auto_contact_continuation_stops(uuid,integer,bigint)',true),
  ('function','public.list_backlink_auto_contact_continuation_supervision(uuid,integer)',true),
  ('function','public.prepare_backlink_auto_contact_continuation(uuid,uuid)',true),
  ('function','public.prepare_backlink_auto_contact_continuation(uuid,uuid,uuid)',true),
  ('function','public.prepare_backlink_auto_contact_decision_resume(uuid,uuid)',true),
  ('function','public.record_authoritative_backlink_auto_contact_continuation(uuid,uuid)',true),
  ('function','public.record_authoritative_backlink_auto_contact_continuation(uuid,uuid,uuid)',true),
  ('function','public.record_backlink_auto_contact_continuation_error(uuid,uuid)',true),
  ('function','public.record_backlink_auto_contact_continuation_error(uuid,uuid,uuid)',true),
  ('function','public.record_backlink_auto_contact_continuation_note(uuid,bigint,uuid,text)',true),
  ('function','public.record_backlink_auto_contact_continuation_preparation_error(uuid,uuid,uuid)',true),
  ('function','public.record_backlink_auto_contact_selection_attempt(uuid,uuid,text,text,jsonb)',true),
  ('table','public.backlink_auto_contact_continuation_attempts',false),
  ('table','public.backlink_auto_contact_continuation_events',false),
  ('table','public.backlink_auto_contact_continuation_notes',false),
  ('table','public.backlink_auto_contact_continuation_notices',false),
  ('table','public.backlink_auto_contact_continuations',false),
  ('table','public.backlink_auto_contact_discovery_cursors',false),
  ('table','public.backlink_auto_contact_preparation_attempts',false),
  ('table','public.backlink_auto_contact_preparation_retries',false),
  ('sequence','public.backlink_auto_contact_continuation_events_id_seq',false),
  ('sequence','public.backlink_auto_contact_continuation_notes_id_seq',false),
  ('sequence','public.backlink_auto_contact_continuation_notices_id_seq',false),
  ('function','public._backlink_auto_contact_durable_assert_owner(uuid,bigint)',false),
  ('function','public._backlink_auto_contact_durable_window_member(text,uuid,uuid)',false),
  ('function','public._backlink_auto_contact_durable_subject_ok(uuid,text,uuid)',false),
  ('function','public._backlink_auto_contact_durable_backoff(integer)',false),
  ('function','public._backlink_auto_contact_decision_origin(uuid)',false),
  ('function','public._backlink_auto_contact_discovery_silent(uuid,uuid)',false),
  ('function','public.acquire_backlink_auto_contact_engine_lease(integer)',true),
  ('function','public.renew_backlink_auto_contact_engine_lease(uuid,bigint,integer)',true),
  ('function','public.release_backlink_auto_contact_engine_lease(uuid,bigint)',true),
  ('function','public.claim_backlink_auto_contact_window(text,uuid,bigint,integer,integer)',true),
  ('function','public.commit_backlink_auto_contact_window(text,uuid,bigint,uuid,uuid[])',true),
  ('function','public.record_backlink_auto_contact_deferral(text,uuid,bigint,uuid,uuid,text,uuid,text,text,uuid)',true),
  ('function','public.clear_backlink_auto_contact_deferral(text,uuid,bigint,uuid,uuid,text,uuid)',true),
  ('function','public.list_backlink_auto_contact_resume_candidates_v2(uuid,integer,text)',true),
  ('function','public.list_backlink_auto_contact_continuation_candidates_v2(uuid,integer)',true),
  ('function','public.discover_backlink_auto_contact_continuations_v2(uuid,uuid,bigint,integer)',true),
  ('function','public.ack_backlink_auto_contact_discovery(uuid,uuid,bigint,uuid,uuid[])',true),
  ('function','public.list_backlink_auto_contact_open_preparations(uuid,integer,uuid)',true),
  ('function','public.list_backlink_auto_contact_stopped_sources(uuid,integer,uuid)',true),
  ('function','public.count_backlink_auto_contact_origin_unproven(uuid)',true),
  ('function','public.summarize_backlink_auto_contact_step_deferrals(text)',true),
  ('table','public.backlink_auto_contact_engine_lease',false),
  ('table','public.backlink_auto_contact_step_cursors',false),
  ('table','public.backlink_auto_contact_step_deferrals',false),
  ('table','public.backlink_auto_contact_step_deferral_events',false),
  ('function','public.list_backlink_auto_contact_recoverable_runs(uuid,integer,text)',true)
$$;
do $$
declare o record; g record; v_writer boolean;
begin
 v_writer := exists(select 1 from pg_catalog.pg_roles where rolname='norixo_auto_contact_selection_writer' and rolcanlogin and not rolsuper and not rolbypassrls);
 for o in select * from public._backlink_auto_contact_continuation_protected_objects() loop
  execute pg_catalog.format('revoke all on %s %s from public cascade', o.object_kind, o.object_name);
  for g in select distinct r.rolname from pg_catalog.aclexplode(o.object_acl) a join pg_catalog.pg_roles r on r.oid=a.grantee where a.grantee<>o.object_owner loop
   execute pg_catalog.format('revoke all on %s %s from %I cascade', o.object_kind, o.object_name, g.rolname);
  end loop;
  if o.writer_rpc and v_writer then
   execute pg_catalog.format('grant execute on function %s to norixo_auto_contact_selection_writer', o.object_name);
  end if;
 end loop;
 perform public._backlink_auto_contact_continuation_assert_acl();
end $$;

commit;
