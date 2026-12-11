begin;
-- AUTO-CONTACT-CANONICAL-READ-FIX-01. Contact resolution stores one contact per identity, so contact-form and LinkedIn candidates have
-- no e-mail. Eligibility answered UNKNOWN for them, the snapshot builder raised CONTACT_SNAPSHOT_ELIGIBILITY_UNKNOWN and the
-- evaluator reported CANONICAL_READ_FAILED for the whole source.
-- Only change: NULL e-mail => INELIGIBLE (reasons already established, such as ARCHIVED or DO_NOT_CONTACT, are kept). A present but
-- malformed address still fails closed (UNKNOWN). Body otherwise identical to 20261203000000. create or replace keeps owner and ACL.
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
 -- A candidate without any address (contact form or LinkedIn identity) is a KNOWN fact, not an unreadable one: it cannot be an
 -- e-mail recipient, and it must not make the whole source unreadable for its sibling candidates.
 if c.email_normalized is null then return jsonb_build_object('status','INELIGIBLE','reasons',array_append(reasons,'EMAIL_UNAVAILABLE_OR_INVALID'),'sources',sources); end if;
 if c.email_normalized <> lower(btrim(c.email_normalized)) or c.email_normalized !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then return jsonb_build_object('status','UNKNOWN','reasons',jsonb_build_array('EMAIL_UNAVAILABLE_OR_INVALID'),'sources',sources); end if;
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
commit;
