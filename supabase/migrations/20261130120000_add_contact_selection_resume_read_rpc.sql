-- Narrow read for the existing dry-run contact selection resume scheduler.
begin;
create function public.list_backlink_contact_selections_for_resume(p_workspace_id uuid, p_limit integer)
returns table(id uuid,promotion_application_id uuid,source_autonomy_run_id uuid,source_resolution_task_id uuid,selected_contact_id uuid,decision_status text,decided_by uuid)
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_workspace_id is null or p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'CONTACT_SELECTION_RESUME_INVALID_INPUT';
  end if;
  if not exists (select 1 from public.automation_workspace_controls c
    where c.workspace_id=p_workspace_id and c.backlinks_enabled is true
      and c.backlink_autonomy_enabled is true and c.disabled_reason is null) then
    return;
  end if;
  return query select d.id,d.promotion_application_id,d.source_autonomy_run_id,d.source_resolution_task_id,d.selected_contact_id,d.decision_status,d.decided_by
    from public.backlink_contact_selection_decisions d
    where d.workspace_id=p_workspace_id and d.decision_status='contact_selected'
    order by d.decided_at asc,d.id asc limit p_limit;
end $$;
revoke all on function public.list_backlink_contact_selections_for_resume(uuid,integer) from public,anon,authenticated,service_role;
grant execute on function public.list_backlink_contact_selections_for_resume(uuid,integer) to service_role;
commit;
