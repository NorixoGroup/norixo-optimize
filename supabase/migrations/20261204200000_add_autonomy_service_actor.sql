begin;
-- AUTO-CONTACT-ALT-01-C-02-B-05-D (local, additive "M-F"). F7: an explicitly designated, revocable SERVICE ACTOR per workspace.
--
-- Three distinct things are kept apart:
--   * the technical caller of the resolver (the worker's database role, service_role) - never a business identity;
--   * the business actor (a real, least-privileged member of the workspace, designated here) - the only value the resolver returns;
--   * the human who authorised it (granted_by / revoked_by, a workspace owner or admin) - recorded, immutable, never the actor.
-- The engine can neither designate nor revoke: only an authenticated workspace owner/admin can (is_workspace_admin_or_owner), through
-- auth.uid(); the dedicated writer login, anon and service_role have no EXECUTE on the two mutating RPCs.
-- The resolver is read-only and is evaluated AT ACTION TIME (every actor-required task): an absent, revoked, foreign, unknown, admin,
-- non-member or not-permitted identity, or a disabled workspace, yields NULL, and the worker stops fail-closed (AUTONOMY_ACTOR_MISSING).
-- Permissions are task kinds, limited by constraint to the two the dispatcher actually feeds from the resolved actor:
-- campaign_prepare and draft_prepare. contact_resolution is NOT grantable: the dispatcher reads that actor from the task input.
-- Nothing here sends anything, authorises a send, reaches another workspace, or touches the protected-object inventory.
create table public.backlink_autonomy_service_actors (
 id uuid primary key default pg_catalog.gen_random_uuid(),
 workspace_id uuid not null references public.workspaces(id) on delete cascade,
 actor_user_id uuid not null references auth.users(id),
 task_kinds text[] not null check (pg_catalog.cardinality(task_kinds) between 1 and 2 and task_kinds <@ array['backlinks.campaign_prepare','backlinks.draft_prepare']::text[]),
 granted_by uuid not null references auth.users(id),
 granted_at timestamptz not null default pg_catalog.clock_timestamp(),
 revoked_at timestamptz,
 revoked_by uuid references auth.users(id),
 revoke_reason text check (revoke_reason is null or pg_catalog.char_length(revoke_reason) between 1 and 200),
 check (actor_user_id <> granted_by),
 check ((revoked_at is null) = (revoked_by is null))
);
create unique index backlink_autonomy_one_active_service_actor on public.backlink_autonomy_service_actors (workspace_id) where revoked_at is null;
create table public.backlink_autonomy_service_actor_events (
 id bigint generated always as identity primary key,
 designation_id uuid not null references public.backlink_autonomy_service_actors(id),
 workspace_id uuid not null,
 actor_user_id uuid not null,
 event text not null check (event in ('designated','revoked')),
 by_user uuid not null,
 task_kinds text[] not null,
 at timestamptz not null default pg_catalog.clock_timestamp()
);
create function public._guard_backlink_autonomy_service_actor_events() returns trigger
language plpgsql security definer set search_path = '' as $$ begin raise exception 'SERVICE_ACTOR_EVENT_IMMUTABLE'; end $$;
create trigger trg_backlink_autonomy_service_actor_events_immutable before update or delete on public.backlink_autonomy_service_actor_events
 for each row execute function public._guard_backlink_autonomy_service_actor_events();
alter table public.backlink_autonomy_service_actors enable row level security;
alter table public.backlink_autonomy_service_actor_events enable row level security;
revoke all on public.backlink_autonomy_service_actors, public.backlink_autonomy_service_actor_events from public, anon, authenticated, service_role;
revoke all on function public._guard_backlink_autonomy_service_actor_events() from public, anon, authenticated, service_role;

create function public.designate_backlink_autonomy_service_actor(p_workspace uuid, p_actor uuid, p_task_kinds text[]) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare v_caller uuid := auth.uid(); v_role text; v_id uuid;
begin
 if v_caller is null or p_workspace is null or p_actor is null or p_task_kinds is null then raise exception 'SERVICE_ACTOR_FORBIDDEN'; end if;
 if not public.is_workspace_admin_or_owner(p_workspace) then raise exception 'SERVICE_ACTOR_FORBIDDEN'; end if;
 if p_actor = v_caller then raise exception 'SERVICE_ACTOR_SELF_DESIGNATION_FORBIDDEN'; end if;
 if pg_catalog.cardinality(p_task_kinds) not between 1 and 2 or not (p_task_kinds <@ array['backlinks.campaign_prepare','backlinks.draft_prepare']::text[]) then raise exception 'SERVICE_ACTOR_PERMISSION_INVALID'; end if;
 if not exists (select 1 from auth.users u where u.id = p_actor) then raise exception 'SERVICE_ACTOR_UNKNOWN'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_autonomy_service_actor:' || p_workspace::text, 0));
 select wm.role into v_role from public.workspace_members wm where wm.workspace_id = p_workspace and wm.user_id = p_actor;
 if not found then raise exception 'SERVICE_ACTOR_NOT_MEMBER'; end if;
 if v_role is null or v_role in ('owner','admin') then raise exception 'SERVICE_ACTOR_ROLE_FORBIDDEN'; end if;
 if exists (select 1 from public.backlink_autonomy_service_actors a where a.workspace_id = p_workspace and a.revoked_at is null) then raise exception 'SERVICE_ACTOR_ALREADY_DESIGNATED'; end if;
 insert into public.backlink_autonomy_service_actors(workspace_id, actor_user_id, task_kinds, granted_by) values (p_workspace, p_actor, p_task_kinds, v_caller) returning id into v_id;
 insert into public.backlink_autonomy_service_actor_events(designation_id, workspace_id, actor_user_id, event, by_user, task_kinds) values (v_id, p_workspace, p_actor, 'designated', v_caller, p_task_kinds);
 return v_id;
end $$;

create function public.revoke_backlink_autonomy_service_actor(p_workspace uuid, p_reason text) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare v_caller uuid := auth.uid(); a public.backlink_autonomy_service_actors%rowtype;
begin
 if v_caller is null or p_workspace is null then raise exception 'SERVICE_ACTOR_FORBIDDEN'; end if;
 if not public.is_workspace_admin_or_owner(p_workspace) then raise exception 'SERVICE_ACTOR_FORBIDDEN'; end if;
 if p_reason is not null and pg_catalog.char_length(p_reason) not between 1 and 200 then raise exception 'SERVICE_ACTOR_REASON_INVALID'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_autonomy_service_actor:' || p_workspace::text, 0));
 select * into a from public.backlink_autonomy_service_actors x where x.workspace_id = p_workspace and x.revoked_at is null for update;
 if not found then return false; end if;
 update public.backlink_autonomy_service_actors x set revoked_at = pg_catalog.clock_timestamp(), revoked_by = v_caller, revoke_reason = p_reason where x.id = a.id;
 insert into public.backlink_autonomy_service_actor_events(designation_id, workspace_id, actor_user_id, event, by_user, task_kinds) values (a.id, p_workspace, a.actor_user_id, 'revoked', v_caller, a.task_kinds);
 return true;
end $$;

-- Read only, evaluated at action time. NULL = fail closed. Only the actor id leaves: no role, no grantor, no reason.
create function public.resolve_backlink_autonomy_service_actor(p_workspace uuid, p_task_kind text) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare d public.backlink_autonomy_service_actors%rowtype; v_role text;
begin
 if p_workspace is null or p_task_kind is null then return null; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return null; end if;
 select * into d from public.backlink_autonomy_service_actors x where x.workspace_id = p_workspace and x.revoked_at is null;
 if not found or not (p_task_kind = any (d.task_kinds)) then return null; end if;
 if not exists (select 1 from auth.users u where u.id = d.actor_user_id) then return null; end if;
 select wm.role into v_role from public.workspace_members wm where wm.workspace_id = p_workspace and wm.user_id = d.actor_user_id;
 if not found or v_role is null or v_role in ('owner','admin') then return null; end if;
 return d.actor_user_id;
end $$;

revoke all on function public.designate_backlink_autonomy_service_actor(uuid, uuid, text[]), public.revoke_backlink_autonomy_service_actor(uuid, text), public.resolve_backlink_autonomy_service_actor(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.designate_backlink_autonomy_service_actor(uuid, uuid, text[]) to authenticated;
grant execute on function public.revoke_backlink_autonomy_service_actor(uuid, text) to authenticated;
grant execute on function public.resolve_backlink_autonomy_service_actor(uuid, text) to service_role;

commit;
