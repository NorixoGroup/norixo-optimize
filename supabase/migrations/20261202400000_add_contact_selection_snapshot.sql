begin;
create function public._backlink_contact_selection_eligibility_internal(p_workspace uuid,p_contact uuid,p_opportunity uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare c public.backlink_contacts%rowtype; o public.backlink_opportunities%rowtype; d public.backlink_domains%rowtype;
 reasons text[] := array[]::text[];
 sources text[] := array['backlink_contacts','backlink_opportunities','backlink_domains','backlink_email_suppressions','backlink_outreach','backlink_outreach_attempts'];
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
 return jsonb_build_object('status',case when cardinality(reasons)>0 then 'INELIGIBLE' else 'ELIGIBLE' end,'reasons',reasons,'sources',sources);
end $$;

revoke all on function public._backlink_contact_selection_eligibility_internal(uuid,uuid,uuid) from public,anon,authenticated,service_role;
create or replace function public.read_backlink_contact_selection_eligibility(p_workspace uuid,p_contact uuid,p_opportunity uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if session_user <> 'norixo_contact_eligibility_reader' then raise exception 'CONTACT_ELIGIBILITY_FORBIDDEN'; end if;
 return public._backlink_contact_selection_eligibility_internal(p_workspace,p_contact,p_opportunity);
end $$;

-- All reads inside this STABLE function use the statement's MVCC snapshot.
-- It does not lock or record a decision; write-time revalidation is required.
create function public.read_backlink_contact_selection_snapshot(p_workspace uuid,p_task uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare t public.automation_tasks%rowtype; a public.backlink_promotion_applications%rowtype;
 d public.backlink_domains%rowtype; o public.backlink_opportunities%rowtype;
 ids uuid[]; ident uuid; candidates jsonb := '[]'::jsonb; c public.backlink_contacts%rowtype;
 observations jsonb; eligibility jsonb; v_now timestamptz := pg_catalog.statement_timestamp();
begin
 if session_user <> 'norixo_contact_snapshot_reader' then raise exception 'CONTACT_SNAPSHOT_FORBIDDEN'; end if;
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
 raise log 'CONTACT_SNAPSHOT_READ workspace=% task=% producer=%',p_workspace,p_task,session_user;
 return jsonb_build_object('workspaceId',p_workspace,'sourceTaskId',t.id,'sourceRunId',t.run_id,'domainId',d.id,'hostname',d.hostname,'opportunityId',o.id,'targetUrl',o.target_page_url,'pageType',o.page_type,'opportunityType',o.opportunity_type,'referenceTime',v_now,'sourceCandidateIds',to_jsonb(ids),'candidates',candidates);
end $$;
revoke all on function public.read_backlink_contact_selection_snapshot(uuid,uuid) from public,anon,authenticated,service_role;
do $$ begin
 if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_contact_snapshot_reader' and rolcanlogin and not rolsuper and not rolbypassrls) then
  grant usage on schema public to norixo_contact_snapshot_reader;
  grant execute on function public.read_backlink_contact_selection_snapshot(uuid,uuid) to norixo_contact_snapshot_reader;
 end if;
end $$;
commit;
