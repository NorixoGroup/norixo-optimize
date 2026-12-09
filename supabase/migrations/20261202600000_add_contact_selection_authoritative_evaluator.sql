begin;
-- AUTO-CONTACT-SELECTION R3-C1 (local, additive). Authoritative PostgreSQL evaluation of the canonical snapshot with the R1 policy
-- (auto-contact-selection-v1). It computes scores, margin and outcome ITSELF, ignoring anything TypeScript proposed, and records NOTHING:
-- no decision, run, task, campaign, reservation or attempt. The closed writer stays closed. Transactional protection of the facts
-- (locks, revalidation at write time) is R3-C2 and is NOT provided here.

create function public._backlink_contact_selection_snapshot_internal(p_workspace uuid,p_task uuid,p_now timestamptz)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare t public.automation_tasks%rowtype; a public.backlink_promotion_applications%rowtype;
 d public.backlink_domains%rowtype; o public.backlink_opportunities%rowtype;
 ids uuid[]; ident uuid; candidates jsonb := '[]'::jsonb; c public.backlink_contacts%rowtype;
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
 foreach ident in array ids loop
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
 return jsonb_build_object('workspaceId',p_workspace,'sourceTaskId',t.id,'sourceRunId',t.run_id,'domainId',d.id,'hostname',d.hostname,'opportunityId',o.id,'targetUrl',o.target_page_url,'pageType',o.page_type,'opportunityType',o.opportunity_type,'referenceTime',v_now,'sourceCandidateIds',to_jsonb(ids),'candidates',candidates);
end $$;

-- ---------------------------------------------------------------------------
-- Policy parameters (single source inside SQL; the TypeScript R1 constants are locked against these by the parity tests).
-- ---------------------------------------------------------------------------
create function public._backlink_contact_selection_policy_internal()
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('policyVersion', 'auto-contact-selection-v1', 'minScore', 85, 'minMargin', 20, 'maxEvidenceAgeDays', 30,
    'weights', jsonb_build_object('relevance', 20, 'editorialRole', 15, 'emailBase', 30, 'officialSource', 20, 'coherence', 15),
    'extractorVersion', 'contact-resolution-selection-v1')
$$;

-- hostname of a strict https URL (default port tolerated, no userinfo, no backslash/whitespace); null otherwise.
-- Anything the WHATWG parser could normalise differently (IDN, tabs/newlines, backslashes, leading/trailing blanks) is REJECTED:
-- the SQL evaluator is only ever stricter than the TypeScript one.
create function public._backlink_contact_selection_https_host(p_url text)
returns text language plpgsql immutable set search_path = '' as $$
declare v text;
begin
  if p_url is null then return null; end if;
  -- WHATWG pre-processing reproduced exactly: strip leading/trailing C0 controls and spaces, remove every tab/LF/CR,
  -- treat a backslash as a slash (special scheme). Everything else the URL parser could rewrite (percent-encoded or IDN
  -- hosts) is REFUSED here: the SQL evaluator can only be stricter, never more permissive.
  v := regexp_replace(p_url, '^[\x01-\x20]+|[\x01-\x20]+$', '', 'g');
  v := regexp_replace(v, '[\t\n\r]', '', 'g');
  v := replace(v, E'\\', '/');
  if v ~ '^https://[A-Za-z0-9.-]+(:(443)?)?([/?#].*)?$' then
    return lower(substring(v from '^https://([A-Za-z0-9.-]+)'));
  end if;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- Authoritative evaluator core. Reads ONLY the canonical snapshot built under the same MVCC statement; accepts no score,
-- margin, candidate or fingerprint from any caller. p_now is the single reference time (statement time for the public function).
-- Pure read: STABLE, no INSERT/UPDATE/DELETE, no lock, no decision, no run/task/campaign/reservation/attempt.
-- ---------------------------------------------------------------------------
create function public._backlink_contact_selection_evaluate_internal(p_workspace uuid, p_task uuid, p_now timestamptz)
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
    s := public._backlink_contact_selection_snapshot_internal(p_workspace, p_task, p_now);
  exception when others then
    return jsonb_build_object('outcome','DEFERRED','selectedContactId',null,'policyVersion',v_policy->>'policyVersion','reasonCodes',jsonb_build_array('CANONICAL_READ_FAILED'),
      'readFailure', case when sqlerrm like 'CONTACT_SNAPSHOT_%' then sqlerrm else 'UNEXPECTED' end);
  end;
  v_host := s->>'hostname'; v_target := s->>'targetUrl'; v_dom := (s->>'domainId')::uuid; v_opp := (s->>'opportunityId')::uuid; v_task := (s->>'sourceTaskId')::uuid;
  -- structural validation mirroring createCanonicalContactSelectionReader (whole snapshot rejected, nothing is scored)
  if coalesce(v_host,'') = '' or coalesce(v_target,'') = '' or coalesce(s->>'pageType','') = '' or coalesce(s->>'opportunityType','') = ''
     or (s->>'workspaceId')::uuid is distinct from p_workspace or v_task is distinct from p_task
     or jsonb_typeof(s->'candidates') <> 'array' or jsonb_array_length(s->'candidates') <> jsonb_array_length(s->'sourceCandidateIds')
     or jsonb_array_length(s->'candidates') not between 1 and 100 then
    return jsonb_build_object('outcome','DEFERRED','selectedContactId',null,'policyVersion',v_policy->>'policyVersion','reasonCodes',jsonb_build_array('CANONICAL_SNAPSHOT_INVALID'));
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
    'snapshotDigest', encode(sha256(convert_to((s - 'referenceTime')::text, 'UTF8')), 'hex'));
end $$;

-- Public entry point: dedicated login only, statement time as the reference, NO side effect of any kind.
create function public.evaluate_backlink_contact_selection(p_workspace uuid, p_task uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if session_user <> 'norixo_contact_selection_evaluator' then raise exception 'CONTACT_SELECTION_EVALUATOR_FORBIDDEN'; end if;
  if p_workspace is null or p_task is null then raise exception 'CONTACT_SELECTION_EVALUATOR_INVALID_INPUT'; end if;
  return public._backlink_contact_selection_evaluate_internal(p_workspace, p_task, pg_catalog.statement_timestamp());
end $$;

revoke all on function public._backlink_contact_selection_snapshot_internal(uuid,uuid,timestamptz) from public, anon, authenticated, service_role;
revoke all on function public._backlink_contact_selection_policy_internal() from public, anon, authenticated, service_role;
revoke all on function public._backlink_contact_selection_https_host(text) from public, anon, authenticated, service_role;
revoke all on function public._backlink_contact_selection_evaluate_internal(uuid,uuid,timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.evaluate_backlink_contact_selection(uuid,uuid) from public, anon, authenticated, service_role;
do $$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_contact_selection_evaluator' and rolcanlogin and not rolsuper and not rolbypassrls) then
    grant usage on schema public to norixo_contact_selection_evaluator;
    grant execute on function public.evaluate_backlink_contact_selection(uuid,uuid) to norixo_contact_selection_evaluator;
  end if;
end $$;
commit;
