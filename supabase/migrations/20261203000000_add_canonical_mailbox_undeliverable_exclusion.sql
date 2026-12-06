begin;
-- ALT-01-B (local, additive). Canonical exclusion of undeliverable addresses + cumulative exclusion registry.
--
-- 1. backlink_contact_exclusions: append-only, idempotent registry of exclusions BACKED BY CANONICAL EVIDENCE only.
--    reason MAILBOX_UNDELIVERABLE : scope workspace, evidence = a backlink_contact_mailbox_verifications row (result undeliverable)
--    reason REJECTED_IN_CHAIN     : scope opportunity, evidence = an automatic decision durably refused by the resume lifecycle
--                                   (recorded by 20261203100000, which owns the lifecycle dependency)
--    No caller-supplied fingerprint, contact or reason is trusted: the recording functions derive them from the evidence row.
--    No dependency on future continuations (ALT-01-C adds its own provenance additively). No expiry; lifting an exclusion will
--    require a separate, explicit, authorised and audited mechanism (not provided).
-- 2. _backlink_contact_selection_eligibility_internal (create or replace): + MAILBOX_UNDELIVERABLE, + EXCLUDED_IN_CHAIN, fail closed on
--    inconsistent mailbox evidence; sources += backlink_contact_mailbox_verifications, backlink_contact_exclusions. Every consumer
--    (public eligibility/snapshot readers, authoritative evaluator, writer, resume revalidation) inherits it.
-- 3. record_authoritative_backlink_auto_contact_decision (create or replace): IDENTICAL to 20261202700000 except the fact-table
--    protection, which now also holds SHARE on backlink_contact_exclusions and backlink_contact_mailbox_verifications, so an exclusion
--    or an undeliverable verification committed before the decision is seen, and none can be inserted until it commits.
--    Cost: while a decision is being written, inserts of mailbox verification results and exclusions wait (milliseconds; bounded by
--    the writer's own NOWAIT/RETRY_LATER protocol on the other side).

create table public.backlink_contact_exclusions (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id),
  scope text not null check (scope in ('workspace','opportunity')),
  opportunity_id uuid references public.backlink_opportunities(id),
  contact_id uuid references public.backlink_contacts(id),
  email_fingerprint text not null check (email_fingerprint ~ '^[a-f0-9]{64}$'),
  reason text not null check (reason in ('MAILBOX_UNDELIVERABLE','REJECTED_IN_CHAIN')),
  evidence_kind text not null check (evidence_kind in ('mailbox_verification','auto_decision_resume')),
  evidence_id uuid not null,
  provenance text not null check (char_length(provenance) between 1 and 128),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  check ((scope = 'workspace') = (opportunity_id is null)),
  check ((reason = 'MAILBOX_UNDELIVERABLE' and scope = 'workspace' and evidence_kind = 'mailbox_verification')
      or (reason = 'REJECTED_IN_CHAIN' and scope = 'opportunity' and evidence_kind = 'auto_decision_resume' and contact_id is not null))
);
-- idempotence: one exclusion per (evidence, reason, scope)
create unique index backlink_contact_exclusions_evidence_unique on public.backlink_contact_exclusions
  (workspace_id, reason, evidence_kind, evidence_id, scope, coalesce(opportunity_id, '00000000-0000-0000-0000-000000000000'::uuid));
create index backlink_contact_exclusions_fingerprint_idx on public.backlink_contact_exclusions (workspace_id, email_fingerprint);
create index backlink_contact_exclusions_chain_idx on public.backlink_contact_exclusions (workspace_id, opportunity_id, contact_id) where scope = 'opportunity';

create function public._reject_backlink_contact_exclusion_mutation() returns trigger language plpgsql set search_path = '' as $$
begin raise exception 'BACKLINK_CONTACT_EXCLUSION_IMMUTABLE'; end $$;
create trigger trg_backlink_contact_exclusions_immutable before update or delete on public.backlink_contact_exclusions
  for each row execute function public._reject_backlink_contact_exclusion_mutation();
alter table public.backlink_contact_exclusions enable row level security;
revoke all on public.backlink_contact_exclusions from public, anon, authenticated, service_role;
revoke all on function public._reject_backlink_contact_exclusion_mutation() from public, anon, authenticated, service_role;

-- Records the workspace-wide exclusion of an address from ONE canonical undeliverable verification (idempotent).
create function public.record_backlink_mailbox_undeliverable_exclusion(p_workspace uuid, p_verification uuid)
returns table(exclusion_id uuid, disposition text)
language plpgsql volatile security definer set search_path = '' as $$
declare v public.backlink_contact_mailbox_verifications%rowtype; v_contact public.backlink_contacts%rowtype; v_id uuid;
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'BACKLINK_CONTACT_EXCLUSION_FORBIDDEN'; end if;
  if p_workspace is null or p_verification is null then raise exception 'BACKLINK_CONTACT_EXCLUSION_INVALID_INPUT'; end if;
  select * into v from public.backlink_contact_mailbox_verifications x where x.id = p_verification and x.workspace_id = p_workspace;
  if not found then raise exception 'BACKLINK_CONTACT_EXCLUSION_EVIDENCE_NOT_FOUND'; end if;
  if v.result <> 'undeliverable' then raise exception 'BACKLINK_CONTACT_EXCLUSION_EVIDENCE_NOT_DEFINITIVE'; end if;
  select * into v_contact from public.backlink_contacts c where c.id = v.contact_id;
  if not found or v_contact.workspace_id is distinct from p_workspace or v.email_fingerprint !~ '^[a-f0-9]{64}$' then
    raise exception 'BACKLINK_CONTACT_EXCLUSION_EVIDENCE_INCONSISTENT';
  end if;
  insert into public.backlink_contact_exclusions(workspace_id, scope, opportunity_id, contact_id, email_fingerprint, reason, evidence_kind, evidence_id, provenance)
    values (p_workspace, 'workspace', null, v.contact_id, v.email_fingerprint, 'MAILBOX_UNDELIVERABLE', 'mailbox_verification', v.id, session_user)
    on conflict do nothing returning id into v_id;
  if v_id is not null then return query select v_id, 'created'::text; return; end if;
  return query select x.id, 'replayed'::text from public.backlink_contact_exclusions x
    where x.workspace_id = p_workspace and x.reason = 'MAILBOX_UNDELIVERABLE' and x.evidence_kind = 'mailbox_verification' and x.evidence_id = v.id and x.scope = 'workspace';
end $$;
revoke all on function public.record_backlink_mailbox_undeliverable_exclusion(uuid,uuid) from public, anon, authenticated, service_role;

create or replace function public._backlink_contact_selection_eligibility_internal(p_workspace uuid,p_contact uuid,p_opportunity uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare c public.backlink_contacts%rowtype; o public.backlink_opportunities%rowtype; d public.backlink_domains%rowtype;
 reasons text[] := array[]::text[];
 v_fp text;
 sources text[] := array['backlink_contacts','backlink_opportunities','backlink_domains','backlink_email_suppressions','backlink_outreach','backlink_outreach_attempts','backlink_contact_mailbox_verifications','backlink_contact_exclusions'];
begin
 if p_workspace is null or p_contact is null or p_opportunity is null then
   return jsonb_build_object('status','UNKNOWN','reasons',jsonb_build_array('INVALID_IDENTIFIERS'),'sources',sources);
 end if;
 select * into c from public.backlink_contacts where id=p_contact and workspace_id=p_workspace;
 if not found then return jsonb_build_object('status','INELIGIBLE','reasons',jsonb_build_array('CONTACT_SCOPE_MISMATCH'),'sources',sources); end if;
 select * into o from public.backlink_opportunities where id=p_opportunity and workspace_id=p_workspace;
 if not found or o.domain_id is distinct from c.domain_id then return jsonb_build_object('status','INELIGIBLE','reasons',jsonb_build_array('OPPORTUNITY_SCOPE_MISMATCH'),'sources',sources); end if;
 select * into d from public.backlink_domains where id=c.domain_id and workspace_id=p_workspace;
 if not found then return jsonb_build_object('status','INELIGIBLE','reasons',jsonb_build_array('DOMAIN_SCOPE_MISMATCH'),'sources',sources); end if;
 if c.archived_at is not null or c.contact_status='archived' or d.archived_at is not null or o.archived_at is not null then reasons:=array_append(reasons,'ARCHIVED'); end if;
 if c.do_not_contact_at is not null or c.contact_status='do_not_contact' then reasons:=array_append(reasons,'DO_NOT_CONTACT'); end if;
 if c.contact_status not in ('unverified','verified','archived','do_not_contact') or c.contact_status is null then return jsonb_build_object('status','UNKNOWN','reasons',jsonb_build_array('CONTACT_STATUS_UNKNOWN'),'sources',sources); end if;
 if c.email_normalized is null or c.email_normalized <> lower(btrim(c.email_normalized)) or c.email_normalized !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then return jsonb_build_object('status','UNKNOWN','reasons',jsonb_build_array('EMAIL_UNAVAILABLE_OR_INVALID'),'sources',sources); end if;
 if exists(select 1 from public.backlink_email_suppressions where workspace_id=p_workspace and email_normalized=c.email_normalized) then reasons:=array_append(reasons,'RECIPIENT_SUPPRESSED'); end if;
 if exists(select 1 from public.backlink_outreach r join public.backlink_contacts rc on rc.id=r.contact_id and rc.workspace_id=r.workspace_id where r.workspace_id=p_workspace and (r.contact_id=p_contact or rc.email_normalized=c.email_normalized) and (r.current_attempt>0 or r.first_contact_at is not null or r.last_attempt_at is not null)) then reasons:=array_append(reasons,'PRIOR_SOLICITATION'); end if;
 if exists(select 1 from public.backlink_outreach_attempts where workspace_id=p_workspace and lower(btrim(recipient))=c.email_normalized) then reasons:=array_append(reasons,'PRIOR_ATTEMPT'); end if;
 if exists(select 1 from public.backlink_outreach r join public.backlink_contacts rc on rc.id=r.contact_id and rc.workspace_id=r.workspace_id where r.workspace_id=p_workspace and r.opportunity_id=p_opportunity and (r.contact_id=p_contact or rc.email_normalized=c.email_normalized)) then reasons:=array_append(reasons,'OUTREACH_DUPLICATE'); end if;
 -- ALT-01-B. An address once proven undeliverable by a canonical mailbox verification OF THIS WORKSPACE is excluded workspace-wide,
 -- whatever contact carries it now and whatever later inconclusive result (risky/unknown/provider_error) exists: no expiry.
 -- Matching is by sha256 of the normalized address (same fingerprint as the mailbox verification task), so a NEW address of the
 -- same contact is evaluated independently. Evidence whose contact is not in the same workspace fails closed (UNKNOWN).
 v_fp := encode(sha256(convert_to(c.email_normalized,'UTF8')),'hex');
 if exists(select 1 from public.backlink_contact_mailbox_verifications v left join public.backlink_contacts vc on vc.id=v.contact_id
     where v.workspace_id=p_workspace and v.email_fingerprint=v_fp and v.result='undeliverable' and (vc.id is null or vc.workspace_id is distinct from v.workspace_id)) then
   return jsonb_build_object('status','UNKNOWN','reasons',jsonb_build_array('MAILBOX_EVIDENCE_INCONSISTENT'),'sources',sources);
 end if;
 if exists(select 1 from public.backlink_contact_mailbox_verifications v where v.workspace_id=p_workspace and v.email_fingerprint=v_fp and v.result='undeliverable')
    or exists(select 1 from public.backlink_contact_exclusions x where x.workspace_id=p_workspace and x.scope='workspace' and x.reason='MAILBOX_UNDELIVERABLE' and x.email_fingerprint=v_fp) then
   reasons:=array_append(reasons,'MAILBOX_UNDELIVERABLE');
 end if;
 -- chain exclusion: this contact WITH this address was rejected for this opportunity (prevents A -> B -> A; a new address is not covered)
 if exists(select 1 from public.backlink_contact_exclusions x where x.workspace_id=p_workspace and x.scope='opportunity' and x.opportunity_id=p_opportunity
     and x.contact_id=p_contact and x.email_fingerprint=v_fp) then
   reasons:=array_append(reasons,'EXCLUDED_IN_CHAIN');
 end if;
 return jsonb_build_object('status',case when cardinality(reasons)>0 then 'INELIGIBLE' else 'ELIGIBLE' end,'reasons',reasons,'sources',sources);
end $$;

create or replace function public.record_authoritative_backlink_auto_contact_decision(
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
      lock table public.automation_runs, public.automation_tasks, public.backlink_contact_exclusions,
                 public.backlink_contact_mailbox_verifications, public.backlink_contact_observation_context,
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
-- re-issued functions keep their ACL; these idempotent revokes also close them if they were created here for the first time
revoke all on function public._backlink_contact_selection_eligibility_internal(uuid,uuid,uuid) from public, anon, authenticated, service_role;
revoke all on function public.record_authoritative_backlink_auto_contact_decision(uuid,uuid,text,text) from public, anon, authenticated, service_role;

do $$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_auto_contact_selection_writer' and rolcanlogin and not rolsuper and not rolbypassrls) then
    grant execute on function public.record_backlink_mailbox_undeliverable_exclusion(uuid,uuid) to norixo_auto_contact_selection_writer;
  end if;
end $$;
commit;
