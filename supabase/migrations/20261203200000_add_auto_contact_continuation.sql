begin;
-- AUTO-CONTACT-ALT-01-C-02-A (local, additive). SQL foundation of the automatic continuation after a canonical
-- MAILBOX_UNDELIVERABLE proof: linear decision lineage, durable continuation registry, bounded listing, authoritative writer.
--
-- Approved rules, all enforced here (no client-supplied score, outcome, contact, delay or limit):
--   D1  linear chain: one root per source, one successor per decision.
--   D2  continuation only on a canonical undeliverable proof of the address the predecessor decision was made on.
--   D3  a human decision is never substituted.
--   D4  no continuation once any outreach exists for the opportunity.
--   D5  at most 5 distinct contacts per chain, the initial one included.
--   D6  at most 5 automatic 24 h deferred retries without progress (progress = a successor decision); then supervision_required.
--   D7  (orphan run recovery) is NOT in this migration (ALT-01-C-02-C).
--
-- R3 corrections: server-only shared context, durable notices, bounded discovery and token-bound attempts.
-- Tests are prepared separately; this migration is NOT experimental proof of concurrency safety.
-- No second evaluator: the outcome comes from _backlink_contact_selection_evaluate_internal (thresholds 85/20/30 unchanged).
-- No campaign, outreach, reservation or send task is created here. A successor decision enters the ORCHESTRATOR-02
-- resume lifecycle, which creates its own sibling run (keyed by the new decision id); no terminal run is reopened.
--
-- SEPARATE TRANSACTIONS, on purpose (future client: prepare COMMIT; begin_attempt COMMIT; writer COMMIT):
--   1. prepare_...  records the canonical mailbox exclusion (INSERT into backlink_contact_exclusions) and opens the registry row.
--   2. record_authoritative_..._continuation  holds SHARE on the fact tables, backlink_contact_exclusions included, and only reads
--      them. Inserting the exclusion while holding that SHARE lock would let two such transactions deadlock each other.
--
-- Lock order (writer): advisory 'idempotency' -> advisory 'source' (same keys and order as the root writer and the human RPC,
-- 5 s bound) -> registry row -> attempt row -> SHARE NOWAIT fact tables -> KEY SHARE NOWAIT FK parents.
-- All caller failures roll back before token-bound error reporting; no concurrency proof is claimed here.
-- The ORCHESTRATOR-02 per-decision resume lock is never taken here (it is ordered BEFORE the source lock by begin_...).

-- Catalogue snapshot taken before any change; section F compares against it. Dropped with the transaction.
create temporary table _auto_contact_continuation_catalog_before on commit drop as
 select true as is_function, p.oid as object_oid, pg_catalog.md5(row(p.prosrc,p.prosecdef,p.provolatile,p.proisstrict,p.proleakproof,p.proretset,
     p.prolang,p.prorettype,p.proargtypes,p.proallargtypes,p.proargmodes,p.proargnames,p.proconfig)::text) as definition
 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
 where n.nspname not like 'pg\_%' and n.nspname <> 'information_schema'
 union all
 select false, c.oid, null from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where n.nspname not like 'pg\_%' and n.nspname <> 'information_schema' and c.relkind in ('r','p','v','m','S','f');

-- ---------------------------------------------------------------------------------------------------------------------------
-- A. Lineage. Historical decisions become roots of depth 1; ADD COLUMN does not fire the immutability triggers.
-- ---------------------------------------------------------------------------------------------------------------------------
alter table public.backlink_auto_contact_decisions
  add column supersedes_decision_id uuid references public.backlink_auto_contact_decisions(id),
  add column chain_depth integer not null default 1,
  add constraint backlink_auto_contact_decisions_chain_depth_check check (chain_depth between 1 and 5),
  add constraint backlink_auto_contact_decisions_lineage_check check (
    (supersedes_decision_id is null and chain_depth = 1)
    or (supersedes_decision_id is not null and chain_depth > 1 and supersedes_decision_id <> id and outcome = 'AUTO_SELECTED'));

-- "one AUTO_SELECTED per source" becomes "one AUTO_SELECTED root per source" + "one successor per decision"
create unique index backlink_auto_contact_one_root_selected on public.backlink_auto_contact_decisions (workspace_id, source_resolution_task_id)
  where outcome = 'AUTO_SELECTED' and supersedes_decision_id is null;
create unique index backlink_auto_contact_one_successor on public.backlink_auto_contact_decisions (supersedes_decision_id)
  where supersedes_decision_id is not null;
drop index public.backlink_auto_contact_one_selected;

-- the decision and all its ancestors (finite: the lineage is acyclic and at most 5 deep)
create function public._backlink_auto_contact_chain(p_decision uuid)
returns table(chain_decision_id uuid, chain_contact_id uuid)
language sql stable security definer set search_path = '' as $$
  with recursive chain as (
    select d.id, d.supersedes_decision_id, d.selected_contact_id from public.backlink_auto_contact_decisions d where d.id = p_decision
    union all
    select d.id, d.supersedes_decision_id, d.selected_contact_id from public.backlink_auto_contact_decisions d
      join chain c on d.id = c.supersedes_decision_id
  )
  select chain.id, chain.selected_contact_id from chain
$$;

-- sha256 of the single normalized address the decision was made on (its own observations); null when it cannot be proven
create function public._backlink_auto_contact_decision_fingerprint(p_decision uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case when pg_catalog.count(o.id) > 0 and pg_catalog.count(o.id) = pg_catalog.cardinality(d.observation_ids)
               and pg_catalog.count(o.facts->>'value') = pg_catalog.count(o.id)
               and pg_catalog.count(distinct pg_catalog.lower(pg_catalog.btrim(o.facts->>'value'))) = 1
         then pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.min(pg_catalog.lower(pg_catalog.btrim(o.facts->>'value'))), 'UTF8')), 'hex')
         end
  from public.backlink_auto_contact_decisions d
  left join public.backlink_contact_observations o on o.id = any(d.observation_ids) and o.workspace_id = d.workspace_id
    and o.contact_id = d.selected_contact_id and o.source_task_id = d.source_resolution_task_id
  where d.id = p_decision
  group by d.id
$$;

-- Defence in depth: whatever inserts a successor, the lineage invariants (D1-D5) hold. A predecessor must already exist and
-- decisions are immutable, so no cycle can be built.
create function public._guard_backlink_auto_contact_lineage() returns trigger
language plpgsql security definer set search_path = '' as $$
declare p public.backlink_auto_contact_decisions%rowtype;
begin
  if new.supersedes_decision_id is null then return new; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || new.workspace_id::text || ':' || new.source_resolution_task_id::text, 0));
  select * into p from public.backlink_auto_contact_decisions x where x.id = new.supersedes_decision_id;
  if not found or p.outcome <> 'AUTO_SELECTED' or p.workspace_id <> new.workspace_id
     or p.source_resolution_task_id <> new.source_resolution_task_id or p.opportunity_id <> new.opportunity_id
     or p.promotion_application_id <> new.promotion_application_id or new.chain_depth <> p.chain_depth + 1 then
    raise exception 'AUTO_CONTACT_LINEAGE_INVALID';
  end if;
  if exists (select 1 from public._backlink_auto_contact_chain(p.id) c where c.chain_contact_id = new.selected_contact_id) then
    raise exception 'AUTO_CONTACT_LINEAGE_CONTACT_REUSED';
  end if;
  if exists (select 1 from public.backlink_contact_selection_decisions h where h.workspace_id = new.workspace_id and h.source_resolution_task_id = new.source_resolution_task_id) then
    raise exception 'AUTO_CONTACT_LINEAGE_HUMAN_DECISION';
  end if;
  if exists (select 1 from public.backlink_outreach u where u.workspace_id = new.workspace_id and u.opportunity_id = new.opportunity_id) then
    raise exception 'AUTO_CONTACT_LINEAGE_OUTREACH_EXISTS';
  end if;
  if not exists (select 1 from public.backlink_contact_exclusions e where e.workspace_id = new.workspace_id and e.scope = 'workspace'
       and e.reason = 'MAILBOX_UNDELIVERABLE' and e.email_fingerprint = public._backlink_auto_contact_decision_fingerprint(p.id)) then
    raise exception 'AUTO_CONTACT_LINEAGE_EXCLUSION_MISSING';
  end if;
  return new;
end $$;
create trigger trg_backlink_auto_contact_lineage_guard before insert on public.backlink_auto_contact_decisions
  for each row execute function public._guard_backlink_auto_contact_lineage();

-- R3 shared candidate context. Only persisted, immutable lineage can remove identities.
-- No helper here authorizes a continuation; D2/D3/D4 and schedules remain writer checks.
create function public._backlink_contact_selection_context_internal(p_workspace uuid, p_task uuid, p_anchor uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare d public.backlink_auto_contact_decisions%rowtype; a public.backlink_auto_contact_decisions%rowtype;
  v_id uuid := p_anchor; v_depth integer; v_seen uuid[] := array[]::uuid[];
  v_contacts uuid[] := array[]::uuid[]; v_nodes jsonb := '[]'::jsonb; v_root boolean := false;
begin
  if p_workspace is null or p_task is null or p_anchor is null then raise exception 'CONTACT_SELECTION_CONTEXT_INVALID'; end if;
  select * into a from public.backlink_auto_contact_decisions x where x.id=p_anchor and x.workspace_id=p_workspace and x.source_resolution_task_id=p_task;
  if not found or a.chain_depth not between 1 and 5 then raise exception 'CONTACT_SELECTION_CONTEXT_INVALID'; end if;
  v_depth := a.chain_depth;
  for i in 1..5 loop
    select * into d from public.backlink_auto_contact_decisions x where x.id=v_id;
    if not found or d.workspace_id is distinct from p_workspace or d.source_resolution_task_id is distinct from p_task
      or d.opportunity_id is distinct from a.opportunity_id or d.promotion_application_id is distinct from a.promotion_application_id
      or d.outcome is distinct from 'AUTO_SELECTED' or d.selected_contact_id is null or d.chain_depth is distinct from v_depth
      or d.id = any(v_seen) or d.selected_contact_id = any(v_contacts)
      or (select count(*) from public.backlink_auto_contact_decisions x where x.supersedes_decision_id=d.id)>1 then
      raise exception 'CONTACT_SELECTION_CONTEXT_INVALID';
    end if;
    v_seen := array_prepend(d.id,v_seen); v_contacts := array_prepend(d.selected_contact_id,v_contacts);
    v_nodes := jsonb_build_array(jsonb_build_object('decisionId',d.id,'contactId',d.selected_contact_id,'depth',d.chain_depth)) || v_nodes;
    if d.supersedes_decision_id is null then
      if d.chain_depth <> 1 then raise exception 'CONTACT_SELECTION_CONTEXT_INVALID'; end if;
      v_root := true; exit;
    end if;
    v_id := d.supersedes_decision_id; v_depth := v_depth - 1;
  end loop;
  if not v_root or cardinality(v_seen) <> a.chain_depth then raise exception 'CONTACT_SELECTION_CONTEXT_INVALID'; end if;
  return jsonb_build_object('version','auto-contact-context-v1','workspaceId',p_workspace,'sourceTaskId',p_task,
    'opportunityId',a.opportunity_id,'promotionApplicationId',a.promotion_application_id,
    'anchorDecisionId',p_anchor,'lineage',v_nodes,'consumedContactIds',to_jsonb(v_contacts));
end $$;

create function public._backlink_contact_selection_resume_anchor_internal(p_workspace uuid, p_decision uuid)
returns table(source_resolution_task_id uuid, predecessor_decision_id uuid)
language plpgsql stable security definer set search_path = '' as $$
declare d public.backlink_auto_contact_decisions%rowtype;
begin
  select * into d from public.backlink_auto_contact_decisions x where x.id=p_decision and x.workspace_id=p_workspace;
  if not found then raise exception 'CONTACT_SELECTION_CONTEXT_INVALID'; end if;
  perform public._backlink_contact_selection_context_internal(p_workspace,d.source_resolution_task_id,d.id);
  return query select d.source_resolution_task_id,d.supersedes_decision_id;
end $$;

create function public._backlink_contact_selection_snapshot_internal(p_workspace uuid,p_task uuid,p_now timestamptz, p_anchor uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare t public.automation_tasks%rowtype; a public.backlink_promotion_applications%rowtype;
 d public.backlink_domains%rowtype; o public.backlink_opportunities%rowtype;
 ids uuid[]; ident uuid; candidates jsonb := '[]'::jsonb; c public.backlink_contacts%rowtype;
 v_context jsonb; v_effective uuid[]; v_consumed uuid[]; v_result jsonb;
 observations jsonb; eligibility jsonb; v_now timestamptz := p_now;
begin
 if p_workspace is null or p_task is null then raise exception 'CONTACT_SNAPSHOT_INVALID_INPUT'; end if;
 select * into t from public.automation_tasks where id=p_task and workspace_id=p_workspace and system='backlinks' and task_kind='backlinks.contact_resolution' and status='completed';
 if not found then raise exception 'CONTACT_SNAPSHOT_TASK_INVALID'; end if;
 if not exists(select 1 from public.automation_runs r where r.id=t.run_id and r.workspace_id=p_workspace and r.system='backlinks' and r.run_kind='backlinks.autonomy' and r.status='completed') then raise exception 'CONTACT_SNAPSHOT_RUN_INVALID'; end if;
 if jsonb_typeof(t.input)<>'object' or jsonb_typeof(t.output)<>'object' or jsonb_typeof(t.output->'createdContactIds') is distinct from 'array' or jsonb_typeof(t.output->'existingContactIds') is distinct from 'array' then raise exception 'CONTACT_SNAPSHOT_OUTPUT_INVALID'; end if;
 begin
 select * into a from public.backlink_promotion_applications where id=(t.input->>'promotionApplicationId')::uuid and workspace_id=p_workspace;
 if not found or a.domain_id is distinct from (t.input->>'domainId')::uuid or a.opportunity_id is distinct from (t.input->>'opportunityId')::uuid then raise exception 'CONTACT_SNAPSHOT_PROMOTION_INVALID'; end if;
 select array_agg(distinct v::uuid order by v::uuid) into ids from jsonb_array_elements_text((t.output->'createdContactIds') || (t.output->'existingContactIds')) x(v);
 exception when invalid_text_representation then raise exception 'CONTACT_SNAPSHOT_OUTPUT_INVALID'; end;
 if ids is null or cardinality(ids)>100 then raise exception 'CONTACT_SNAPSHOT_CANDIDATES_INVALID'; end if;
 select * into d from public.backlink_domains where id=a.domain_id and workspace_id=p_workspace;
 if not found then raise exception 'CONTACT_SNAPSHOT_DOMAIN_INVALID'; end if;
 select * into o from public.backlink_opportunities where id=a.opportunity_id and workspace_id=p_workspace and domain_id=d.id;
 if not found then raise exception 'CONTACT_SNAPSHOT_OPPORTUNITY_INVALID'; end if;
 -- Filter BEFORE contact, eligibility, observation and context reads. Validate the raw source first.
 v_effective := ids;
 if p_anchor is not null then
  v_context := public._backlink_contact_selection_context_internal(p_workspace,p_task,p_anchor);
  if v_context->>'opportunityId' is distinct from o.id::text or v_context->>'promotionApplicationId' is distinct from a.id::text
     or jsonb_array_length(v_context->'lineage') >= 5 then raise exception 'CONTACT_SELECTION_CONTEXT_INVALID'; end if;
  select coalesce(array_agg(x::uuid order by x::uuid),array[]::uuid[]) into v_consumed
    from jsonb_array_elements_text(v_context->'consumedContactIds') q(x);
  if not v_consumed <@ ids then raise exception 'CONTACT_SELECTION_CONTEXT_INVALID'; end if;
  select coalesce(array_agg(x order by x),array[]::uuid[]) into v_effective from unnest(ids) q(x) where not x=any(v_consumed);
 end if;
 foreach ident in array v_effective loop
  select * into c from public.backlink_contacts where id=ident and workspace_id=p_workspace and domain_id=d.id;
  if not found then raise exception 'CONTACT_SNAPSHOT_CANDIDATE_INVALID'; end if;
  eligibility := public._backlink_contact_selection_eligibility_internal(p_workspace,ident,o.id);
  if eligibility->>'status' not in ('ELIGIBLE','INELIGIBLE') then raise exception 'CONTACT_SNAPSHOT_ELIGIBILITY_UNKNOWN'; end if;
  if exists(select 1 from public.backlink_contact_observations ob left join public.backlink_contact_observation_context ctx on ctx.observation_id=ob.id
    where ob.workspace_id=p_workspace and ob.domain_id=d.id and ob.opportunity_id=o.id and ob.contact_id=ident and ob.source_task_id=t.id and ctx.observation_id is null) then
    raise exception 'CONTACT_SNAPSHOT_OBSERVATION_INCOMPLETE';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',ob.id,'workspaceId',ob.workspace_id,'domainId',ob.domain_id,'opportunityId',ob.opportunity_id,'contactId',ob.contact_id,'sourceTaskId',ob.source_task_id,'sourceUrl',ob.source_url,'kind',ob.observation_type,'email',ob.facts->>'value','observedAt',ob.collected_at,'roleTitle',ctx.role_title,'context',ctx.context_text,'extractorVersion',ctx.extractor_version,'contentFingerprint',ctx.content_fingerprint,'fingerprint',ctx.context_fingerprint) order by ob.id),'[]'::jsonb) into observations
  from public.backlink_contact_observations ob join public.backlink_contact_observation_context ctx on ctx.observation_id=ob.id
  where ob.workspace_id=p_workspace and ob.domain_id=d.id and ob.opportunity_id=o.id and ob.contact_id=ident and ob.source_task_id=t.id;
  candidates := candidates || jsonb_build_array(jsonb_build_object('id',c.id,'email',c.email_normalized,'status',c.contact_status,'archivedAt',c.archived_at,'doNotContactAt',c.do_not_contact_at,'eligibility',eligibility,'observations',observations));
 end loop;
 v_result := jsonb_build_object('workspaceId',p_workspace,'sourceTaskId',t.id,'sourceRunId',t.run_id,'domainId',d.id,'hostname',d.hostname,'opportunityId',o.id,'targetUrl',o.target_page_url,'pageType',o.page_type,'opportunityType',o.opportunity_type,'referenceTime',v_now,'sourceCandidateIds',to_jsonb(ids),'candidates',candidates);
 if p_anchor is not null then v_result := v_result || jsonb_build_object('effectiveCandidateIds',to_jsonb(v_effective),'candidateContext',v_context); end if;
 return v_result;
end $$;

create function public._backlink_contact_selection_evaluate_internal(p_workspace uuid, p_task uuid, p_now timestamptz, p_anchor uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_policy jsonb := public._backlink_contact_selection_policy_internal();
  s jsonb; c jsonb; o jsonb; elig jsonb; fact jsonb;
  v_host text; v_target text; v_dom uuid; v_opp uuid; v_task uuid;
  v_assess jsonb := '[]'::jsonb;
  v_uncertain boolean := false; v_has_candidates boolean := false;
  v_scores int[] := array[]::int[]; v_ids uuid[] := array[]::uuid[];
  v_id uuid; v_email text; v_status text; v_reasons text[]; v_score int;
  v_ineligible boolean; v_relevance boolean; v_editorial boolean; v_valid boolean; v_contradictory boolean; v_nvalid int;
  v_consistent boolean; v_all_proven boolean; v_proven boolean; v_role text; v_rolekey text; v_roles text[];
  v_generic boolean; v_url_host text; v_when timestamptz; v_ctx jsonb; v_isrole boolean; v_ismkt boolean; v_kind text;
  v_outcome text; v_selected uuid; v_reason text; v_top int; v_second int; v_margin int; v_sel_relevant boolean;
  v_relmap jsonb := '{}'::jsonb;
  v_sorted jsonb;
begin
  begin
    s := public._backlink_contact_selection_snapshot_internal(p_workspace, p_task, p_now, p_anchor);
  exception when others then
    if p_anchor is not null and sqlerrm = 'CONTACT_SELECTION_CONTEXT_INVALID' then
      return jsonb_build_object('outcome','DEFERRED','selectedContactId',null,'policyVersion',v_policy->>'policyVersion',
        'reasonCodes',jsonb_build_array('CONTACT_SELECTION_CONTEXT_INVALID'),'failureKind','context');
    end if;
    return jsonb_build_object('outcome','DEFERRED','selectedContactId',null,'policyVersion',v_policy->>'policyVersion','reasonCodes',jsonb_build_array('CANONICAL_READ_FAILED'),
      'readFailure', case when sqlerrm like 'CONTACT_SNAPSHOT_%' then sqlerrm else 'UNEXPECTED' end);
  end;
  v_host := s->>'hostname'; v_target := s->>'targetUrl'; v_dom := (s->>'domainId')::uuid; v_opp := (s->>'opportunityId')::uuid; v_task := (s->>'sourceTaskId')::uuid;
  -- structural validation mirroring createCanonicalContactSelectionReader (whole snapshot rejected, nothing is scored)
  if coalesce(v_host,'') = '' or coalesce(v_target,'') = '' or coalesce(s->>'pageType','') = '' or coalesce(s->>'opportunityType','') = ''
     or (s->>'workspaceId')::uuid is distinct from p_workspace or v_task is distinct from p_task
     or jsonb_typeof(s->'candidates') <> 'array' or jsonb_array_length(s->'candidates') <> jsonb_array_length(case when p_anchor is null then s->'sourceCandidateIds' else s->'effectiveCandidateIds' end)
     or jsonb_array_length(s->'candidates') not between (case when p_anchor is null then 1 else 0 end) and 100 then
    return jsonb_build_object('outcome','DEFERRED','selectedContactId',null,'policyVersion',v_policy->>'policyVersion','reasonCodes',jsonb_build_array('CANONICAL_SNAPSHOT_INVALID'));
  end if;
  if p_anchor is not null then
    -- Set equality, not just equal lengths. The scope was derived inside SQL, never supplied by a caller.
    if (select coalesce(jsonb_agg(x order by x),'[]'::jsonb) from jsonb_array_elements_text(s->'effectiveCandidateIds') q(x))
       is distinct from (select coalesce(jsonb_agg(x->>'id' order by x->>'id'),'[]'::jsonb) from jsonb_array_elements(s->'candidates') q(x))
       or (select coalesce(jsonb_agg(x order by x),'[]'::jsonb) from jsonb_array_elements_text(s->'sourceCandidateIds') q(x)
          where not (s->'candidateContext'->'consumedContactIds') ? x)
       is distinct from (select coalesce(jsonb_agg(x order by x),'[]'::jsonb) from jsonb_array_elements_text(s->'effectiveCandidateIds') q(x)) then
      return jsonb_build_object('outcome','DEFERRED','selectedContactId',null,'policyVersion',v_policy->>'policyVersion',
        'reasonCodes',jsonb_build_array('CONTACT_SELECTION_CONTEXT_INVALID'),'failureKind','context');
    end if;
  end if;
  for c in select e from jsonb_array_elements(s->'candidates') as t(e) loop
    if (c->>'status') not in ('verified','unverified','archived','do_not_contact') then
      return jsonb_build_object('outcome','DEFERRED','selectedContactId',null,'policyVersion',v_policy->>'policyVersion','reasonCodes',jsonb_build_array('CANONICAL_SNAPSHOT_INVALID'));
    end if;
    for o in select e from jsonb_array_elements(c->'observations') as t(e) loop
      if (o->>'kind') not in ('mailto','visible_email') or o->>'email' is null or o->>'email' is distinct from c->>'email'
         or o->>'roleTitle' is null or o->>'context' is null or o->>'extractorVersion' is null or o->>'sourceUrl' is null
         or coalesce(o->>'contentFingerprint','') !~ '^[a-f0-9]{64}$' or coalesce(o->>'fingerprint','') !~ '^[a-f0-9]{64}$' or o->>'observedAt' is null then
        return jsonb_build_object('outcome','DEFERRED','selectedContactId',null,'policyVersion',v_policy->>'policyVersion','reasonCodes',jsonb_build_array('CANONICAL_SNAPSHOT_INVALID'));
      end if;
    end loop;
  end loop;

  for c in select e from jsonb_array_elements(s->'candidates') as t(e) order by (e->>'id') collate "C" loop
    v_has_candidates := true;
    v_id := (c->>'id')::uuid; v_email := c->>'email'; v_status := c->>'status'; elig := c->'eligibility';
    v_reasons := array[]::text[];
    v_ineligible := (c->>'archivedAt') is not null or v_status in ('archived','do_not_contact') or (c->>'doNotContactAt') is not null
      or elig->'reasons' ? 'ARCHIVED' or elig->'reasons' ? 'DO_NOT_CONTACT' or elig->'reasons' ? 'RECIPIENT_SUPPRESSED'
      or elig->'reasons' ? 'PRIOR_SOLICITATION' or elig->'reasons' ? 'PRIOR_ATTEMPT' or elig->'reasons' ? 'OUTREACH_DUPLICATE'
      or elig->>'status' <> 'ELIGIBLE';
    if v_ineligible then
      v_assess := v_assess || jsonb_build_array(jsonb_build_object('contactId', v_id, 'score', null, 'reasons', jsonb_build_array('CONTACT_INELIGIBLE')));
      continue;
    end if;
    -- observations: same short-circuit `every` and role/relevance accumulation as the adapter
    select coalesce(array_agg(regexp_replace(e->>'roleTitle', '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g') order by e->>'id'), array[]::text[]) into v_roles from jsonb_array_elements(c->'observations') as t(e);
    select count(distinct case when r ~ '^[A-Za-z0-9 ]*$' then lower(r) else r end) <= 1 into v_consistent from unnest(v_roles) as u(r);
    v_relevance := false; v_editorial := false; v_all_proven := true;
    for o in select e from jsonb_array_elements(c->'observations') as t(e) order by (e->>'id') collate "C" loop
      v_proven := false;
      begin
        v_url_host := public._backlink_contact_selection_https_host(o->>'sourceUrl');
        v_ctx := (o->>'context')::jsonb;
        if v_url_host is not null and v_url_host = v_host and jsonb_typeof(v_ctx) = 'object'
           and (o->>'workspaceId')::uuid = p_workspace and (o->>'domainId')::uuid = v_dom and (o->>'opportunityId')::uuid = v_opp
           and (o->>'sourceTaskId')::uuid = v_task and (o->>'contactId')::uuid = v_id and o->>'email' = v_email
           and o->>'extractorVersion' = v_policy->>'extractorVersion'
           and jsonb_typeof(v_ctx->'email') = 'string' and v_ctx->>'email' = o->>'email'
           and jsonb_typeof(v_ctx->'jobTitle') = 'string' and v_ctx->>'jobTitle' = o->>'roleTitle' then
          v_proven := true;
        end if;
      exception when others then v_proven := false;
      end;
      if not v_proven then v_all_proven := false; exit; end if;
      v_role := regexp_replace(o->>'roleTitle', '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g');
      v_isrole := v_role ~ '^[A-Za-z ]+$' and lower(v_role) in ('editor','editorial director','editor in chief');
      v_ismkt := v_role ~ '^[A-Za-z ]+$' and lower(v_role) = 'marketing manager';
      v_editorial := v_editorial or v_isrole;
      v_relevance := v_relevance or ((v_isrole or v_ismkt) and jsonb_typeof(v_ctx->'organizationUrl') = 'string' and v_ctx->>'organizationUrl' = 'https://' || v_host
                                     and jsonb_typeof(v_ctx->'subjectUrl') = 'string' and v_ctx->>'subjectUrl' = v_target);
    end loop;
    if not v_consistent then v_relevance := false; v_editorial := false; end if;
    v_valid := v_all_proven and v_consistent;
    -- selector: only trusted observations are visible to it when the adapter accepted them all
    v_nvalid := 0; v_contradictory := false;
    if v_valid then
      for o in select e from jsonb_array_elements(c->'observations') as t(e) loop
        v_when := (o->>'observedAt')::timestamptz;
        if v_when > p_now or p_now - v_when > make_interval(days => (v_policy->>'maxEvidenceAgeDays')::int) then
          v_contradictory := true;
        else
          v_nvalid := v_nvalid + 1;
        end if;
      end loop;
    end if;
    if v_email is null or v_email <> lower(btrim(v_email)) or v_email !~ '^[!-~]+$' or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then v_reasons := array_append(v_reasons, 'EMAIL_MISSING_OR_INVALID'::text); end if;
    v_generic := v_email is null or lower(v_email) ~ '^(info|contact|hello|support)@';
    if v_generic and not v_editorial then v_reasons := array_append(v_reasons, 'GENERIC_ROLE_UNPROVEN'::text); end if;
    if v_contradictory then v_reasons := array_append(v_reasons, 'OBSERVATION_INVALID_OR_CONTRADICTORY'::text); end if;
    if v_nvalid = 0 then v_reasons := array_append(v_reasons, 'TRUSTED_CURRENT_EMAIL_EVIDENCE_MISSING'::text); end if;
    if split_part(coalesce(v_email,''), '@', 2) is distinct from v_host then v_reasons := array_append(v_reasons, 'COMPANY_DOMAIN_UNPROVEN'::text); end if;
    if cardinality(v_reasons) > 0 then
      v_uncertain := true;
      v_assess := v_assess || jsonb_build_array(jsonb_build_object('contactId', v_id, 'score', null, 'reasons', to_jsonb(v_reasons)));
      continue;
    end if;
    v_score := (case when v_relevance then (v_policy->'weights'->>'relevance')::int else 0 end)
             + (case when v_editorial then (v_policy->'weights'->>'editorialRole')::int else 0 end)
             + (v_policy->'weights'->>'emailBase')::int + (v_policy->'weights'->>'officialSource')::int + (v_policy->'weights'->>'coherence')::int;
    v_assess := v_assess || jsonb_build_array(jsonb_build_object('contactId', v_id, 'score', v_score, 'reasons', jsonb_build_array('SCORE_COMPUTED')));
    v_scores := v_scores || v_score; v_ids := v_ids || v_id;
    v_relmap := v_relmap || jsonb_build_object(v_id::text, v_relevance);
  end loop;

  -- rank: score desc, id asc (stable on the id-sorted assessments, as in R1)
  v_top := null; v_second := null; v_selected := null;
  select r.sc, r.id into v_top, v_selected from (select unnest(v_scores) as sc, unnest(v_ids) as id) r order by r.sc desc, r.id::text collate "C" limit 1;
  select r.sc into v_second from (select unnest(v_scores) as sc, unnest(v_ids) as id) r order by r.sc desc, r.id::text collate "C" offset 1 limit 1;
  v_outcome := 'DEFERRED'; v_reason := 'INSUFFICIENT_EVIDENCE';
  if not v_has_candidates or (v_top is null and not v_uncertain) then v_outcome := 'BLOCKED'; v_reason := 'NO_ADMISSIBLE_CANDIDATE'; v_selected := null;
  elsif v_uncertain then v_reason := 'UNCERTAIN_CANDIDATES'; v_selected := null;
  elsif v_top < (v_policy->>'minScore')::int then v_reason := 'SCORE_BELOW_THRESHOLD'; v_selected := null;
  elsif v_second is not null and v_top - v_second < (v_policy->>'minMargin')::int then v_reason := 'GAP_BELOW_THRESHOLD'; v_selected := null;
  else
    v_outcome := 'AUTO_SELECTED'; v_reason := case when v_second is null then 'SINGLE_ADMISSIBLE_CANDIDATE' else 'THRESHOLD_AND_GAP_MET' end;
  end if;
  v_margin := case when v_second is null then null else v_top - v_second end;
  if v_outcome = 'AUTO_SELECTED' then
    v_sel_relevant := coalesce((v_relmap->>(v_selected::text))::boolean, false);
    if not v_sel_relevant then
      return jsonb_build_object('outcome','DEFERRED','selectedContactId',null,'policyVersion',v_policy->>'policyVersion','reasonCodes',jsonb_build_array('OPPORTUNITY_RELEVANCE_UNPROVEN'),
        'snapshotDigest', encode(sha256(convert_to((s - 'referenceTime')::text, 'UTF8')), 'hex'), 'referenceTime', p_now);
    end if;
  end if;
  select coalesce(jsonb_agg(a order by (a->>'contactId') collate "C"), '[]'::jsonb) into v_sorted from jsonb_array_elements(v_assess) as t(a);
  return jsonb_build_object('outcome', v_outcome, 'selectedContactId', v_selected, 'policyVersion', v_policy->>'policyVersion', 'reasonCodes', jsonb_build_array(v_reason),
    'assessments', v_sorted, 'topScore', v_top, 'margin', v_margin, 'minScore', (v_policy->>'minScore')::int, 'minMargin', (v_policy->>'minMargin')::int,
    'maxEvidenceAgeDays', (v_policy->>'maxEvidenceAgeDays')::int, 'referenceTime', p_now,
    'snapshotDigest', encode(sha256(convert_to((s - 'referenceTime')::text, 'UTF8')), 'hex'))
    || case when p_anchor is null then '{}'::jsonb else jsonb_build_object('candidateContext',s->'candidateContext',
      'selectedObservationIds',(select coalesce(jsonb_agg(ob->>'id' order by ob->>'id'),'[]'::jsonb)
        from jsonb_array_elements(s->'candidates') q(ca)
        cross join lateral jsonb_array_elements(ca->'observations') z(ob) where ca->>'id'=v_selected::text)) end;
end $$;

-- Historical entry points retain their shape and exact initial snapshot/digest contract.
create or replace function public._backlink_contact_selection_snapshot_internal(p_workspace uuid,p_task uuid,p_now timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
 select public._backlink_contact_selection_snapshot_internal(p_workspace,p_task,p_now,NULL::uuid)
$$;
create or replace function public._backlink_contact_selection_evaluate_internal(p_workspace uuid,p_task uuid,p_now timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
 select public._backlink_contact_selection_evaluate_internal(p_workspace,p_task,p_now,NULL::uuid)
$$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- B. Durable continuation registry, one row per predecessor decision, plus an immutable history.
--   pending               exclusion recorded, decision not yet written (recovery point after an interruption); listed
--   retry_scheduled       technical failure; at most five retries with delay min(60 s * 2^(n-1), 1 h), then supervision
--   deferred              the authoritative evaluator answered DEFERRED; listed once due (+24 h); at most 5 such retries
--   continued             TERMINAL: successor decision written
--   blocked               TERMINAL: BLOCKED by the evaluator, or human decision / outreach found at write time
--   supervision_required  TERMINAL for automation: retries exhausted or an inconsistency that needs a human look
-- ---------------------------------------------------------------------------------------------------------------------------
create table public.backlink_auto_contact_continuations (
  predecessor_decision_id uuid primary key references public.backlink_auto_contact_decisions(id),
  workspace_id uuid not null references public.workspaces(id),
  source_resolution_task_id uuid not null references public.automation_tasks(id),
  opportunity_id uuid not null references public.backlink_opportunities(id),
  predecessor_chain_depth integer not null check (predecessor_chain_depth between 1 and 4),
  trigger_resume_state text not null check (trigger_resume_state in ('resumed','alternative_required')),
  evidence_verification_id uuid not null,
  excluded_email_fingerprint text not null check (excluded_email_fingerprint ~ '^[a-f0-9]{64}$'),
  exclusion_id uuid not null references public.backlink_contact_exclusions(id),
  state text not null check (state in ('pending','retry_scheduled','deferred','continued','blocked','supervision_required')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  consecutive_temporary_count integer not null default 0 check (consecutive_temporary_count between 0 and 5),
  deferred_retry_count integer not null default 0 check (deferred_retry_count between 0 and 5),
  last_reason_codes jsonb not null default '[]'::jsonb check (pg_catalog.jsonb_typeof(last_reason_codes) = 'array'),
  last_outcome text check (last_outcome is null or last_outcome in ('AUTO_SELECTED','DEFERRED','BLOCKED')),
  last_snapshot_digest text check (last_snapshot_digest is null or last_snapshot_digest ~ '^[a-f0-9]{64}$'),
  last_attempt_at timestamptz,
  next_attempt_at timestamptz,
  successor_decision_id uuid unique references public.backlink_auto_contact_decisions(id),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  terminal_at timestamptz,
  check ((state in ('retry_scheduled','deferred')) = (next_attempt_at is not null)),
  check ((state = 'continued') = (successor_decision_id is not null)),
  check ((state in ('continued','blocked','supervision_required')) = (terminal_at is not null))
);
create index backlink_auto_contact_continuations_queue_idx on public.backlink_auto_contact_continuations (workspace_id, state, next_attempt_at);

create table public.backlink_auto_contact_continuation_events (
  id bigint generated always as identity primary key,
  predecessor_decision_id uuid not null references public.backlink_auto_contact_decisions(id),
  workspace_id uuid not null references public.workspaces(id),
  from_state text,
  to_state text not null,
  reason_codes jsonb not null check (pg_catalog.jsonb_typeof(reason_codes) = 'array'),
  deferred_retry_count integer not null,
  technical_retry_count integer not null default 0 check(technical_retry_count between 0 and 5),
  next_attempt_at timestamptz,
  successor_decision_id uuid,
  producer text not null,
  created_at timestamptz not null default pg_catalog.clock_timestamp()
);
create index backlink_auto_contact_continuation_events_idx on public.backlink_auto_contact_continuation_events (predecessor_decision_id, id);

create function public._guard_backlink_auto_contact_continuation() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'AUTO_CONTACT_CONTINUATION_HISTORY_IMMUTABLE'; end if;
  if tg_table_name = 'backlink_auto_contact_continuation_events' then raise exception 'AUTO_CONTACT_CONTINUATION_HISTORY_IMMUTABLE'; end if;
  if tg_op = 'INSERT' then
    if new.state <> 'pending' or new.attempt_count <> 0 or new.deferred_retry_count <> 0 or new.consecutive_temporary_count <> 0 then raise exception 'AUTO_CONTACT_CONTINUATION_INITIAL_STATE_INVALID'; end if;
    return new;
  end if;
  if old.state in ('continued','blocked','supervision_required') then raise exception 'AUTO_CONTACT_CONTINUATION_TERMINAL'; end if;
  if new.predecessor_decision_id <> old.predecessor_decision_id or new.workspace_id <> old.workspace_id
     or new.source_resolution_task_id <> old.source_resolution_task_id or new.opportunity_id <> old.opportunity_id
     or new.predecessor_chain_depth <> old.predecessor_chain_depth or new.trigger_resume_state <> old.trigger_resume_state
     or new.evidence_verification_id <> old.evidence_verification_id or new.excluded_email_fingerprint <> old.excluded_email_fingerprint
     or new.exclusion_id <> old.exclusion_id or new.created_at <> old.created_at then
    raise exception 'AUTO_CONTACT_CONTINUATION_IDENTITY_IMMUTABLE';
  end if;
  if new.deferred_retry_count < old.deferred_retry_count or new.attempt_count < old.attempt_count then
    raise exception 'AUTO_CONTACT_CONTINUATION_COUNTER_REGRESSION';
  end if;
  return new;
end $$;
create trigger trg_backlink_auto_contact_continuations_guard before insert or update or delete on public.backlink_auto_contact_continuations
  for each row execute function public._guard_backlink_auto_contact_continuation();
create trigger trg_backlink_auto_contact_continuation_events_guard before update or delete on public.backlink_auto_contact_continuation_events
  for each row execute function public._guard_backlink_auto_contact_continuation();

alter table public.backlink_auto_contact_continuations enable row level security;
alter table public.backlink_auto_contact_continuation_events enable row level security;
revoke all on public.backlink_auto_contact_continuations, public.backlink_auto_contact_continuation_events from public, anon, authenticated, service_role;
revoke all on sequence public.backlink_auto_contact_continuation_events_id_seq from public, anon, authenticated, service_role;

-- R3 durable stop/anomaly inbox. Identity + first detection are immutable; notes are append-only.
-- One notice per decision/reason/category: an anomaly first seen as repairable and later closing the work definitively
-- keeps both facts. 'repairable' = automation can still proceed if canonical data is repaired or a retry succeeds;
-- 'definitive_stop' and the specific stop categories = nothing is reactivated automatically. No close/reopen/reset RPC.
create table public.backlink_auto_contact_continuation_notices (
 id bigint generated always as identity primary key,
 workspace_id uuid not null,
 decision_id uuid not null references public.backlink_auto_contact_decisions(id),
 reason text not null,
 category text not null check(category in ('protected_stop','contact_limit','business_limit','technical_limit','repairable','no_candidate','definitive_stop')),
 first_detected_at timestamptz not null default pg_catalog.clock_timestamp(),
 unique(workspace_id,decision_id,reason,category)
);
-- Ordered workspace pagination uses this index; the PK alone cannot bound a workspace page.
create index backlink_auto_contact_notice_page on public.backlink_auto_contact_continuation_notices(workspace_id,id);
create table public.backlink_auto_contact_continuation_notes (
 id bigint generated always as identity primary key,
 notice_id bigint not null references public.backlink_auto_contact_continuation_notices(id),
 request_key uuid not null,
 note text not null check(char_length(note) between 1 and 2000),
 producer text not null,
 created_at timestamptz not null default pg_catalog.clock_timestamp(),
 unique(notice_id,request_key)
);
alter table public.backlink_auto_contact_continuation_notices enable row level security;
alter table public.backlink_auto_contact_continuation_notes enable row level security;
revoke all on public.backlink_auto_contact_continuation_notices,public.backlink_auto_contact_continuation_notes from public,anon,authenticated,service_role;
revoke all on sequence public.backlink_auto_contact_continuation_notices_id_seq,public.backlink_auto_contact_continuation_notes_id_seq from public,anon,authenticated,service_role;
create trigger continuation_notice_immutable before update or delete on public.backlink_auto_contact_continuation_notices
 for each row execute function public.reject_backlink_auto_decision_mutation();
create trigger continuation_note_immutable before update or delete on public.backlink_auto_contact_continuation_notes
 for each row execute function public.reject_backlink_auto_decision_mutation();

create function public._backlink_auto_contact_continuation_notice(p_workspace uuid,p_decision uuid,p_reason text,p_definitive boolean default false)
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
 if not exists(select 1 from public.backlink_auto_contact_decisions d where d.id=p_decision and d.workspace_id=p_workspace) then
  raise exception 'AUTO_CONTACT_CONTINUATION_SCOPE_INVALID';
 end if;
 insert into public.backlink_auto_contact_continuation_notices(workspace_id,decision_id,reason,category)
 values(p_workspace,p_decision,p_reason,case
  when p_reason in ('HUMAN_DECISION_EXISTS','OUTREACH_EXISTS') then 'protected_stop'
  when p_reason='CHAIN_LIMIT_REACHED' then 'contact_limit'
  when p_reason='DEFERRED_RETRIES_EXHAUSTED' then 'business_limit'
  when p_reason='TECHNICAL_RETRIES_EXHAUSTED' then 'technical_limit'
  when p_reason='NO_ADMISSIBLE_CANDIDATE' then 'no_candidate'
  when p_definitive then 'definitive_stop' else 'repairable' end)
 on conflict(workspace_id,decision_id,reason,category) do nothing;
end $$;

-- ORCHESTRATOR-02 stops and supervision flags enter the same inbox. Observability only: no resume state, delay or
-- eligibility rule changes. An alternative_required row that satisfies D11 is NOT a stop (it feeds the continuation).
create function public._backlink_auto_contact_resume_stop_record(p_workspace uuid,p_decision uuid,p_state text,p_reasons jsonb,p_supervision text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare v_reason text;
begin
 if p_supervision is not null then
  perform public._backlink_auto_contact_continuation_notice(p_workspace,p_decision,p_supervision,false);
 end if;
 if p_state='refused' then
  perform public._backlink_auto_contact_continuation_notice(p_workspace,p_decision,coalesce(p_reasons->>0,'UNCLASSIFIED_STOP'),true);
 elsif p_state='alternative_required' then
  select q.reason into v_reason from pg_catalog.jsonb_array_elements_text(p_reasons) with ordinality q(reason,n)
   where q.reason not like 'EVALUATION\_%' and q.reason not in ('MAILBOX_UNDELIVERABLE','EVIDENCE_EXPIRED') order by q.n limit 1;
  if v_reason is null and not p_reasons ? 'MAILBOX_UNDELIVERABLE' then v_reason := coalesce(p_reasons->>0,'UNCLASSIFIED_STOP'); end if;
  if v_reason is not null then
   perform public._backlink_auto_contact_continuation_notice(p_workspace,p_decision,v_reason,true);
  end if;
 end if;
end $$;
-- N-5, FAIL CLOSED on purpose: no exception handler. If the notice cannot be written, the whole resume transition rolls
-- back, so a stop is never lost silently. SQL then persists NOTHING for that call (no counter, no delay).
-- CONTRACT REQUIRED FROM ALT-01-C-02-B: treat a raising begin/complete/record_resume_error call as a per-decision
-- failure; at most one call per decision and per tick; bounded client-side backoff and a bounded number of consecutive
-- failures, then operator escalation; never let such a decision take every slot of the resume queue (the SQL queue
-- cannot skip it, since nothing was persisted: a durable skip needs an additive SQL change in C-02-B).
create function public._backlink_auto_contact_resume_stop_notice() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
 perform public._backlink_auto_contact_resume_stop_record(new.workspace_id,new.decision_id,new.state,new.last_reason_codes,new.supervision_reason);
 return null;
end $$;
create trigger trg_backlink_auto_contact_resume_stop_notice after insert or update on public.backlink_auto_contact_decision_resumes
 for each row execute function public._backlink_auto_contact_resume_stop_notice();
-- Rows stopped or flagged before this migration: recorded once, resume rows untouched.
do $$ declare s record; begin
 for s in select x.workspace_id,x.decision_id,x.state,x.last_reason_codes,x.supervision_reason
   from public.backlink_auto_contact_decision_resumes x
   where x.state in ('refused','alternative_required') or x.supervision_reason is not null order by x.created_at,x.decision_id loop
  perform public._backlink_auto_contact_resume_stop_record(s.workspace_id,s.decision_id,s.state,s.last_reason_codes,s.supervision_reason);
 end loop;
end $$;

create function public.list_backlink_auto_contact_continuation_stops(p_workspace uuid,p_limit integer,p_after_id bigint)
returns table(notice_id bigint,decision_id uuid,category text,reason text,first_detected_at timestamptz,continuation_state text)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if p_workspace is null or p_limit is null or p_limit not between 1 and 100 or p_after_id is null or p_after_id<0 then raise exception 'AUTO_CONTACT_CONTINUATION_INVALID_INPUT'; end if;
 return query select n.id,n.decision_id,n.category,n.reason,n.first_detected_at,c.state
 from public.backlink_auto_contact_continuation_notices n left join public.backlink_auto_contact_continuations c on c.predecessor_decision_id=n.decision_id
 where n.workspace_id=p_workspace and n.id>p_after_id order by n.id limit p_limit;
end $$;
create function public.record_backlink_auto_contact_continuation_note(p_workspace uuid,p_notice bigint,p_request_key uuid,p_note text)
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare v_id bigint; v_note text;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if p_request_key is null or p_note is null or char_length(p_note) not between 1 and 2000
 or not exists(select 1 from public.backlink_auto_contact_continuation_notices n where n.id=p_notice and n.workspace_id=p_workspace) then
  raise exception 'AUTO_CONTACT_CONTINUATION_INVALID_INPUT'; end if;
 insert into public.backlink_auto_contact_continuation_notes(notice_id,request_key,note,producer)
 values(p_notice,p_request_key,p_note,session_user) on conflict(notice_id,request_key) do nothing returning id into v_id;
 if v_id is null then
  select n.id,n.note into v_id,v_note from public.backlink_auto_contact_continuation_notes n where n.notice_id=p_notice and n.request_key=p_request_key;
  if v_note is distinct from p_note then raise exception 'AUTO_CONTACT_CONTINUATION_NOTE_CONFLICT'; end if;
 end if;
 return v_id;
end $$;
create function public.list_backlink_auto_contact_continuation_notes(p_workspace uuid,p_notice bigint,p_after_id bigint,p_limit integer)
returns table(note_id bigint,note text,producer text,created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if p_limit is null or p_limit not between 1 and 100 or p_after_id is null or p_after_id<0
 or not exists(select 1 from public.backlink_auto_contact_continuation_notices n where n.id=p_notice and n.workspace_id=p_workspace) then raise exception 'AUTO_CONTACT_CONTINUATION_INVALID_INPUT'; end if;
 return query select n.id,n.note,n.producer,n.created_at from public.backlink_auto_contact_continuation_notes n
 where n.notice_id=p_notice and n.id>p_after_id order by n.id limit p_limit;
end $$;

-- single state-transition point (internal): updates the row and appends the event
create function public._backlink_auto_contact_continuation_transition(
  p_predecessor uuid, p_state text, p_reasons jsonb, p_next timestamptz, p_attempted boolean, p_temporary boolean,
  p_deferred boolean default false, p_outcome text default null, p_digest text default null, p_successor uuid default null
) returns public.backlink_auto_contact_continuations
language plpgsql volatile security definer set search_path = '' as $$
declare r public.backlink_auto_contact_continuations%rowtype; v_now timestamptz; v_from text; v_technical integer;
begin
  select x.consecutive_temporary_count into v_technical from public.backlink_auto_contact_continuations x where x.predecessor_decision_id=p_predecessor for update;
  v_now := pg_catalog.clock_timestamp(); -- N-3: effective time, read after the row lock
  -- Initial technical failure schedules retry #1; failure on retry #5 is terminal.
  if p_temporary and v_technical >= 5 then
    p_state := 'supervision_required'; p_next := null;
    p_reasons := '["TECHNICAL_RETRIES_EXHAUSTED"]'::jsonb || p_reasons;
  end if;
  select x.state into v_from from public.backlink_auto_contact_continuations x where x.predecessor_decision_id = p_predecessor;
  update public.backlink_auto_contact_continuations x set
      state = p_state,
      attempt_count = x.attempt_count + case when p_attempted then 1 else 0 end,
      consecutive_temporary_count = case when p_temporary then least(x.consecutive_temporary_count + 1,5)
        when p_outcome in ('AUTO_SELECTED','DEFERRED','BLOCKED') and not (p_state = 'supervision_required' and p_outcome = 'AUTO_SELECTED') then 0
        else x.consecutive_temporary_count end,
      deferred_retry_count = x.deferred_retry_count + case when p_deferred then 1 else 0 end,
      last_reason_codes = p_reasons,
      last_outcome = coalesce(p_outcome, x.last_outcome),
      last_snapshot_digest = coalesce(p_digest, x.last_snapshot_digest),
      last_attempt_at = case when p_attempted then v_now else x.last_attempt_at end,
      next_attempt_at = p_next,
      successor_decision_id = p_successor,
      updated_at = v_now,
      terminal_at = case when p_state in ('continued','blocked','supervision_required') then v_now else null end
    where x.predecessor_decision_id = p_predecessor
    returning x.* into r;
  insert into public.backlink_auto_contact_continuation_events(predecessor_decision_id, workspace_id, from_state, to_state, reason_codes,
      deferred_retry_count, technical_retry_count, next_attempt_at, successor_decision_id, producer)
    values (p_predecessor, r.workspace_id, v_from, p_state, p_reasons, r.deferred_retry_count, r.consecutive_temporary_count, r.next_attempt_at, r.successor_decision_id, session_user);
  if r.state in ('blocked','supervision_required') then
    perform public._backlink_auto_contact_continuation_notice(r.workspace_id,p_predecessor,coalesce(p_reasons->>0,'UNCLASSIFIED_STOP'),true);
  end if;
  return r;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- C. The single definition of an admissible continuation (listing, preparation and writer all use it). Read only.
-- Workspace enablement is checked by the callers.
-- ---------------------------------------------------------------------------------------------------------------------------
create function public._backlink_auto_contact_continuation_check(
  p_workspace uuid, p_decision uuid, out o_code text, out o_verification_id uuid, out o_fingerprint text, out o_resume_state text
) language plpgsql stable security definer set search_path = '' as $$
declare d public.backlink_auto_contact_decisions%rowtype; r public.backlink_auto_contact_decision_resumes%rowtype; v_contact_reasons jsonb;
begin
  select * into d from public.backlink_auto_contact_decisions x where x.id = p_decision and x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED';
  if not found then o_code := 'DECISION_NOT_FOUND'; return; end if;
  if exists (select 1 from public.backlink_auto_contact_decisions s where s.supersedes_decision_id = d.id) then o_code := 'ALREADY_CONTINUED'; return; end if;
  if exists (select 1 from public.backlink_contact_selection_decisions h where h.workspace_id = p_workspace and h.source_resolution_task_id = d.source_resolution_task_id) then
    o_code := 'HUMAN_DECISION_EXISTS'; return;
  end if;
  select * into r from public.backlink_auto_contact_decision_resumes x where x.decision_id = d.id and x.workspace_id = p_workspace;
  if not found or r.state not in ('resumed','alternative_required') then o_code := 'TRIGGER_NOT_ELIGIBLE'; return; end if;
  if r.state = 'alternative_required' then
    -- D11: only MAILBOX_UNDELIVERABLE, optionally EVIDENCE_EXPIRED; canonical proof is checked below.
    select coalesce(pg_catalog.jsonb_agg(t.e), '[]'::jsonb) into v_contact_reasons
      from pg_catalog.jsonb_array_elements_text(r.last_reason_codes) t(e) where t.e not like 'EVALUATION\_%';
    if not (v_contact_reasons ? 'MAILBOX_UNDELIVERABLE')
       or exists (select 1 from jsonb_array_elements_text(v_contact_reasons) q(reason)
          where reason not in ('MAILBOX_UNDELIVERABLE','EVIDENCE_EXPIRED')) then o_code := 'TRIGGER_NOT_ELIGIBLE'; return; end if;
  end if;
  o_resume_state := r.state;
  o_fingerprint := public._backlink_auto_contact_decision_fingerprint(d.id);
  if o_fingerprint is null then o_code := 'DECISION_ADDRESS_UNPROVEN'; return; end if;
  -- canonical proof: an undeliverable verification of THIS address in THIS workspace, carried by a contact of this workspace
  select v.id into o_verification_id from public.backlink_contact_mailbox_verifications v
    join public.backlink_contacts c on c.id = v.contact_id and c.workspace_id = v.workspace_id
    where v.workspace_id = p_workspace and v.email_fingerprint = o_fingerprint and v.result = 'undeliverable'
    order by (v.contact_id = d.selected_contact_id) desc, v.checked_at asc, v.id asc
    limit 1;
  if o_verification_id is null then o_code := 'UNDELIVERABLE_PROOF_MISSING'; return; end if;
  if exists (select 1 from public.backlink_outreach u where u.workspace_id = p_workspace and u.opportunity_id = d.opportunity_id) then
    o_code := 'OUTREACH_EXISTS'; return;
  end if;
  if d.chain_depth >= 5 then o_code := 'CHAIN_LIMIT_REACHED'; return; end if;
  o_code := 'ELIGIBLE';
end $$;

-- FUTURE ORCHESTRATOR CONTRACT (SQL-only foundation; no TypeScript wiring in this migration):
-- 1. Drain list_candidates(workspace, tick_remaining) first. Each READY attempt uses one tick slot.
-- 2. Discovery examines <= min(100, configured_scan_budget) historical rows independently; its
--    ELIGIBLE rows may be prepared only with remaining tick slots. Never execute two full action budgets.
-- 3. PREPARATION: begin_..._continuation_preparation -> COMMIT. Only READY carries a token (5 min lease).
--    prepare_..._continuation(workspace,predecessor,token) -> COMMIT. If that call raised or its transaction was lost
--    (statement_timeout, cancellation, network), ROLLBACK then record_..._preparation_error with the SAME token.
--    A lost reply replays the token. SUSPENDED / NOT_ELIGIBLE / ALREADY_PREPARED / IN_PROGRESS / NOT_DUE / TERMINAL
--    carry no token and consume nothing.
-- 4. EXECUTION: begin_..._continuation_attempt -> COMMIT, then writer(workspace,predecessor,token) -> COMMIT.
--    On a rolled-back writer call, report_error with that SAME token. Lost replies replay the token.
--    An unreturned token is recovered only by lease expiry, never by reopening a run (D7 excluded).
--    One technical series (D10) spans both phases: the preparation count moves into the registry row.
--    A disabled workspace suspends both phases and never consumes that series.
-- 5. Stops/notes pages use exclusive after_id cursors (start 0); repeat full inbox sweeps to include
--    notices committed concurrently with an earlier page. A stable population is traversed completely.
-- 6. N-6, DEFERRED TO ALT-01-C-02-B. An error raised BEFORE a token exists (begin_..._preparation, begin_..._attempt)
--    or by discover_... persists nothing: no counter, no delay, and a raising discovery page keeps its cursor, so the
--    next call meets the same row. C-02-B must bound this: one such call per decision / workspace and per tick, its own
--    backoff and consecutive-error ceiling with operator escalation, the prepared lane and other workspaces served
--    independently, and no failing discovery page monopolising the tick. Skipping the failing row durably requires an
--    additive SQL change in C-02-B (per-row isolation recording a notice, then advancing the cursor).
-- 7. ADMISSIBILITY_UNPROVEN (prepare / begin_preparation / report): nothing was charged and the token stays open.
--    Retry the report (or prepare) with the same token on a later tick. Lease expiry alone closes nothing: after it,
--    begin_..._preparation closes the token only if admissibility can then be established; while it cannot, it returns
--    ADMISSIBILITY_UNPROVEN again and the token stays open.
-- Technical constants: scan/page cap 100, lease 5 min, lock wait 5 s, fact lock retries 120*25 ms.
-- Discovery freezes a high-water mark per sweep; new arrivals wait for the next sweep. No timestamp
-- cutoff drops old decisions. A cursor reset is discovery bookkeeping, NEVER a retry-budget reset.
-- R3 prepared lane only. Discovery cannot take these slots. Chronological due time,
-- not NULLS FIRST, prevents new pending rows overtaking old due retries. Active leases are skipped.
create function public.list_backlink_auto_contact_continuation_candidates(p_workspace uuid,p_limit integer)
returns table(predecessor_decision_id uuid,source_resolution_task_id uuid,opportunity_id uuid,chain_depth integer,continuation_state text)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if p_workspace is null or p_limit is null or p_limit not between 1 and 100 then raise exception 'AUTO_CONTACT_CONTINUATION_INVALID_INPUT'; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
 return query select c.predecessor_decision_id,c.source_resolution_task_id,c.opportunity_id,c.predecessor_chain_depth,c.state
 from public.backlink_auto_contact_continuations c
 where c.workspace_id=p_workspace and c.terminal_at is null and (c.next_attempt_at is null or c.next_attempt_at<=pg_catalog.clock_timestamp())
 and not exists(select 1 from public.backlink_auto_contact_continuation_attempts a where a.predecessor_decision_id=c.predecessor_decision_id
   and a.result is null and a.lease_until>pg_catalog.clock_timestamp())
 order by coalesce(c.next_attempt_at,c.created_at),c.predecessor_decision_id limit p_limit;
end $$;

-- Compatibility first page; the cursor RPC list_..._stops is the exhaustive interface.
create function public.list_backlink_auto_contact_continuation_supervision(p_workspace uuid,p_limit integer)
returns table(predecessor_decision_id uuid,source_resolution_task_id uuid,opportunity_id uuid,chain_depth integer,supervision_reason text,supervision_since timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if p_workspace is null or p_limit is null or p_limit not between 1 and 100 then raise exception 'AUTO_CONTACT_CONTINUATION_INVALID_INPUT'; end if;
 return query select d.id,d.source_resolution_task_id,d.opportunity_id,d.chain_depth,n.reason,n.first_detected_at
 from public.backlink_auto_contact_continuation_notices n join public.backlink_auto_contact_decisions d on d.id=n.decision_id and d.workspace_id=n.workspace_id
 where n.workspace_id=p_workspace order by n.id limit p_limit;
end $$;

-- Historical discovery is a separate, bounded circular scan. Cursor advances over EVERY examined
-- AUTO_SELECTED row, even inadmissible ones. At end-of-range reset; the next call revisits old decisions.
-- At most p_limit (1..100) checks per call; one scan owner per workspace, no blocking on another scan.
-- The seek index is necessary: existing source/lineage indexes cannot bound (workspace,created_at,id).
create index backlink_auto_contact_discovery_seek on public.backlink_auto_contact_decisions(workspace_id,created_at,id) where outcome='AUTO_SELECTED';
create table public.backlink_auto_contact_discovery_cursors (
 workspace_id uuid primary key,
 after_created_at timestamptz,
 after_id uuid,
 sweep_until_created_at timestamptz,
 sweep_until_id uuid,
 check((sweep_until_created_at is null)=(sweep_until_id is null)),
 check((after_created_at is null)=(after_id is null))
);
alter table public.backlink_auto_contact_discovery_cursors enable row level security;
revoke all on public.backlink_auto_contact_discovery_cursors from public,anon,authenticated,service_role;
create function public.discover_backlink_auto_contact_continuations(p_workspace uuid,p_limit integer)
returns table(decision_id uuid,disposition text)
language plpgsql volatile security definer set search_path = '' as $$
declare v_after timestamptz; v_id uuid; v_until timestamptz; v_until_id uuid; d public.backlink_auto_contact_decisions%rowtype; k record; v_n integer:=0;
 v_prev text:=pg_catalog.current_setting('lock_timeout');
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation')<>'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 if p_workspace is null or p_limit is null or p_limit not between 1 and 100 then raise exception 'AUTO_CONTACT_CONTINUATION_INVALID_INPUT'; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_continuation:discovery:'||p_workspace::text,0)) then return; end if;
 perform pg_catalog.set_config('lock_timeout','5s',true);
 insert into public.backlink_auto_contact_discovery_cursors(workspace_id) values(p_workspace) on conflict do nothing;
 select c.after_created_at,c.after_id,c.sweep_until_created_at,c.sweep_until_id into v_after,v_id,v_until,v_until_id
 from public.backlink_auto_contact_discovery_cursors c where c.workspace_id=p_workspace;
 -- Fixed high-water mark: an endless arrival stream cannot prevent revisiting old decisions.
 if v_until is null then
  select x.created_at,x.id into v_until,v_until_id from public.backlink_auto_contact_decisions x
  where x.workspace_id=p_workspace and x.outcome='AUTO_SELECTED' order by x.created_at desc,x.id desc limit 1;
  update public.backlink_auto_contact_discovery_cursors c set sweep_until_created_at=v_until,sweep_until_id=v_until_id where c.workspace_id=p_workspace;
 end if;
 for d in select x.* from public.backlink_auto_contact_decisions x
  where x.workspace_id=p_workspace and x.outcome='AUTO_SELECTED'
    and (x.created_at,x.id)<=(v_until,v_until_id)
    and (v_after is null or (x.created_at,x.id)>(v_after,v_id))
  order by x.created_at,x.id limit p_limit loop
  v_n:=v_n+1;
  update public.backlink_auto_contact_discovery_cursors c set after_created_at=d.created_at,after_id=d.id where c.workspace_id=p_workspace;
  if exists(select 1 from public.backlink_auto_contact_decisions x where x.supersedes_decision_id=d.id)
    or exists(select 1 from public.backlink_auto_contact_continuations c where c.predecessor_decision_id=d.id) then continue; end if;
  -- Detect missing proof independently of trigger readiness; never invent an address or exclusion.
  if public._backlink_auto_contact_decision_fingerprint(d.id) is null then
   perform public._backlink_auto_contact_continuation_notice(p_workspace,d.id,'DECISION_ADDRESS_UNPROVEN');
   return query select d.id,'DECISION_ADDRESS_UNPROVEN'::text; continue;
  end if;
  begin
   perform public._backlink_contact_selection_context_internal(p_workspace,d.source_resolution_task_id,d.id);
  exception when others then
   if sqlerrm<>'CONTACT_SELECTION_CONTEXT_INVALID' then raise; end if;
   perform public._backlink_auto_contact_continuation_notice(p_workspace,d.id,'CONTACT_SELECTION_CONTEXT_INVALID');
   return query select d.id,'CONTACT_SELECTION_CONTEXT_INVALID'::text; continue;
  end;
  if exists(select 1 from public.backlink_auto_contact_preparation_retries x where x.predecessor_decision_id=d.id
    and (x.terminal_at is not null or x.next_attempt_at>pg_catalog.clock_timestamp())) then continue; end if;
  select * into k from public._backlink_auto_contact_continuation_check(p_workspace,d.id);
  if k.o_code in ('HUMAN_DECISION_EXISTS','OUTREACH_EXISTS','CHAIN_LIMIT_REACHED','DECISION_ADDRESS_UNPROVEN') then
   perform public._backlink_auto_contact_continuation_notice(p_workspace,d.id,k.o_code);
  end if;
  return query select d.id,k.o_code;
 end loop;
 if v_n<p_limit then
  update public.backlink_auto_contact_discovery_cursors c set after_created_at=null,after_id=null,sweep_until_created_at=null,sweep_until_id=null where c.workspace_id=p_workspace;
 end if;
 perform pg_catalog.set_config('lock_timeout',v_prev,true);
end $$;

-- Technical preparation failures need a budget even before canonical exclusion/registry creation.
-- This is NOT a continuation and carries no manufactured proof. Only the synchronous prepare RPC writes it.
create table public.backlink_auto_contact_preparation_retries (
 predecessor_decision_id uuid primary key references public.backlink_auto_contact_decisions(id),
 workspace_id uuid not null,
 retry_count integer not null check(retry_count between 1 and 5),
 next_attempt_at timestamptz,
 terminal_at timestamptz,
 last_reason text not null,
 check((terminal_at is null)=(next_attempt_at is not null))
);
alter table public.backlink_auto_contact_preparation_retries enable row level security;
revoke all on public.backlink_auto_contact_preparation_retries from public,anon,authenticated,service_role;
create function public._backlink_auto_contact_preparation_failure(p_workspace uuid,p_decision uuid,p_reason text)
returns public.backlink_auto_contact_preparation_retries
language plpgsql volatile security definer set search_path = '' as $$
declare r public.backlink_auto_contact_preparation_retries%rowtype;
begin
 -- A concurrent/duplicate prepare refusal cannot charge the same due period twice.
 insert into public.backlink_auto_contact_preparation_retries(predecessor_decision_id,workspace_id,retry_count,next_attempt_at,last_reason)
 values(p_decision,p_workspace,1,pg_catalog.clock_timestamp()+public._backlink_auto_contact_resume_backoff(1),p_reason)
 on conflict do nothing returning * into r;
 if r.predecessor_decision_id is not null then return r; end if;
 select * into r from public.backlink_auto_contact_preparation_retries x where x.predecessor_decision_id=p_decision and x.workspace_id=p_workspace for update;
 if r.predecessor_decision_id is null then raise exception 'AUTO_CONTACT_CONTINUATION_SCOPE_INVALID'; end if;
 if r.terminal_at is not null or r.next_attempt_at>pg_catalog.clock_timestamp() then return r; end if;
 update public.backlink_auto_contact_preparation_retries x set
  terminal_at=case when x.retry_count>=5 then pg_catalog.clock_timestamp() end,
  next_attempt_at=case when x.retry_count<5 then pg_catalog.clock_timestamp()+public._backlink_auto_contact_resume_backoff(x.retry_count+1) end,
  retry_count=least(x.retry_count+1,5),last_reason=p_reason
 where x.predecessor_decision_id=p_decision returning * into r;
 if r.terminal_at is not null then
  perform public._backlink_auto_contact_continuation_notice(p_workspace,p_decision,'TECHNICAL_RETRIES_EXHAUSTED');
 end if;
 return r;
end $$;

-- Preparation body: record the canonical exclusion and open the registry row. Idempotent; decides nothing.
-- INTERNAL: no handler and no retry accounting here. Every error propagates to the token wrapper (section D bis), which
-- rolls this body back and charges the one technical series. Registry and eligibility are re-read under the source lock.
create function public._prepare_backlink_auto_contact_continuation_internal(p_workspace uuid, p_predecessor uuid)
returns table(disposition text, continuation_state text, reason_codes jsonb, exclusion_id uuid, next_attempt_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_prev_timeout text := pg_catalog.current_setting('lock_timeout');
  d public.backlink_auto_contact_decisions%rowtype;
  r public.backlink_auto_contact_continuations%rowtype;
  k record; v_exclusion uuid; v_carried integer;
begin
  select * into d from public.backlink_auto_contact_decisions x where x.id = p_predecessor and x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED';
  if not found then
    return query select 'NOT_FOUND'::text, null::text, '["DECISION_NOT_FOUND"]'::jsonb, null::uuid, null::timestamptz; return;
  end if;
  -- bounded: the source lock, then the INSERT of the exclusion (waits for any SHARE holder of backlink_contact_exclusions)
  perform pg_catalog.set_config('lock_timeout', '5s', true);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || p_workspace::text || ':' || d.source_resolution_task_id::text, 0));
  select * into r from public.backlink_auto_contact_continuations x where x.predecessor_decision_id = d.id;
  if found then
    perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
    return query select case when r.terminal_at is null then 'replayed' else 'TERMINAL' end, r.state, r.last_reason_codes, r.exclusion_id, r.next_attempt_at; return;
  end if;
  if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then
    perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
    return query select 'WORKSPACE_AUTONOMY_DISABLED'::text, null::text, '["WORKSPACE_AUTONOMY_DISABLED"]'::jsonb, null::uuid, null::timestamptz; return;
  end if;
  if public._backlink_auto_contact_decision_fingerprint(d.id) is null then
    perform public._backlink_auto_contact_continuation_notice(p_workspace,d.id,'DECISION_ADDRESS_UNPROVEN');
  end if;
  select * into k from public._backlink_auto_contact_continuation_check(p_workspace, d.id);
  if k.o_code <> 'ELIGIBLE' then
    if k.o_code in ('DECISION_ADDRESS_UNPROVEN','CHAIN_LIMIT_REACHED','HUMAN_DECISION_EXISTS','OUTREACH_EXISTS') then
      perform public._backlink_auto_contact_continuation_notice(p_workspace,d.id,k.o_code);
    end if;
    perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
    return query select 'NOT_ELIGIBLE'::text, null::text, pg_catalog.jsonb_build_array(k.o_code), null::uuid, null::timestamptz; return;
  end if;

  perform 1 from public.automation_tasks x where x.id=d.source_resolution_task_id for key share nowait;
  perform 1 from public.backlink_contacts x where x.id=(select v.contact_id from public.backlink_contact_mailbox_verifications v where v.id=k.o_verification_id) for key share nowait;
  perform 1 from public.backlink_opportunities x where x.id=d.opportunity_id for key share nowait;
  perform 1 from public.workspaces x where x.id=p_workspace for key share nowait;
  select e.exclusion_id into v_exclusion from public.record_backlink_mailbox_undeliverable_exclusion(p_workspace, k.o_verification_id) e;
  if v_exclusion is null then raise exception 'AUTO_CONTACT_CONTINUATION_EXCLUSION_NOT_RECORDED'; end if;
  insert into public.backlink_auto_contact_continuations(predecessor_decision_id, workspace_id, source_resolution_task_id, opportunity_id,
      predecessor_chain_depth, trigger_resume_state, evidence_verification_id, excluded_email_fingerprint, exclusion_id, state)
    values (d.id, d.workspace_id, d.source_resolution_task_id, d.opportunity_id, d.chain_depth, k.o_resume_state, k.o_verification_id,
      k.o_fingerprint, v_exclusion, 'pending')
    returning * into r;
  -- same technical series: preparation failures already counted move into the registry row
  select x.retry_count into v_carried from public.backlink_auto_contact_preparation_retries x where x.predecessor_decision_id=d.id;
  if v_carried is not null then
    update public.backlink_auto_contact_continuations x set consecutive_temporary_count=v_carried where x.predecessor_decision_id=d.id returning x.* into r;
  end if;
  insert into public.backlink_auto_contact_continuation_events(predecessor_decision_id, workspace_id, from_state, to_state, reason_codes, deferred_retry_count, technical_retry_count, producer)
    values (d.id, d.workspace_id, null, 'pending', '["MAILBOX_UNDELIVERABLE"]'::jsonb, 0, r.consecutive_temporary_count, session_user);
  perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
  return query select 'created'::text, r.state, '["MAILBOX_UNDELIVERABLE"]'::jsonb, r.exclusion_id, r.next_attempt_at;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- D. Transaction 2: the authoritative continuation writer. The caller supplies identifiers only.
-- Dispositions: created, replayed, NOT_SELECTED, TERMINAL, NOT_DUE, NOT_PREPARED, NOT_FOUND, LOCK_TIMEOUT, RETRY_LATER,
-- WORKSPACE_AUTONOMY_DISABLED.
-- ---------------------------------------------------------------------------------------------------------------------------
create function public._record_authoritative_auto_contact_continuation_internal(p_workspace uuid, p_predecessor uuid)
returns table(disposition text, continuation_state text, successor_decision_id uuid, outcome text, reason_codes jsonb,
  next_attempt_at timestamptz, deferred_retry_count integer, predecessor_chain_depth integer)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_prev_timeout text := pg_catalog.current_setting('lock_timeout');
  v_locked boolean := false; v_try integer; v_now timestamptz; v_key text;
  d public.backlink_auto_contact_decisions%rowtype;
  r public.backlink_auto_contact_continuations%rowtype;
  t public.automation_tasks%rowtype;
  k record; v_eval jsonb; v_reasons jsonb; v_selected uuid; v_selected_fp text; v_obs uuid[]; v_id uuid; v_stop text;
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
  if p_workspace is null or p_predecessor is null then raise exception 'AUTO_CONTACT_CONTINUATION_INVALID_INPUT'; end if;
  select * into d from public.backlink_auto_contact_decisions x where x.id = p_predecessor and x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED';
  if not found then
    return query select 'NOT_FOUND'::text, null::text, null::uuid, null::text, '["DECISION_NOT_FOUND"]'::jsonb, null::timestamptz, null::integer, null::integer; return;
  end if;
  -- server-derived idempotency key: one per predecessor, never chosen by the caller
  v_key := 'auto-contact-selection:' || d.source_resolution_task_id::text || ':after:' || d.id::text || ':v1';

  perform pg_catalog.set_config('lock_timeout', '5s', true);
  begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:idempotency:' || p_workspace::text || ':' || v_key, 0));
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || p_workspace::text || ':' || d.source_resolution_task_id::text, 0));
  exception when lock_not_available then
    perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
    -- schedule the contention only if nobody else is working on the row and it is due
    select * into r from public.backlink_auto_contact_continuations x
      where x.predecessor_decision_id = d.id and x.terminal_at is null
        and (x.next_attempt_at is null or x.next_attempt_at <= pg_catalog.clock_timestamp())
      for update skip locked;
    if found then
      r := public._backlink_auto_contact_continuation_transition(d.id, 'retry_scheduled', '["LOCK_TIMEOUT"]'::jsonb,
        pg_catalog.clock_timestamp() + public._backlink_auto_contact_resume_backoff(r.consecutive_temporary_count + 1), true, true);
    end if;
    return query select 'LOCK_TIMEOUT'::text, r.state, null::uuid, null::text, '["LOCK_TIMEOUT"]'::jsonb, r.next_attempt_at, r.deferred_retry_count, d.chain_depth; return;
  end;

  begin
    select * into r from public.backlink_auto_contact_continuations x where x.predecessor_decision_id = d.id for update;
  exception when lock_not_available then
    perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
    return query select 'LOCK_TIMEOUT'::text, null::text, null::uuid, null::text, '["LOCK_TIMEOUT"]'::jsonb, null::timestamptz, null::integer, d.chain_depth; return;
  end;
  perform pg_catalog.set_config('lock_timeout', v_prev_timeout, true);
  if r.predecessor_decision_id is null then
    return query select 'NOT_PREPARED'::text, null::text, null::uuid, null::text, '["CONTINUATION_NOT_PREPARED"]'::jsonb, null::timestamptz, null::integer, d.chain_depth; return;
  end if;
  if r.terminal_at is not null then
    return query select case when r.state = 'continued' then 'replayed' else 'TERMINAL' end, r.state, r.successor_decision_id, r.last_outcome,
      r.last_reason_codes, r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;
  -- server-side schedule: neither the 24 h deferral nor the backoff can be shortened by calling early
  if r.next_attempt_at is not null and r.next_attempt_at > pg_catalog.clock_timestamp() then
    return query select 'NOT_DUE'::text, r.state, null::uuid, r.last_outcome, r.last_reason_codes, r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;

  -- a disabled workspace suspends the work: no transition, no counter, no schedule change
  if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then
    return query select 'WORKSPACE_AUTONOMY_DISABLED'::text, r.state, null::uuid, r.last_outcome, '["WORKSPACE_AUTONOMY_DISABLED"]'::jsonb,
      r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;

  -- fact-table protection: the root writer's list and order, NOWAIT in a bounded loop (never wait while holding)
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

  if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then
    return query select 'WORKSPACE_AUTONOMY_DISABLED'::text, r.state, null::uuid, r.last_outcome, '["WORKSPACE_AUTONOMY_DISABLED"]'::jsonb,
      r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;
  if not v_locked then
    r := public._backlink_auto_contact_continuation_transition(d.id, 'retry_scheduled', '["RETRY_LATER"]'::jsonb,
      pg_catalog.clock_timestamp() + public._backlink_auto_contact_resume_backoff(r.consecutive_temporary_count + 1), true, true);
    return query select 'RETRY_LATER'::text, r.state, null::uuid, r.last_outcome, r.last_reason_codes, r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;

  -- every precondition again, on a snapshot taken after the locks
  select * into k from public._backlink_auto_contact_continuation_check(p_workspace, d.id);
  if k.o_code in ('HUMAN_DECISION_EXISTS','OUTREACH_EXISTS') then
    r := public._backlink_auto_contact_continuation_transition(d.id, 'blocked', pg_catalog.jsonb_build_array(k.o_code), null, true, false);
    return query select 'TERMINAL'::text, r.state, null::uuid, r.last_outcome, r.last_reason_codes, r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;
  v_stop := null;
  select * into t from public.automation_tasks x where x.id = d.source_resolution_task_id and x.workspace_id = p_workspace
    and x.system = 'backlinks' and x.task_kind = 'backlinks.contact_resolution';
  if k.o_code <> 'ELIGIBLE' then
    v_stop := k.o_code;
  elsif t.id is null or t.input->>'opportunityId' is distinct from d.opportunity_id::text
        or t.input->>'promotionApplicationId' is distinct from d.promotion_application_id::text then
    v_stop := 'SOURCE_SCOPE_INVALID';
  elsif k.o_fingerprint <> r.excluded_email_fingerprint
        or not exists (select 1 from public.backlink_contact_exclusions e where e.id = r.exclusion_id and e.workspace_id = p_workspace
             and e.scope = 'workspace' and e.reason = 'MAILBOX_UNDELIVERABLE' and e.email_fingerprint = k.o_fingerprint) then
    v_stop := 'EXCLUSION_NOT_EFFECTIVE';
  elsif exists (select 1 from public.backlink_auto_contact_decisions a where a.workspace_id = p_workspace and a.idempotency_key = v_key) then
    v_stop := 'IDEMPOTENCY_CONFLICT';
  end if;
  if v_stop is not null then
    r := public._backlink_auto_contact_continuation_transition(d.id, 'supervision_required', pg_catalog.jsonb_build_array(v_stop), null, true, false);
    return query select 'TERMINAL'::text, r.state, null::uuid, r.last_outcome, r.last_reason_codes, r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;

  -- the one authoritative evaluator, with the time taken AFTER the locks
  v_now := pg_catalog.clock_timestamp();
  v_eval := public._backlink_contact_selection_evaluate_internal(p_workspace, d.source_resolution_task_id, v_now, d.id);
  v_reasons := coalesce(v_eval->'reasonCodes', '[]'::jsonb);

  if v_reasons ? 'CONTACT_SELECTION_CONTEXT_INVALID' then
    r := public._backlink_auto_contact_continuation_transition(d.id,'supervision_required',v_reasons,null,true,false);
    return query select 'TERMINAL'::text,r.state,null::uuid,r.last_outcome,r.last_reason_codes,r.next_attempt_at,r.deferred_retry_count,r.predecessor_chain_depth; return;
  end if;
  if v_reasons ?| array['CANONICAL_READ_FAILED','CANONICAL_SNAPSHOT_INVALID']
     or jsonb_typeof(v_eval) is distinct from 'object' or jsonb_typeof(v_eval->'reasonCodes') is distinct from 'array'
     or coalesce(v_eval->>'outcome','') not in ('AUTO_SELECTED','DEFERRED','BLOCKED') then
    if not (v_reasons ?| array['CANONICAL_READ_FAILED','CANONICAL_SNAPSHOT_INVALID']) then v_reasons := '["UNEXPECTED_EVALUATOR_RESULT"]'::jsonb; end if;
    r := public._backlink_auto_contact_continuation_transition(d.id,'retry_scheduled',v_reasons,
      pg_catalog.clock_timestamp()+public._backlink_auto_contact_resume_backoff(r.consecutive_temporary_count+1),true,true);
    return query select 'RETRY_LATER'::text,r.state,null::uuid,r.last_outcome,r.last_reason_codes,r.next_attempt_at,r.deferred_retry_count,r.predecessor_chain_depth; return;
  end if;
  if coalesce(v_eval->>'snapshotDigest','') !~ '^[a-f0-9]{64}$'
     or v_eval->>'policyVersion' is distinct from 'auto-contact-selection-v1'
     or (v_eval->>'outcome'='AUTO_SELECTED' and
       (coalesce(v_eval->>'selectedContactId','') !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
        or jsonb_typeof(v_eval->'selectedObservationIds') is distinct from 'array')) then
    r := public._backlink_auto_contact_continuation_transition(d.id,'retry_scheduled','["UNEXPECTED_EVALUATOR_RESULT"]'::jsonb,
      pg_catalog.clock_timestamp()+public._backlink_auto_contact_resume_backoff(r.consecutive_temporary_count+1),true,true);
    return query select 'RETRY_LATER'::text,r.state,null::uuid,r.last_outcome,r.last_reason_codes,r.next_attempt_at,r.deferred_retry_count,r.predecessor_chain_depth; return;
  end if;
  -- D-03: a valid evaluation alone does NOT end the technical series. Only a successful business transition below
  -- (deferred, blocked, continued, business-limit supervision) resets it, inside the transition itself.
  if v_eval->>'outcome' = 'BLOCKED' then
    r := public._backlink_auto_contact_continuation_transition(d.id, 'blocked', v_reasons, null, true, false, false, 'BLOCKED', v_eval->>'snapshotDigest');
    return query select 'NOT_SELECTED'::text, r.state, null::uuid, r.last_outcome, r.last_reason_codes, r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;
  if v_eval->>'outcome' is distinct from 'AUTO_SELECTED' then
    -- Only a validated business DEFERRED reaches here. D6: five 24 h retries, then supervision.
    if r.deferred_retry_count >= 5 then
      r := public._backlink_auto_contact_continuation_transition(d.id, 'supervision_required',
        '["DEFERRED_RETRIES_EXHAUSTED"]'::jsonb || v_reasons, null, true, false, false, 'DEFERRED', v_eval->>'snapshotDigest');
    else
      r := public._backlink_auto_contact_continuation_transition(d.id, 'deferred', v_reasons,
        pg_catalog.clock_timestamp() + interval '24 hours', true, false, true, 'DEFERRED', v_eval->>'snapshotDigest');
    end if;
    return query select 'NOT_SELECTED'::text, r.state, null::uuid, r.last_outcome, r.last_reason_codes, r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;

  v_selected := (v_eval->>'selectedContactId')::uuid;
  select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(c.email_normalized, 'UTF8')), 'hex') into v_selected_fp
    from public.backlink_contacts c where c.id = v_selected and c.workspace_id = p_workspace;
  -- a contact already selected in this chain, or an address already rejected in it, is never selected again (even renewed)
  v_stop := case
    when exists (select 1 from public._backlink_auto_contact_chain(d.id) c where c.chain_contact_id = v_selected) then 'CHAIN_CONTACT_RESELECTED'
    when v_selected_fp is null
      or exists (select 1 from public._backlink_auto_contact_chain(d.id) c where public._backlink_auto_contact_decision_fingerprint(c.chain_decision_id) = v_selected_fp)
      or exists (select 1 from public.backlink_contact_exclusions e where e.workspace_id = p_workspace and e.email_fingerprint = v_selected_fp
           and (e.scope = 'workspace' or (e.opportunity_id = d.opportunity_id and e.contact_id = v_selected))) then 'EXCLUDED_ADDRESS_SELECTED'
  end;
  if v_stop is not null then
    r := public._backlink_auto_contact_continuation_transition(d.id, 'supervision_required', pg_catalog.jsonb_build_array(v_stop), null, true, false,
      false, 'AUTO_SELECTED', v_eval->>'snapshotDigest');
    return query select 'TERMINAL'::text, r.state, null::uuid, r.last_outcome, r.last_reason_codes, r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth; return;
  end if;

  select coalesce(array_agg(x::uuid order by x::uuid),array[]::uuid[]) into v_obs
    from jsonb_array_elements_text(v_eval->'selectedObservationIds') q(x);
  if cardinality(v_obs)=0 then raise exception 'CONTINUATION_SELECTED_PROOF_MISSING'; end if;
  -- SHARE table locks do not prevent SELECT FOR UPDATE. Acquire the FK row locks explicitly,
  -- NOWAIT, in table-name order before inserting; in particular never wait on mailbox's contact row.
  begin
    perform 1 from public.automation_tasks x where x.id=d.source_resolution_task_id for key share nowait;
    perform 1 from public.backlink_contacts x where x.id=v_selected and x.workspace_id=p_workspace for key share nowait;
    perform 1 from public.backlink_opportunities x where x.id=d.opportunity_id for key share nowait;
    perform 1 from public.backlink_promotion_applications x where x.id=d.promotion_application_id for key share nowait;
    perform 1 from public.workspaces x where x.id=p_workspace for key share nowait;
  exception when lock_not_available or deadlock_detected then
    r := public._backlink_auto_contact_continuation_transition(d.id,'retry_scheduled','["FK_ROW_CONTENTION"]'::jsonb,
      pg_catalog.clock_timestamp()+public._backlink_auto_contact_resume_backoff(r.consecutive_temporary_count+1),true,true);
    return query select 'RETRY_LATER'::text,r.state,null::uuid,r.last_outcome,r.last_reason_codes,r.next_attempt_at,r.deferred_retry_count,r.predecessor_chain_depth; return;
  end;
  insert into public.backlink_auto_contact_decisions(workspace_id, promotion_application_id, opportunity_id, source_resolution_task_id,
      selected_contact_id, outcome, policy_version, score, reasons, observation_ids, facts_fingerprint, producer, idempotency_key,
      supersedes_decision_id, chain_depth)
    values (p_workspace, d.promotion_application_id, d.opportunity_id, d.source_resolution_task_id,
      v_selected, 'AUTO_SELECTED', v_eval->>'policyVersion', (v_eval->>'topScore')::int, v_reasons, v_obs,
      v_eval->>'snapshotDigest', session_user, v_key, d.id, d.chain_depth + 1)
    returning id into v_id;
  insert into public.backlink_auto_contact_decision_events(decision_id, workspace_id, event_type, producer) values (v_id, p_workspace, 'RECORDED', session_user);
  r := public._backlink_auto_contact_continuation_transition(d.id, 'continued', v_reasons, null, true, false, false, 'AUTO_SELECTED', v_eval->>'snapshotDigest', v_id);
  return query select 'created'::text, r.state, r.successor_decision_id, r.last_outcome, r.last_reason_codes, r.next_attempt_at, r.deferred_retry_count, r.predecessor_chain_depth;
end $$;

-- R3 attempt protocol: begin + COMMIT, execute(token), or report_error(token) after rollback.
-- A five-minute lease bounds lost clients; expiring a lease counts ONE technical failure (not D7 run recovery).
-- result is immutable once present, including when a later attempt has already run.
create table public.backlink_auto_contact_continuation_attempts (
 id uuid primary key default pg_catalog.gen_random_uuid(),
 workspace_id uuid not null,
 predecessor_decision_id uuid not null references public.backlink_auto_contact_continuations(predecessor_decision_id),
 created_at timestamptz not null default pg_catalog.clock_timestamp(),
 lease_until timestamptz not null default (pg_catalog.clock_timestamp()+interval '5 minutes'),
 result jsonb,
 completed_at timestamptz,
 check ((result is null)=(completed_at is null))
);
create unique index backlink_auto_contact_one_active_attempt on public.backlink_auto_contact_continuation_attempts(predecessor_decision_id) where result is null;
alter table public.backlink_auto_contact_continuation_attempts enable row level security;
revoke all on public.backlink_auto_contact_continuation_attempts from public,anon,authenticated,service_role;
create function public._guard_backlink_auto_contact_continuation_attempt() returns trigger
language plpgsql set search_path = '' as $$
begin
 if tg_op='DELETE' then raise exception 'CONTINUATION_ATTEMPT_IMMUTABLE'; end if;
 if old.result is not null or new.id<>old.id or new.workspace_id<>old.workspace_id
 or new.predecessor_decision_id<>old.predecessor_decision_id or new.created_at<>old.created_at or new.lease_until<>old.lease_until
 or new.result is null then raise exception 'CONTINUATION_ATTEMPT_IMMUTABLE'; end if;
 return new;
end $$;
create trigger continuation_attempt_guard before update or delete on public.backlink_auto_contact_continuation_attempts
 for each row execute function public._guard_backlink_auto_contact_continuation_attempt();

create function public._backlink_auto_contact_continuation_attempt_failure(p_attempt uuid,p_reason text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare a public.backlink_auto_contact_continuation_attempts%rowtype; r public.backlink_auto_contact_continuations%rowtype; v_result jsonb;
 v_suspended boolean := false;
begin
 -- Callers ALWAYS hold registry -> attempt, never the reverse.
 select * into a from public.backlink_auto_contact_continuation_attempts x where x.id=p_attempt;
 if a.id is null then raise exception 'CONTINUATION_ATTEMPT_NOT_FOUND'; end if;
 if a.result is not null then return a.result; end if;
 select * into r from public.backlink_auto_contact_continuations x where x.predecessor_decision_id=a.predecessor_decision_id for update;
 select * into a from public.backlink_auto_contact_continuation_attempts x where x.id=p_attempt for update;
 if a.result is not null then return a.result; end if;
 v_suspended := r.terminal_at is null and not public._backlink_auto_contact_orchestration_enabled(a.workspace_id);
 if r.terminal_at is null and not v_suspended then
  r := public._backlink_auto_contact_continuation_transition(r.predecessor_decision_id,'retry_scheduled',jsonb_build_array(p_reason),
   pg_catalog.clock_timestamp()+public._backlink_auto_contact_resume_backoff(r.consecutive_temporary_count+1),true,true);
 end if;
 v_result := jsonb_build_object('disposition',case when v_suspended then 'WORKSPACE_AUTONOMY_DISABLED' else 'RETRY_LATER' end,
  'continuation_state',r.state,'successor_decision_id',r.successor_decision_id,
  'outcome',r.last_outcome,'reason_codes',case when v_suspended then '["WORKSPACE_AUTONOMY_DISABLED"]'::jsonb else r.last_reason_codes end,'next_attempt_at',r.next_attempt_at,
  'deferred_retry_count',r.deferred_retry_count,'predecessor_chain_depth',r.predecessor_chain_depth);
 update public.backlink_auto_contact_continuation_attempts x set result=v_result,completed_at=pg_catalog.clock_timestamp() where x.id=a.id;
 return v_result;
end $$;

create function public.begin_backlink_auto_contact_continuation_attempt(p_workspace uuid,p_predecessor uuid)
returns table(disposition text,attempt_id uuid,next_attempt_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
declare r public.backlink_auto_contact_continuations%rowtype; a public.backlink_auto_contact_continuation_attempts%rowtype;
 v_prev text := pg_catalog.current_setting('lock_timeout'); v_result jsonb;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation')<>'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 if p_workspace is null or p_predecessor is null then raise exception 'AUTO_CONTACT_CONTINUATION_INVALID_INPUT'; end if;
 perform pg_catalog.set_config('lock_timeout','5s',true);
 select * into r from public.backlink_auto_contact_continuations x where x.predecessor_decision_id=p_predecessor and x.workspace_id=p_workspace for update;
 if not found then raise exception 'CONTINUATION_NOT_PREPARED'; end if;
 select * into a from public.backlink_auto_contact_continuation_attempts x where x.predecessor_decision_id=p_predecessor and x.result is null for update;
 if a.id is not null then
  if a.lease_until>pg_catalog.clock_timestamp() then
   perform pg_catalog.set_config('lock_timeout',v_prev,true);
   return query select 'IN_PROGRESS'::text,null::uuid,a.lease_until; return;
  end if;
  v_result := public._backlink_auto_contact_continuation_attempt_failure(a.id,'ATTEMPT_LEASE_EXPIRED');
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
  return query select 'EXPIRED'::text,null::uuid,(v_result->>'next_attempt_at')::timestamptz; return;
 end if;
 if r.terminal_at is not null then
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
  return query select 'TERMINAL'::text,null::uuid,null::timestamptz; return;
 end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
  return query select 'SUSPENDED'::text,null::uuid,r.next_attempt_at; return;
 end if;
 if r.next_attempt_at>pg_catalog.clock_timestamp() then
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
  return query select 'NOT_DUE'::text,null::uuid,r.next_attempt_at; return;
 end if;
 insert into public.backlink_auto_contact_continuation_attempts(workspace_id,predecessor_decision_id)
 values(p_workspace,p_predecessor) returning * into a;
 perform pg_catalog.set_config('lock_timeout',v_prev,true);
 return query select 'READY'::text,a.id,a.lease_until;
end $$;

create function public.record_authoritative_backlink_auto_contact_continuation(p_workspace uuid,p_predecessor uuid,p_attempt uuid)
returns table(disposition text,continuation_state text,successor_decision_id uuid,outcome text,reason_codes jsonb,
 next_attempt_at timestamptz,deferred_retry_count integer,predecessor_chain_depth integer)
language plpgsql volatile security definer set search_path = '' as $$
declare a public.backlink_auto_contact_continuation_attempts%rowtype; d public.backlink_auto_contact_decisions%rowtype;
 v_result jsonb; v_prev text := pg_catalog.current_setting('lock_timeout'); v_key text;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation')<>'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 select * into a from public.backlink_auto_contact_continuation_attempts x
 where x.id=p_attempt and x.workspace_id=p_workspace and x.predecessor_decision_id=p_predecessor;
 if not found then raise exception 'CONTINUATION_ATTEMPT_NOT_FOUND'; end if;
 v_result := a.result;
 if v_result is null then
  select * into d from public.backlink_auto_contact_decisions x where x.id=p_predecessor and x.workspace_id=p_workspace;
  v_key := 'auto-contact-selection:' || d.source_resolution_task_id::text || ':after:' || d.id::text || ':v1';
  perform pg_catalog.set_config('lock_timeout','5s',true);
  -- Same ordering as the internal writer. Error reporters never take source/idempotency locks.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:idempotency:' || p_workspace::text || ':' || v_key,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || p_workspace::text || ':' || d.source_resolution_task_id::text,0));
  perform 1 from public.backlink_auto_contact_continuations x where x.predecessor_decision_id=p_predecessor for update;
  select * into a from public.backlink_auto_contact_continuation_attempts x where x.id=p_attempt for update;
  v_result := a.result;
  if v_result is null then
   if a.lease_until<=pg_catalog.clock_timestamp() then
    v_result := public._backlink_auto_contact_continuation_attempt_failure(p_attempt,'ATTEMPT_LEASE_EXPIRED');
   else
    begin
     select to_jsonb(x) into v_result from public._record_authoritative_auto_contact_continuation_internal(p_workspace,p_predecessor) x;
    exception
     when lock_not_available or deadlock_detected then
      v_result := public._backlink_auto_contact_continuation_attempt_failure(p_attempt,'LOCK_CONTENTION');
     when others then
      v_result := public._backlink_auto_contact_continuation_attempt_failure(p_attempt,'CONTINUATION_ERROR');
    end;
    update public.backlink_auto_contact_continuation_attempts x set result=v_result,completed_at=pg_catalog.clock_timestamp()
      where x.id=p_attempt and x.result is null;
   end if;
  end if;
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
 end if;
 return query select x.disposition,x.continuation_state,x.successor_decision_id,x.outcome,x.reason_codes,x.next_attempt_at,x.deferred_retry_count,x.predecessor_chain_depth
 from jsonb_to_record(v_result) as x(disposition text,continuation_state text,successor_decision_id uuid,outcome text,reason_codes jsonb,
 next_attempt_at timestamptz,deferred_retry_count integer,predecessor_chain_depth integer);
end $$;

-- Keep the unpublished two-argument signatures fail-closed. A client must obtain a server token first.
create function public.record_authoritative_backlink_auto_contact_continuation(p_workspace uuid,p_predecessor uuid)
returns table(disposition text,continuation_state text,successor_decision_id uuid,outcome text,reason_codes jsonb,
 next_attempt_at timestamptz,deferred_retry_count integer,predecessor_chain_depth integer)
language plpgsql volatile security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 raise exception 'CONTINUATION_ATTEMPT_TOKEN_REQUIRED';
end $$;
create function public.record_backlink_auto_contact_continuation_error(p_workspace uuid,p_predecessor uuid,p_attempt uuid)
returns table(continuation_state text,next_attempt_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
declare a public.backlink_auto_contact_continuation_attempts%rowtype; v_result jsonb; v_prev text := pg_catalog.current_setting('lock_timeout');
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation')<>'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 select * into a from public.backlink_auto_contact_continuation_attempts x
 where x.id=p_attempt and x.workspace_id=p_workspace and x.predecessor_decision_id=p_predecessor;
 if not found then raise exception 'CONTINUATION_ATTEMPT_NOT_FOUND'; end if;
 v_result := a.result;
 if v_result is null then
  perform pg_catalog.set_config('lock_timeout','5s',true);
  v_result := public._backlink_auto_contact_continuation_attempt_failure(p_attempt,'CONTINUATION_ERROR');
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
 end if;
 return query select v_result->>'continuation_state',(v_result->>'next_attempt_at')::timestamptz;
end $$;
create function public.record_backlink_auto_contact_continuation_error(p_workspace uuid,p_predecessor uuid)
returns table(continuation_state text,next_attempt_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 raise exception 'CONTINUATION_ATTEMPT_TOKEN_REQUIRED';
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- D bis. Token-bound preparation: begin + COMMIT, prepare(token), or report_preparation_error(token) after rollback.
-- A token is issued only for an existing, admissible, due, not yet prepared decision of an enabled workspace.
-- It feeds the SAME technical series as execution (preparation_retries, later carried into the registry row): no second budget.
-- Lock order: advisory 'preparation' (per predecessor; try in begin) -> preparation attempt row -> advisory 'source' -> rows.
-- Failure accounting (N-2) keeps that order: 'source' (5 s) -> SHARE NOWAIT human decisions and outreach -> FOR SHARE
-- NOWAIT workspace control and resume rows. Admissibility is read and the budget charged while all of them are held.
-- ---------------------------------------------------------------------------------------------------------------------------
create table public.backlink_auto_contact_preparation_attempts (
 id uuid primary key default pg_catalog.gen_random_uuid(),
 workspace_id uuid not null,
 predecessor_decision_id uuid not null references public.backlink_auto_contact_decisions(id),
 created_at timestamptz not null default pg_catalog.clock_timestamp(),
 lease_until timestamptz not null default (pg_catalog.clock_timestamp()+interval '5 minutes'),
 result jsonb,
 completed_at timestamptz,
 check ((result is null)=(completed_at is null))
);
create unique index backlink_auto_contact_one_active_preparation on public.backlink_auto_contact_preparation_attempts(predecessor_decision_id) where result is null;
alter table public.backlink_auto_contact_preparation_attempts enable row level security;
revoke all on public.backlink_auto_contact_preparation_attempts from public,anon,authenticated,service_role;
create trigger preparation_attempt_guard before update or delete on public.backlink_auto_contact_preparation_attempts
 for each row execute function public._guard_backlink_auto_contact_continuation_attempt();

-- Closes one unfinished token. A failure is charged only if the decision is PROVABLY still unprepared, enabled and
-- admissible, the proof being held until commit; contention on a prepared, terminal, inadmissible or suspended decision
-- consumes nothing. When it cannot be proven (a lock is unavailable or the check raises), nothing is charged and the
-- token is left OPEN for a later report or begin: durable, recoverable, visible in the inbox.
create function public._backlink_auto_contact_preparation_attempt_failure(p_attempt uuid,p_reason text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare a public.backlink_auto_contact_preparation_attempts%rowtype; r public.backlink_auto_contact_continuations%rowtype;
 v_retry public.backlink_auto_contact_preparation_retries%rowtype; v_code text; v_result jsonb; v_task uuid;
 v_enabled boolean; v_proven boolean := false; v_prev text := pg_catalog.current_setting('lock_timeout');
begin
 -- Callers ALWAYS hold the per-decision 'preparation' advisory lock: only its holder can create the registry row.
 select * into a from public.backlink_auto_contact_preparation_attempts x where x.id=p_attempt for update;
 if a.id is null then raise exception 'CONTINUATION_PREPARATION_ATTEMPT_NOT_FOUND'; end if;
 if a.result is not null then return a.result; end if;
 select * into r from public.backlink_auto_contact_continuations x where x.predecessor_decision_id=a.predecessor_decision_id;
 if r.predecessor_decision_id is not null then
  v_result := jsonb_build_object('disposition',case when r.terminal_at is null then 'replayed' else 'TERMINAL' end,'continuation_state',r.state,
   'reason_codes',r.last_reason_codes,'exclusion_id',r.exclusion_id,'next_attempt_at',r.next_attempt_at);
 elsif not public._backlink_auto_contact_orchestration_enabled(a.workspace_id) then
  v_result := jsonb_build_object('disposition','WORKSPACE_AUTONOMY_DISABLED','continuation_state',null,
   'reason_codes',jsonb_build_array('WORKSPACE_AUTONOMY_DISABLED'),'exclusion_id',null,'next_attempt_at',null);
 else
  select x.source_resolution_task_id into v_task from public.backlink_auto_contact_decisions x
   where x.id=a.predecessor_decision_id and x.workspace_id=a.workspace_id;
  -- Locks taken in this block stay held until commit; if it fails, its subtransaction releases them.
  begin
   perform pg_catalog.set_config('lock_timeout','5s',true);
   perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || a.workspace_id::text || ':' || v_task::text, 0));
   lock table public.backlink_contact_selection_decisions, public.backlink_outreach in share mode nowait;
   perform 1 from public.automation_workspace_controls x where x.workspace_id=a.workspace_id for share nowait;
   perform 1 from public.backlink_auto_contact_decision_resumes x where x.decision_id=a.predecessor_decision_id for share nowait;
   v_enabled := public._backlink_auto_contact_orchestration_enabled(a.workspace_id);
   select c.o_code into v_code from public._backlink_auto_contact_continuation_check(a.workspace_id,a.predecessor_decision_id) c;
   v_proven := true;
  exception when others then
   v_proven := false;
  end;
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
  if not v_proven then
   perform public._backlink_auto_contact_continuation_notice(a.workspace_id,a.predecessor_decision_id,'PREPARATION_ADMISSIBILITY_UNPROVEN');
   return jsonb_build_object('disposition','ADMISSIBILITY_UNPROVEN','continuation_state',null,
    'reason_codes',jsonb_build_array('PREPARATION_ADMISSIBILITY_UNPROVEN'),'exclusion_id',null,'next_attempt_at',null);
  elsif not v_enabled then
   v_result := jsonb_build_object('disposition','WORKSPACE_AUTONOMY_DISABLED','continuation_state',null,
    'reason_codes',jsonb_build_array('WORKSPACE_AUTONOMY_DISABLED'),'exclusion_id',null,'next_attempt_at',null);
  elsif v_code <> 'ELIGIBLE' then
   if v_code in ('DECISION_ADDRESS_UNPROVEN','CHAIN_LIMIT_REACHED','HUMAN_DECISION_EXISTS','OUTREACH_EXISTS') then
    perform public._backlink_auto_contact_continuation_notice(a.workspace_id,a.predecessor_decision_id,v_code);
   end if;
   v_result := jsonb_build_object('disposition','NOT_ELIGIBLE','continuation_state',null,'reason_codes',jsonb_build_array(v_code),'exclusion_id',null,'next_attempt_at',null);
  else
   v_retry := public._backlink_auto_contact_preparation_failure(a.workspace_id,a.predecessor_decision_id,p_reason);
   v_result := jsonb_build_object('disposition','RETRY_LATER',
    'continuation_state',case when v_retry.terminal_at is null then 'retry_scheduled' else 'supervision_required' end,
    'reason_codes',jsonb_build_array(case when v_retry.terminal_at is null then p_reason else 'TECHNICAL_RETRIES_EXHAUSTED' end),
    'exclusion_id',null,'next_attempt_at',v_retry.next_attempt_at);
  end if;
 end if;
 update public.backlink_auto_contact_preparation_attempts x set result=v_result,completed_at=pg_catalog.clock_timestamp() where x.id=a.id;
 return v_result;
end $$;

create function public.begin_backlink_auto_contact_continuation_preparation(p_workspace uuid,p_predecessor uuid)
returns table(disposition text,attempt_id uuid,next_attempt_at timestamptz,reason_codes jsonb)
language plpgsql volatile security definer set search_path = '' as $$
declare a public.backlink_auto_contact_preparation_attempts%rowtype; r public.backlink_auto_contact_continuations%rowtype;
 v_retry public.backlink_auto_contact_preparation_retries%rowtype; k record; v_result jsonb;
 v_prev text := pg_catalog.current_setting('lock_timeout');
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation')<>'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 if p_workspace is null or p_predecessor is null then raise exception 'AUTO_CONTACT_CONTINUATION_INVALID_INPUT'; end if;
 if not exists(select 1 from public.backlink_auto_contact_decisions d where d.id=p_predecessor and d.workspace_id=p_workspace and d.outcome='AUTO_SELECTED') then
  return query select 'NOT_FOUND'::text,null::uuid,null::timestamptz,'["DECISION_NOT_FOUND"]'::jsonb; return;
 end if;
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_continuation:preparation:'||p_workspace::text||':'||p_predecessor::text,0)) then
  return query select 'IN_PROGRESS'::text,null::uuid,null::timestamptz,'["PREPARATION_IN_PROGRESS"]'::jsonb; return;
 end if;
 perform pg_catalog.set_config('lock_timeout','5s',true);
 select * into a from public.backlink_auto_contact_preparation_attempts x where x.predecessor_decision_id=p_predecessor and x.result is null for update;
 if a.id is not null then
  if a.lease_until>pg_catalog.clock_timestamp() then
   perform pg_catalog.set_config('lock_timeout',v_prev,true);
   return query select 'IN_PROGRESS'::text,null::uuid,a.lease_until,'["PREPARATION_IN_PROGRESS"]'::jsonb; return;
  end if;
  v_result := public._backlink_auto_contact_preparation_attempt_failure(a.id,'PREPARATION_LEASE_EXPIRED');
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
  return query select case when v_result->>'disposition'='ADMISSIBILITY_UNPROVEN' then 'ADMISSIBILITY_UNPROVEN' else 'EXPIRED' end,
   null::uuid,(v_result->>'next_attempt_at')::timestamptz,v_result->'reason_codes'; return;
 end if;
 perform pg_catalog.set_config('lock_timeout',v_prev,true);
 select * into r from public.backlink_auto_contact_continuations x where x.predecessor_decision_id=p_predecessor;
 if r.predecessor_decision_id is not null then
  return query select 'ALREADY_PREPARED'::text,null::uuid,r.next_attempt_at,r.last_reason_codes; return;
 end if;
 select * into v_retry from public.backlink_auto_contact_preparation_retries x where x.predecessor_decision_id=p_predecessor and x.workspace_id=p_workspace;
 if v_retry.terminal_at is not null then
  return query select 'TERMINAL'::text,null::uuid,null::timestamptz,'["TECHNICAL_RETRIES_EXHAUSTED"]'::jsonb; return;
 end if;
 if v_retry.next_attempt_at>pg_catalog.clock_timestamp() then
  return query select 'NOT_DUE'::text,null::uuid,v_retry.next_attempt_at,jsonb_build_array(v_retry.last_reason); return;
 end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then
  return query select 'SUSPENDED'::text,null::uuid,null::timestamptz,'["WORKSPACE_AUTONOMY_DISABLED"]'::jsonb; return;
 end if;
 if public._backlink_auto_contact_decision_fingerprint(p_predecessor) is null then
  perform public._backlink_auto_contact_continuation_notice(p_workspace,p_predecessor,'DECISION_ADDRESS_UNPROVEN');
 end if;
 select * into k from public._backlink_auto_contact_continuation_check(p_workspace,p_predecessor);
 if k.o_code <> 'ELIGIBLE' then
  if k.o_code in ('DECISION_ADDRESS_UNPROVEN','CHAIN_LIMIT_REACHED','HUMAN_DECISION_EXISTS','OUTREACH_EXISTS') then
   perform public._backlink_auto_contact_continuation_notice(p_workspace,p_predecessor,k.o_code);
  end if;
  return query select 'NOT_ELIGIBLE'::text,null::uuid,null::timestamptz,jsonb_build_array(k.o_code); return;
 end if;
 insert into public.backlink_auto_contact_preparation_attempts(workspace_id,predecessor_decision_id)
 values(p_workspace,p_predecessor) returning * into a;
 return query select 'READY'::text,a.id,a.lease_until,'[]'::jsonb;
end $$;

create function public.prepare_backlink_auto_contact_continuation(p_workspace uuid,p_predecessor uuid,p_attempt uuid)
returns table(disposition text, continuation_state text, reason_codes jsonb, exclusion_id uuid, next_attempt_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
declare a public.backlink_auto_contact_preparation_attempts%rowtype; v_result jsonb; v_prev text := pg_catalog.current_setting('lock_timeout');
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation')<>'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 select * into a from public.backlink_auto_contact_preparation_attempts x
 where x.id=p_attempt and x.workspace_id=p_workspace and x.predecessor_decision_id=p_predecessor;
 if not found then raise exception 'CONTINUATION_PREPARATION_ATTEMPT_NOT_FOUND'; end if;
 v_result := a.result;
 if v_result is null then
  perform pg_catalog.set_config('lock_timeout','5s',true);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_continuation:preparation:'||p_workspace::text||':'||p_predecessor::text,0));
  select * into a from public.backlink_auto_contact_preparation_attempts x where x.id=p_attempt for update;
  v_result := a.result;
  if v_result is null then
   if a.lease_until<=pg_catalog.clock_timestamp() then
    v_result := public._backlink_auto_contact_preparation_attempt_failure(p_attempt,'PREPARATION_LEASE_EXPIRED');
   else
    begin
     select to_jsonb(x) into v_result from public._prepare_backlink_auto_contact_continuation_internal(p_workspace,p_predecessor) x;
    exception
     when lock_not_available or deadlock_detected then
      v_result := public._backlink_auto_contact_preparation_attempt_failure(p_attempt,'LOCK_CONTENTION');
     when others then
      v_result := public._backlink_auto_contact_preparation_attempt_failure(p_attempt,'PREPARATION_ERROR');
    end;
    -- an unproven failure leaves the token open (N-2)
    update public.backlink_auto_contact_preparation_attempts x set result=v_result,completed_at=pg_catalog.clock_timestamp()
      where x.id=p_attempt and x.result is null and v_result->>'disposition' is distinct from 'ADMISSIBILITY_UNPROVEN';
   end if;
  end if;
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
 end if;
 return query select x.disposition,x.continuation_state,x.reason_codes,x.exclusion_id,x.next_attempt_at
 from jsonb_to_record(v_result) as x(disposition text,continuation_state text,reason_codes jsonb,exclusion_id uuid,next_attempt_at timestamptz);
end $$;

-- External report, for what SQL cannot intercept (statement_timeout, cancellation, lost transaction). Server token only.
create function public.record_backlink_auto_contact_continuation_preparation_error(p_workspace uuid,p_predecessor uuid,p_attempt uuid)
returns table(continuation_state text,reason_codes jsonb,next_attempt_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
declare a public.backlink_auto_contact_preparation_attempts%rowtype; v_result jsonb; v_prev text := pg_catalog.current_setting('lock_timeout');
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation')<>'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 select * into a from public.backlink_auto_contact_preparation_attempts x
 where x.id=p_attempt and x.workspace_id=p_workspace and x.predecessor_decision_id=p_predecessor;
 if not found then raise exception 'CONTINUATION_PREPARATION_ATTEMPT_NOT_FOUND'; end if;
 v_result := a.result;
 if v_result is null then
  perform pg_catalog.set_config('lock_timeout','5s',true);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_continuation:preparation:'||p_workspace::text||':'||p_predecessor::text,0));
  v_result := public._backlink_auto_contact_preparation_attempt_failure(p_attempt,'PREPARATION_ERROR');
  perform pg_catalog.set_config('lock_timeout',v_prev,true);
 end if;
 return query select v_result->>'continuation_state',v_result->'reason_codes',(v_result->>'next_attempt_at')::timestamptz;
end $$;

-- Keep the unpublished two-argument preparation signature fail-closed.
create function public.prepare_backlink_auto_contact_continuation(p_workspace uuid,p_predecessor uuid)
returns table(disposition text, continuation_state text, reason_codes jsonb, exclusion_id uuid, next_attempt_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;
 raise exception 'CONTINUATION_PREPARATION_TOKEN_REQUIRED';
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- E. ORCHESTRATOR-01: preserve result shape, report the leaf and take the actual source lock
-- before the report lock so selection/continuation/report arbitration uses the same source key.
-- ---------------------------------------------------------------------------------------------------------------------------
create or replace function public.record_backlink_auto_contact_selection_attempt(
  p_workspace uuid, p_task uuid, p_disposition text, p_outcome text, p_reason_codes jsonb
) returns table(state text, next_attempt_at timestamptz, attempt_count integer, effective_decision_kind text, effective_decision_id uuid)
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_prev public.backlink_auto_contact_selection_attempts%rowtype;
  v_cat text; v_state text; v_next timestamptz; v_consec integer; v_count integer;
  v_human uuid; v_auto uuid; v_prev_timeout text := pg_catalog.current_setting('lock_timeout');
begin
  if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_ORCHESTRATION_FORBIDDEN'; end if;
  if p_workspace is null or p_task is null or p_disposition is null or p_reason_codes is null or jsonb_typeof(p_reason_codes) <> 'array'
     or (p_outcome is not null and p_outcome not in ('AUTO_SELECTED','DEFERRED','BLOCKED')) then
    raise exception 'AUTO_CONTACT_ORCHESTRATION_INVALID_INPUT';
  end if;
  if not exists (select 1 from public.automation_tasks t where t.id = p_task and t.workspace_id = p_workspace and t.system = 'backlinks' and t.task_kind = 'backlinks.contact_resolution') then
    raise exception 'AUTO_CONTACT_ORCHESTRATION_SCOPE_INVALID';
  end if;
  -- serialised with the writer, the continuation writer and the human RPC on the same source when that lock is free
  -- within 5 s. On timeout the report is still recorded exactly as before (ORCHESTRATOR-01 contract: committed
  -- decisions only, serialised on the report lock), so a contended source always receives its server-side schedule.
  perform pg_catalog.set_config('lock_timeout','5s',true);
  begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:source:' || p_workspace::text || ':' || p_task::text, 0));
  exception when lock_not_available then null;
  end;
  perform pg_catalog.set_config('lock_timeout',v_prev_timeout,true);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_selection:attempt:' || p_workspace::text || ':' || p_task::text, 0));
  select h.id into v_human from public.backlink_contact_selection_decisions h where h.workspace_id = p_workspace and h.source_resolution_task_id = p_task;
  select a.id into v_auto from public.backlink_auto_contact_decisions a where a.workspace_id = p_workspace and a.source_resolution_task_id = p_task and a.outcome = 'AUTO_SELECTED'
    and not exists (select 1 from public.backlink_auto_contact_decisions s where s.supersedes_decision_id = a.id);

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
  -- N-3: read the clock after every lock wait, so that waiting never shortens the scheduled delay
  v_now := pg_catalog.clock_timestamp();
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

-- R3 ORCH uses the same predecessor anchor in validation AND both diagnostic reads.
create or replace function public.prepare_backlink_auto_contact_decision_resume(p_workspace uuid, p_decision uuid)
returns table(status text, reason_codes jsonb, source_autonomy_run_id uuid, source_resolution_task_id uuid, promotion_application_id uuid,
  domain_id uuid, opportunity_id uuid, selected_contact_id uuid)
language plpgsql stable security definer set search_path = '' as $$
declare
  d public.backlink_auto_contact_decisions%rowtype;
  t public.automation_tasks%rowtype;
  a public.backlink_promotion_applications%rowtype;
  v_domain uuid; v_eval jsonb; v_anchor uuid;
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
  begin
    select x.predecessor_decision_id into v_anchor from public._backlink_contact_selection_resume_anchor_internal(p_workspace,d.id) x;
  exception when others then
    if sqlerrm<>'CONTACT_SELECTION_CONTEXT_INVALID' then raise; end if;
    return query select 'REFUSED'::text,'["CONTACT_SELECTION_CONTEXT_INVALID"]'::jsonb,
      null::uuid,d.source_resolution_task_id,null::uuid,null::uuid,null::uuid,null::uuid; return;
  end;
  v_eval := public._backlink_contact_selection_evaluate_internal(p_workspace, d.source_resolution_task_id, pg_catalog.clock_timestamp(), v_anchor);
  if v_eval->>'outcome' is distinct from 'AUTO_SELECTED' or v_eval->>'selectedContactId' is distinct from d.selected_contact_id::text then
    return query select 'REFUSED'::text,
      jsonb_build_array('REVALIDATION_FAILED', coalesce(v_eval->>'outcome', 'NONE')) || coalesce(v_eval->'reasonCodes', '[]'::jsonb),
      null::uuid, d.source_resolution_task_id, null::uuid, null::uuid, null::uuid, null::uuid; return;
  end if;
  return query select 'READY'::text, '[]'::jsonb, t.run_id, t.id, d.promotion_application_id, v_domain, d.opportunity_id, d.selected_contact_id;
end $$;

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
  p record; v_snap jsonb; v_cand jsonb; v_reasons text[] := array[]::text[]; v_fresh boolean; v_mismatch boolean; v_temp text; v_eval jsonb; v_anchor uuid;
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
    begin
      select x.predecessor_decision_id into v_anchor from public._backlink_contact_selection_resume_anchor_internal(p_workspace,d.id) x;
    exception when others then
      if sqlerrm<>'CONTACT_SELECTION_CONTEXT_INVALID' then raise; end if;
      r := public._backlink_auto_contact_resume_transition(d.id,'refused','["CONTACT_SELECTION_CONTEXT_INVALID"]'::jsonb,null,true,false);
      return query select 'REFUSED'::text,r.last_reason_codes,r.state,null::timestamptz,r.attempt_count,
        null::uuid,d.source_resolution_task_id,null::uuid,null::uuid,null::uuid,null::uuid,null::uuid,null::uuid; return;
    end;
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
        v_snap := public._backlink_contact_selection_snapshot_internal(p_workspace, d.source_resolution_task_id, pg_catalog.clock_timestamp(), v_anchor);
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
          v_eval := public._backlink_contact_selection_evaluate_internal(p_workspace, d.source_resolution_task_id, pg_catalog.clock_timestamp(), v_anchor);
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


-- ---------------------------------------------------------------------------------------------------------------------------
-- F. ACL closure and verification (D-01). Distinct checks, all fail closed:
--   complete    every identity of the exact inventory exists;
--   closed      no overload, referencing function, trigger function, owned sequence or view escapes the inventory; at
--               installation, nothing this migration created or replaced escapes it (catalogue comparison);
--   explicit    pg ACL entries on every object of this migration: owner, plus EXECUTE (not grantable) for the writer RPCs;
--   escalation  no application role may be, or become, a superuser or the object owner;
--   server      no application role may be a direct or indirect member of the roles granting operating-system level
--               access (pg_execute_server_program, pg_write_server_files, pg_read_server_files: each can bypass every
--               SQL privilege), nor carry REPLICATION itself (physical copy of every file);
--   effective   direct, inherited and SET ROLE reachable privileges of application roles, of every role they belong to
--               (predefined roles such as pg_read_all_data included) and of every role belonging to them.
-- Application roles: anon, authenticated, service_role, authenticator, norixo_*. A predefined or platform role that is
-- unrelated to them is outside this boundary (pg_read_all_data holds SELECT on everything by design). Superusers, the
-- owner, and non-application members of the owner role are administration principals: they already hold every right.
-- ---------------------------------------------------------------------------------------------------------------------------
-- THE inventory: exact identity of every function (full signature, canonical regprocedure text), table and sequence this
-- migration creates or replaces, and whether the writer may execute it. Identities are strings: PostgreSQL does not
-- truncate them, so a name over 63 bytes, a typo or a changed signature matches nothing and fails closed below.
create function public._backlink_auto_contact_continuation_expected_objects()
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
  ('sequence','public.backlink_auto_contact_continuation_notices_id_seq',false)
$$;

-- Catalogue view of that inventory: only the objects found under exactly that identity.
create function public._backlink_auto_contact_continuation_protected_objects()
returns table(object_kind text, object_oid oid, object_name text, object_owner oid, writer_rpc boolean, object_acl aclitem[])
language sql stable set search_path = '' as $$
 select e.object_kind, p.oid, p.oid::regprocedure::text, p.proowner, e.writer_rpc,
   coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
 from public._backlink_auto_contact_continuation_expected_objects() e
 join pg_catalog.pg_proc p on p.pronamespace = 'public'::regnamespace and p.oid::regprocedure::text = e.object_identity
 where e.object_kind = 'function'
 union all
 select e.object_kind, c.oid, c.oid::regclass::text, c.relowner, e.writer_rpc,
   coalesce(c.relacl, pg_catalog.acldefault((case when c.relkind='S' then 's' else 'r' end)::"char", c.relowner))
 from public._backlink_auto_contact_continuation_expected_objects() e
 join pg_catalog.pg_class c on c.relnamespace = 'public'::regnamespace and c.oid::regclass::text = e.object_identity
   and c.relkind = (case e.object_kind when 'table' then 'r' when 'sequence' then 'S' end)::"char"
$$;

create function public._backlink_auto_contact_continuation_assert_acl() returns void
language plpgsql stable set search_path = '' as $$
declare v_writer oid; v_bad record;
begin
 select r.oid into v_writer from pg_catalog.pg_roles r
  where r.rolname='norixo_auto_contact_selection_writer' and r.rolcanlogin and not r.rolsuper and not r.rolbypassrls;

 -- complete: every inventoried identity exists exactly as written
 select e.object_kind, e.object_identity into v_bad from public._backlink_auto_contact_continuation_expected_objects() e
 where not exists(select 1 from public._backlink_auto_contact_continuation_protected_objects() o
   where o.object_kind = e.object_kind and o.object_name = e.object_identity)
 limit 1;
 if found then raise exception 'CONTINUATION_PROTECTED_OBJECT_MISSING: % %', v_bad.object_kind, v_bad.object_identity; end if;

 -- closed: nothing tied to the inventory by exact catalogue relations is left outside it
 select u.object_identity into v_bad from (
  -- another overload of an inventoried function name
  select true as is_function, p.oid as object_oid, p.oid::regprocedure::text as object_identity from pg_catalog.pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname in (select q.proname
     from public._backlink_auto_contact_continuation_protected_objects() o join pg_catalog.pg_proc q on q.oid = o.object_oid
     where o.object_kind = 'function')
  union all
  -- a function of any user schema whose body names an inventoried table
  select true, p.oid, p.oid::regprocedure::text from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   join public._backlink_auto_contact_continuation_protected_objects() o on o.object_kind = 'table'
   join pg_catalog.pg_class c on c.oid = o.object_oid and pg_catalog.strpos(p.prosrc, c.relname::text) > 0
   where n.nspname not like 'pg\_%' and n.nspname <> 'information_schema'
  union all
  -- a trigger function of an inventoried table (the historical immutability trigger excepted)
  select true, p.oid, p.oid::regprocedure::text from pg_catalog.pg_trigger t join pg_catalog.pg_proc p on p.oid = t.tgfoid
   join public._backlink_auto_contact_continuation_protected_objects() o on o.object_kind = 'table' and o.object_oid = t.tgrelid
   where not t.tgisinternal and p.oid::regprocedure::text <> 'public.reject_backlink_auto_decision_mutation()'
  union all
  -- a sequence owned by an inventoried table
  select false, c.oid, c.oid::regclass::text from pg_catalog.pg_depend d join pg_catalog.pg_class c on c.oid = d.objid and c.relkind = 'S'
   join public._backlink_auto_contact_continuation_protected_objects() o on o.object_kind = 'table' and o.object_oid = d.refobjid
   where d.classid = 'pg_catalog.pg_class'::regclass and d.refclassid = 'pg_catalog.pg_class'::regclass and d.deptype in ('a','i')
  union all
  -- a view or rule reading an inventoried table from another relation
  select false, c.oid, c.oid::regclass::text from pg_catalog.pg_depend d join pg_catalog.pg_rewrite w on w.oid = d.objid
   join pg_catalog.pg_class c on c.oid = w.ev_class
   join public._backlink_auto_contact_continuation_protected_objects() o on o.object_kind = 'table' and o.object_oid = d.refobjid
   where d.classid = 'pg_catalog.pg_rewrite'::regclass and d.refclassid = 'pg_catalog.pg_class'::regclass and c.oid <> d.refobjid
 ) u
 where not exists(select 1 from public._backlink_auto_contact_continuation_protected_objects() o
   where o.object_oid = u.object_oid and (o.object_kind = 'function') = u.is_function)
 limit 1;
 if found then raise exception 'CONTINUATION_PROTECTED_OBJECT_UNLISTED: %', v_bad.object_identity; end if;

 select o.object_name, a.grantee, a.privilege_type into v_bad
 from public._backlink_auto_contact_continuation_protected_objects() o cross join lateral pg_catalog.aclexplode(o.object_acl) a
 where a.grantee <> o.object_owner
   and not (o.writer_rpc and coalesce(a.grantee = v_writer, false) and a.privilege_type = 'EXECUTE' and not a.is_grantable)
 limit 1;
 if found then
  raise exception 'CONTINUATION_UNEXPECTED_EXPLICIT_ACL: % grantee=% %', v_bad.object_name, v_bad.grantee, v_bad.privilege_type;
 end if;

 select o.object_name into v_bad
 from public._backlink_auto_contact_continuation_protected_objects() o join pg_catalog.pg_attribute t on t.attrelid = o.object_oid
 where o.object_kind <> 'function' and t.attacl is not null limit 1;
 if found then raise exception 'CONTINUATION_UNEXPECTED_COLUMN_ACL: %', v_bad.object_name; end if;

 select s.rolname as application_role, t.rolname as reachable_role into v_bad
 from pg_catalog.pg_roles s join pg_catalog.pg_roles t on pg_catalog.pg_has_role(s.oid, t.oid, 'MEMBER')
 where (s.rolname in ('anon','authenticated','service_role','authenticator') or s.rolname like 'norixo\_%')
   and (t.rolsuper or t.oid in (select o.object_owner from public._backlink_auto_contact_continuation_protected_objects() o))
 limit 1;
 if found then
  raise exception 'CONTINUATION_APPLICATION_ROLE_CAN_ASSUME_ADMIN: % -> %', v_bad.application_role, v_bad.reachable_role;
 end if;

 select s.rolname as application_role, t.rolname as reachable_role into v_bad
 from pg_catalog.pg_roles s join pg_catalog.pg_roles t on pg_catalog.pg_has_role(s.oid, t.oid, 'MEMBER')
 where (s.rolname in ('anon','authenticated','service_role','authenticator') or s.rolname like 'norixo\_%')
   and t.rolname in ('pg_execute_server_program','pg_write_server_files','pg_read_server_files')
 limit 1;
 if found then
  raise exception 'CONTINUATION_APPLICATION_ROLE_SERVER_ACCESS: % -> %', v_bad.application_role, v_bad.reachable_role;
 end if;
 select s.rolname as application_role into v_bad from pg_catalog.pg_roles s
 where (s.rolname in ('anon','authenticated','service_role','authenticator') or s.rolname like 'norixo\_%') and s.rolreplication
 limit 1;
 if found then
  raise exception 'CONTINUATION_APPLICATION_ROLE_REPLICATION: %', v_bad.application_role;
 end if;

 with application as (
  select s.oid from pg_catalog.pg_roles s
  where s.rolname in ('anon','authenticated','service_role','authenticator') or s.rolname like 'norixo\_%'
 ), principals as (
  select r.oid, r.rolname, exists(select 1 from application s where s.oid = r.oid) as is_application
  from pg_catalog.pg_roles r
  where not r.rolsuper
    and exists(select 1 from application s where pg_catalog.pg_has_role(r.oid, s.oid, 'MEMBER') or pg_catalog.pg_has_role(s.oid, r.oid, 'MEMBER'))
 )
 select p.rolname, o.object_name into v_bad
 from principals p cross join public._backlink_auto_contact_continuation_protected_objects() o
 where p.oid <> o.object_owner
   and (p.is_application or not pg_catalog.pg_has_role(p.oid, o.object_owner, 'MEMBER'))
   and not (o.writer_rpc and coalesce(p.oid = v_writer, false))
   and case o.object_kind
         when 'function' then pg_catalog.has_function_privilege(p.oid, o.object_oid, 'EXECUTE')
         when 'sequence' then pg_catalog.has_sequence_privilege(p.oid, o.object_oid, 'USAGE,SELECT,UPDATE')
         else pg_catalog.has_table_privilege(p.oid, o.object_oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           or pg_catalog.has_any_column_privilege(p.oid, o.object_oid, 'SELECT,INSERT,UPDATE,REFERENCES')
       end
 limit 1;
 if found then
  raise exception 'CONTINUATION_UNEXPECTED_EFFECTIVE_PRIVILEGE: % %', v_bad.rolname, v_bad.object_name;
 end if;
end $$;

-- Close default privileges (PUBLIC and every explicit grantee), open the writer RPCs only, then verify.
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

-- Installation-only reverse coverage, independent of any name: compare the catalogue with the snapshot taken first.
do $$
declare v_bad record;
begin
 select u.object_identity into v_bad from (
  select true as is_function, p.oid as object_oid, p.oid::regprocedure::text as object_identity
   from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   left join pg_temp._auto_contact_continuation_catalog_before b on b.is_function and b.object_oid = p.oid
   where n.nspname not like 'pg\_%' and n.nspname <> 'information_schema'
     and b.definition is distinct from pg_catalog.md5(row(p.prosrc,p.prosecdef,p.provolatile,p.proisstrict,p.proleakproof,p.proretset,
       p.prolang,p.prorettype,p.proargtypes,p.proallargtypes,p.proargmodes,p.proargnames,p.proconfig)::text)
  union all
  select false, c.oid, c.oid::regclass::text from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where n.nspname not like 'pg\_%' and n.nspname <> 'information_schema' and c.relkind in ('r','p','v','m','S','f')
     and not exists(select 1 from pg_temp._auto_contact_continuation_catalog_before b where not b.is_function and b.object_oid = c.oid)
 ) u
 where not exists(select 1 from public._backlink_auto_contact_continuation_protected_objects() o
   where o.object_oid = u.object_oid and (o.object_kind = 'function') = u.is_function)
 limit 1;
 if found then raise exception 'CONTINUATION_CREATED_OBJECT_UNLISTED: %', v_bad.object_identity; end if;
end $$;

commit;
