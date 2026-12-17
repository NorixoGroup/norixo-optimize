-- DISCOVERY-SECURITY-HOTFIX-01 R3 — keep record_backlink_discovery_intake_application CLOSED on every rebuild, install and replay.
--
-- 20260810090000 created this SECURITY DEFINER function without any authorization check and without REVOKE, so default privileges
-- left it executable by PUBLIC, anon, authenticated and service_role. Staging and Production were closed by hand on 2026-12-16.
-- This migration reproduces that state: privileges only. Body, attributes, owner, data, RLS, policies and helpers are untouched.
-- It is a no-op on an already closed database and FAILS (nothing changed) on any unexpected state.
--
-- Reopening is NOT done here: it needs a separate owner decision (D-DISC-1 / D-DISC-2) and a new forward migration that also adds
-- authorization inside the function. Never give EXECUTE back to the body shipped by 20260810090000.

begin;

set local lock_timeout = '5s';

do $precheck$
declare
  v_fn constant text := 'public.record_backlink_discovery_intake_application(uuid,uuid,text,uuid,uuid)';
  v record;
  v_role text;
  v_unexpected text;
begin
  foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
    if to_regrole(v_role) is null then
      raise exception 'DISCOVERY_CONTAINMENT_REFUSED: role % is missing', v_role;
    end if;
  end loop;

  if (select count(*) from pg_catalog.pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.proname = 'record_backlink_discovery_intake_application') <> 1
     or to_regprocedure(v_fn) is null then
    raise exception 'DISCOVERY_CONTAINMENT_REFUSED: the function is missing, has another signature or has an overload';
  end if;

  select p.prosrc, p.proowner, p.prosecdef, p.provolatile, p.proconfig, p.proacl, l.lanname,
         pg_catalog.pg_get_function_identity_arguments(p.oid) as args, pg_catalog.pg_get_function_result(p.oid) as result
    into v
    from pg_catalog.pg_proc p join pg_catalog.pg_language l on l.oid = p.prolang
   where p.oid = to_regprocedure(v_fn);

  if v.args is distinct from 'p_workspace_id uuid, p_discovery_task_id uuid, p_candidate_key text, p_asset_id uuid, p_opportunity_id uuid'
     or v.result is distinct from 'TABLE(application_id uuid, opportunity_id uuid)' then
    raise exception 'DISCOVERY_CONTAINMENT_REFUSED: unexpected argument names or result';
  end if;
  -- body shipped by 20260810090000 (line endings included)
  if pg_catalog.md5(v.prosrc) <> 'ac468dd2209fabea2395a38feb34cdd8' then
    raise exception 'DISCOVERY_CONTAINMENT_REFUSED: unexpected body md5 %', pg_catalog.md5(v.prosrc);
  end if;
  if pg_catalog.pg_get_userbyid(v.proowner) <> 'postgres' then
    raise exception 'DISCOVERY_CONTAINMENT_REFUSED: unexpected owner';
  end if;
  if v.prosecdef is not true or v.provolatile <> 'v' or v.lanname <> 'plpgsql' or v.proconfig is distinct from array['search_path=public'] then
    raise exception 'DISCOVERY_CONTAINMENT_REFUSED: unexpected attributes';
  end if;

  select string_agg(case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee)::text end, ', ')
    into v_unexpected
    from pg_catalog.aclexplode(coalesce(v.proacl, pg_catalog.acldefault('f', v.proowner))) a
   where a.grantee <> v.proowner
     and (a.is_grantable
          or (a.grantee <> 0 and a.grantee not in ('anon'::regrole, 'authenticated'::regrole, 'service_role'::regrole)));
  if v_unexpected is not null then
    raise exception 'DISCOVERY_CONTAINMENT_REFUSED: unexpected grantee or grant option: %', v_unexpected;
  end if;

  foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
    if pg_catalog.pg_has_role(v_role, v.proowner, 'MEMBER') then
      raise exception 'DISCOVERY_CONTAINMENT_REFUSED: role % is a member of the function owner', v_role;
    end if;
  end loop;
end
$precheck$;

revoke all privileges on function public.record_backlink_discovery_intake_application(uuid,uuid,text,uuid,uuid)
  from public, anon, authenticated, service_role;

do $postcheck$
declare
  v_fn constant text := 'public.record_backlink_discovery_intake_application(uuid,uuid,text,uuid,uuid)';
  v_role text;
begin
  -- direct privileges: the owner only (also catches a REVOKE silently ignored because the migration role may not revoke)
  if exists (select 1 from pg_catalog.pg_proc p,
                    pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
              where p.oid = to_regprocedure(v_fn) and a.grantee <> p.proowner) then
    raise exception 'DISCOVERY_CONTAINMENT_FAILED: a non-owner grant remains';
  end if;
  foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
    if pg_catalog.has_function_privilege(v_role, v_fn, 'EXECUTE') then
      raise exception 'DISCOVERY_CONTAINMENT_FAILED: % can still execute', v_role;
    end if;
  end loop;
  if not pg_catalog.has_function_privilege('postgres', v_fn, 'EXECUTE') then
    raise exception 'DISCOVERY_CONTAINMENT_FAILED: postgres lost EXECUTE';
  end if;
end
$postcheck$;

commit;
