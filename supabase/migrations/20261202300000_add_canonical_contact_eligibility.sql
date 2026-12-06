-- Preliminary read only; no send approval, reservation or downstream work.
begin;
create function public.read_backlink_contact_selection_eligibility(p_workspace uuid,p_contact uuid,p_opportunity uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c public.backlink_contacts%rowtype; o public.backlink_opportunities%rowtype; d public.backlink_domains%rowtype;
 reasons text[] := array[]::text[];
 sources text[] := array['backlink_contacts','backlink_opportunities','backlink_domains','backlink_email_suppressions','backlink_outreach','backlink_outreach_attempts'];
begin
 if session_user <> 'norixo_contact_eligibility_reader' then raise exception 'CONTACT_ELIGIBILITY_FORBIDDEN'; end if;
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
revoke all on function public.read_backlink_contact_selection_eligibility(uuid,uuid,uuid) from public,anon,authenticated,service_role;
do $$ begin
 if exists(select 1 from pg_catalog.pg_roles where rolname='norixo_contact_eligibility_reader' and rolcanlogin and not rolsuper and not rolbypassrls) then
 grant usage on schema public to norixo_contact_eligibility_reader;
 grant execute on function public.read_backlink_contact_selection_eligibility(uuid,uuid,uuid) to norixo_contact_eligibility_reader;
 end if;
end $$;
commit;
