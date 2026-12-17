-- DISCOVERY containment assertion (read only). Run against any database after a restore, a rebuild or a migration run, BEFORE the API is exposed:
--   psql -v ON_ERROR_STOP=1 -f scripts/backlink-discovery-intake-containment-assert.sql      (also runs as is in the Supabase SQL editor)
-- Succeeds with DISCOVERY_CONTAINMENT_OK, raises DISCOVERY_CONTAINMENT_BREACH listing every deviation. Writes nothing.
-- It describes the CONTAINED state (body shipped by 20260810090000, owner only). A deliberate reopening or a fixed body
-- (D-DISC-1 / D-DISC-2) must change this file in the same reviewed change.
begin read only;
set local statement_timeout = '30s';
do $assert$
declare
  v_fn constant text := 'public.record_backlink_discovery_intake_application(uuid,uuid,text,uuid,uuid)';
  v_name constant text := 'record_backlink_discovery_intake_application';
  v_problems text[] := '{}';
  v record;
  v_role text;
  v_found text;
begin
  -- expected roles
  foreach v_role in array array['postgres', 'anon', 'authenticated', 'service_role'] loop
    if to_regrole(v_role) is null then v_problems := v_problems || ('expected role is missing: ' || v_role); end if;
  end loop;
  -- exact signature, one function of this name in public (as the migration requires), and no homonym elsewhere
  if to_regprocedure(v_fn) is null
     or (select count(*) from pg_catalog.pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = v_name) <> 1 then
    raise exception 'DISCOVERY_CONTAINMENT_BREACH: function missing, other signature or overload in public%',
      case when cardinality(v_problems) > 0 then '; ' || array_to_string(v_problems, '; ') else '' end;
  end if;
  select string_agg(p.oid::regprocedure::text, ', ') into v_found
    from pg_catalog.pg_proc p where p.proname = v_name and p.pronamespace <> 'public'::regnamespace;
  if v_found is not null then v_problems := v_problems || ('function of the same name outside public: ' || v_found); end if;

  select p.oid, p.prosrc, p.proowner, p.prosecdef, p.provolatile, p.proconfig, p.proacl, l.lanname,
         pg_catalog.pg_get_function_identity_arguments(p.oid) as args, pg_catalog.pg_get_function_result(p.oid) as result
    into v
    from pg_catalog.pg_proc p join pg_catalog.pg_language l on l.oid = p.prolang
   where p.oid = to_regprocedure(v_fn);

  -- identity and attributes
  if v.args is distinct from 'p_workspace_id uuid, p_discovery_task_id uuid, p_candidate_key text, p_asset_id uuid, p_opportunity_id uuid' then
    v_problems := v_problems || ('unexpected argument names: ' || v.args); end if;
  if v.result is distinct from 'TABLE(application_id uuid, opportunity_id uuid)' then v_problems := v_problems || ('unexpected result: ' || v.result); end if;
  if pg_catalog.md5(v.prosrc) <> 'ac468dd2209fabea2395a38feb34cdd8' then v_problems := v_problems || ('unexpected body md5 ' || pg_catalog.md5(v.prosrc)); end if;
  if pg_catalog.pg_get_userbyid(v.proowner) <> 'postgres' then v_problems := v_problems || 'owner is not postgres'::text; end if;
  if v.prosecdef is not true then v_problems := v_problems || 'not SECURITY DEFINER'::text; end if;
  if v.provolatile <> 'v' then v_problems := v_problems || 'unexpected volatility'::text; end if;
  if v.lanname <> 'plpgsql' then v_problems := v_problems || ('unexpected language ' || v.lanname); end if;
  if v.proconfig is distinct from array['search_path=public'] then v_problems := v_problems || ('unexpected configuration ' || coalesce(v.proconfig::text, 'none')); end if;

  -- direct privileges: exactly the owner postgres
  select string_agg(case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee)::text end, ', ')
    into v_found from pg_catalog.aclexplode(coalesce(v.proacl, pg_catalog.acldefault('f', v.proowner))) a where a.grantee <> v.proowner;
  if v_found is not null then v_problems := v_problems || ('direct grant to ' || v_found); end if;
  if not exists (select 1 from pg_catalog.aclexplode(coalesce(v.proacl, pg_catalog.acldefault('f', v.proowner))) a
                  where a.grantee = to_regrole('postgres') and a.privilege_type = 'EXECUTE') then
    v_problems := v_problems || 'no direct EXECUTE entry for postgres'::text;
  end if;

  -- effective privileges
  if to_regrole('postgres') is not null and not pg_catalog.has_function_privilege('postgres', v.oid, 'EXECUTE') then
    v_problems := v_problems || 'postgres cannot execute'::text;
  end if;
  foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
    continue when to_regrole(v_role) is null;
    if pg_catalog.has_function_privilege(v_role, v.oid, 'EXECUTE') then v_problems := v_problems || (v_role || ' can execute'); end if;
    if pg_catalog.pg_has_role(v_role, v.proowner, 'MEMBER') then v_problems := v_problems || (v_role || ' is a member of the function owner'); end if;
  end loop;

  -- indirect path: a SECURITY DEFINER function naming the target and callable by an API role (static text search; dynamic SQL can evade it)
  select string_agg(p.oid::regprocedure::text, ', ') into v_found
    from pg_catalog.pg_proc p
   where p.prosecdef and p.oid <> v.oid and p.prosrc ilike '%' || v_name || '%'
     and exists (select 1 from pg_catalog.pg_roles r where r.rolname in ('anon', 'authenticated', 'service_role') and pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE'));
  if v_found is not null then v_problems := v_problems || ('callable SECURITY DEFINER wrapper: ' || v_found); end if;

  if cardinality(v_problems) > 0 then
    raise exception 'DISCOVERY_CONTAINMENT_BREACH: %', array_to_string(v_problems, '; ');
  end if;
end
$assert$;
select 'DISCOVERY_CONTAINMENT_OK' as result;
rollback;
