begin;
-- AUTO-CONTACT-ALT-01-C-02-B-05-B (local, additive "M-D"). Durable fairness persistence for the automatic contact step.
-- Nothing existing is altered: no table, column, trigger, grant or function of the earlier migrations is modified. The only
-- replaced object is the protected-object INVENTORY function (re-emitted with every earlier entry plus the objects below), as
-- the ACL assertion of ALT-01-C requires. The evaluator, snapshot, eligibility and policy are not touched (parity lock intact).
--
-- Concurrency model. ONE global engine lease (table backlink_auto_contact_engine_lease) with a monotone FENCING token: the whole
-- automatic sub-engine has one active owner at a time. Every protected write re-checks (token, fence) under a row share lock
-- inside its own transaction, so a stale owner is refused; acquisition takes the row FOR UPDATE and therefore waits for in-flight
-- protected writes. The historical engine does not use this lease. A per-tick action budget stays local to the tick: it is a
-- throughput limit, not a distributed cap; SQL tokens/locks of the earlier migrations remain the safety net against double effects.
--
-- Windows. Each stage (selection | continuation) has a durable keyset cursor over the autonomy-enabled workspaces. claim builds a
-- window (<= retry slots of due deferred workspaces, the rest strictly after the cursor with wrap-around) and stores it under the
-- fence; commit advances the cursor over the longest contiguous settled prefix of the FORWARD part and is replay-safe.
-- Deferrals. Durable, idempotent by a caller-supplied event id. FAILURE backs off 60 s * 2^(n-1) up to 1 h and escalates at 8
-- (then a slow 24 h retry, still visible); BUDGET / DEADLINE / PAGINATION never count as failures.

-- ---------------------------------------------------------------------------------------------------------------------------
-- A. Tables (no grant to anyone; RLS on; reachable only through the writer RPCs below)
-- ---------------------------------------------------------------------------------------------------------------------------
create table public.backlink_auto_contact_engine_lease (
 singleton boolean primary key default true check (singleton),
 fence bigint not null default 0 check (fence >= 0),
 owner_token uuid,
 lease_until timestamptz,
 updated_at timestamptz not null default pg_catalog.clock_timestamp(),
 check ((owner_token is null) = (lease_until is null))
);
create table public.backlink_auto_contact_step_cursors (
 stage text primary key check (stage in ('selection','continuation')),
 last_workspace_id uuid,
 generation bigint not null default 0 check (generation >= 0),
 sweep_count bigint not null default 0 check (sweep_count >= 0),
 window_id uuid,
 window_fence bigint,
 window_retry uuid[] not null default '{}',
 window_forward uuid[] not null default '{}',
 window_wrap_index integer,
 last_commit_window_id uuid,
 updated_at timestamptz not null default pg_catalog.clock_timestamp(),
 check ((window_id is null) = (window_fence is null)),
 check (pg_catalog.cardinality(window_retry) <= 12 and pg_catalog.cardinality(window_forward) <= 25)
);
create table public.backlink_auto_contact_step_deferrals (
 stage text not null check (stage in ('selection','continuation')),
 workspace_id uuid not null,
 subject_kind text not null check (subject_kind in ('workspace','resume_decision','discovery_page','begin_preparation','begin_attempt','open_token','selection_source')),
 subject_id uuid not null default '00000000-0000-0000-0000-000000000000',
 cause text not null check (cause in ('FAILURE','BUDGET','DEADLINE','PAGINATION')),
 reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
 failure_count integer not null default 0 check (failure_count between 0 and 8),
 next_attempt_at timestamptz not null,
 escalated_at timestamptz,
 created_at timestamptz not null default pg_catalog.clock_timestamp(),
 updated_at timestamptz not null default pg_catalog.clock_timestamp(),
 primary key (stage, workspace_id, subject_kind, subject_id),
 check ((cause = 'FAILURE') = (failure_count > 0)),
 check (escalated_at is null or failure_count = 8),
 check ((subject_kind = 'workspace') = (subject_id = '00000000-0000-0000-0000-000000000000'))
);
create index backlink_auto_contact_step_deferrals_due_idx on public.backlink_auto_contact_step_deferrals (stage, next_attempt_at);
create index backlink_auto_contact_step_deferrals_subject_idx on public.backlink_auto_contact_step_deferrals (workspace_id, stage, subject_kind, next_attempt_at);
create table public.backlink_auto_contact_step_deferral_events (
 event_id uuid primary key,
 stage text not null,
 workspace_id uuid not null,
 subject_kind text not null,
 subject_id uuid not null,
 cause text not null,
 failure_count integer not null,
 next_attempt_at timestamptz not null,
 escalated boolean not null,
 recorded_at timestamptz not null default pg_catalog.clock_timestamp()
);
create index backlink_auto_contact_step_deferral_events_age_idx on public.backlink_auto_contact_step_deferral_events (recorded_at);
alter table public.backlink_auto_contact_engine_lease enable row level security;
alter table public.backlink_auto_contact_step_cursors enable row level security;
alter table public.backlink_auto_contact_step_deferrals enable row level security;
alter table public.backlink_auto_contact_step_deferral_events enable row level security;
revoke all on public.backlink_auto_contact_engine_lease, public.backlink_auto_contact_step_cursors,
  public.backlink_auto_contact_step_deferrals, public.backlink_auto_contact_step_deferral_events from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------
-- B. Internal helpers (never executable by any application role)
-- ---------------------------------------------------------------------------------------------------------------------------
-- Fencing: the caller must be the CURRENT owner of an UNEXPIRED lease. FOR SHARE keeps the lease row stable until this
-- transaction ends, so a concurrent acquisition (FOR UPDATE) cannot slip in between the check and the protected write.
create function public._backlink_auto_contact_durable_assert_owner(p_token uuid, p_fence bigint) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare v public.backlink_auto_contact_engine_lease%rowtype;
begin
 perform pg_catalog.set_config('lock_timeout','5s',true);
 select * into v from public.backlink_auto_contact_engine_lease l where l.singleton for share;
 if not found or p_token is null or p_fence is null or v.owner_token is distinct from p_token or v.fence <> p_fence
    or v.lease_until is null or v.lease_until <= pg_catalog.clock_timestamp() then
  raise exception 'AUTO_CONTACT_DURABLE_LEASE_INVALID';
 end if;
end $$;

create function public._backlink_auto_contact_durable_window_member(p_stage text, p_window uuid, p_workspace uuid) returns boolean
language sql stable security definer set search_path = '' as $$
 select exists (select 1 from public.backlink_auto_contact_step_cursors c
  where c.stage = p_stage and c.window_id is not null and c.window_id = p_window
    and p_workspace = any (c.window_retry || c.window_forward))
$$;

create function public._backlink_auto_contact_durable_subject_ok(p_workspace uuid, p_kind text, p_subject uuid) returns boolean
language sql stable security definer set search_path = '' as $$
 select case p_kind
  when 'workspace' then p_subject = '00000000-0000-0000-0000-000000000000'
  when 'selection_source' then exists (select 1 from public.automation_tasks t where t.id = p_subject and t.workspace_id = p_workspace)
  when 'resume_decision' then exists (select 1 from public.backlink_auto_contact_decisions d where d.id = p_subject and d.workspace_id = p_workspace)
  when 'discovery_page' then exists (select 1 from public.backlink_auto_contact_decisions d where d.id = p_subject and d.workspace_id = p_workspace)
  when 'begin_preparation' then exists (select 1 from public.backlink_auto_contact_decisions d where d.id = p_subject and d.workspace_id = p_workspace)
  when 'begin_attempt' then exists (select 1 from public.backlink_auto_contact_decisions d where d.id = p_subject and d.workspace_id = p_workspace)
  when 'open_token' then exists (select 1 from public.backlink_auto_contact_decisions d where d.id = p_subject and d.workspace_id = p_workspace)
  else false end
$$;

create function public._backlink_auto_contact_durable_backoff(p_failures integer) returns interval
language sql immutable security definer set search_path = '' as $$
 select pg_catalog.make_interval(secs => least(60 * power(2, greatest(p_failures, 1) - 1), 3600))
$$;

-- 'root' | 'successor' (a continuation in state continued proves it) | 'unproven' (a predecessor without that proof: never admissible here)
create function public._backlink_auto_contact_decision_origin(p_decision uuid) returns text
language sql stable security definer set search_path = '' as $$
 select case when d.supersedes_decision_id is null then 'root'
  when exists (select 1 from public.backlink_auto_contact_continuations c where c.successor_decision_id = d.id
     and c.predecessor_decision_id = d.supersedes_decision_id and c.state = 'continued') then 'successor'
  else 'unproven' end
 from public.backlink_auto_contact_decisions d where d.id = p_decision
$$;

-- A decision discovery lawfully passes over: it has a successor, a registry row, a blocking preparation retry, or a durable deferral not yet due.
create function public._backlink_auto_contact_discovery_silent(p_decision uuid, p_workspace uuid) returns boolean
language sql stable security definer set search_path = '' as $$
 select exists (select 1 from public.backlink_auto_contact_decisions x where x.supersedes_decision_id = p_decision)
  or exists (select 1 from public.backlink_auto_contact_continuations c where c.predecessor_decision_id = p_decision)
  or exists (select 1 from public.backlink_auto_contact_preparation_retries r where r.predecessor_decision_id = p_decision
      and (r.terminal_at is not null or r.next_attempt_at > pg_catalog.clock_timestamp()))
  or exists (select 1 from public.backlink_auto_contact_step_deferrals f where f.stage = 'continuation' and f.workspace_id = p_workspace
      and f.subject_kind = 'discovery_page' and f.subject_id = p_decision and f.next_attempt_at > pg_catalog.clock_timestamp())
$$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- C. Engine lease with fencing
-- ---------------------------------------------------------------------------------------------------------------------------
create function public.acquire_backlink_auto_contact_engine_lease(p_ttl_seconds integer)
returns table(status text, owner_token uuid, fence bigint, lease_until timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
declare v public.backlink_auto_contact_engine_lease%rowtype; v_token uuid; v_until timestamptz;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 if p_ttl_seconds is null or p_ttl_seconds not between 30 and 300 then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 perform pg_catalog.set_config('lock_timeout','5s',true);
 insert into public.backlink_auto_contact_engine_lease(singleton) values (true) on conflict do nothing;
 select * into v from public.backlink_auto_contact_engine_lease l where l.singleton for update;
 if v.owner_token is not null and v.lease_until > pg_catalog.clock_timestamp() then
  return query select 'LEASED'::text, null::uuid, null::bigint, v.lease_until; return;
 end if;
 v_token := pg_catalog.gen_random_uuid();
 v_until := pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_ttl_seconds);
 update public.backlink_auto_contact_engine_lease l set fence = l.fence + 1, owner_token = v_token, lease_until = v_until,
   updated_at = pg_catalog.clock_timestamp() where l.singleton returning l.fence into v.fence;
 return query select 'ACQUIRED'::text, v_token, v.fence, v_until;
end $$;

-- Renewal is allowed for the current (token, fence) even after expiry as long as nobody took over; any takeover bumps the fence.
create function public.renew_backlink_auto_contact_engine_lease(p_token uuid, p_fence bigint, p_ttl_seconds integer)
returns table(status text, lease_until timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
declare v public.backlink_auto_contact_engine_lease%rowtype; v_until timestamptz;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if p_token is null or p_fence is null or p_ttl_seconds is null or p_ttl_seconds not between 30 and 300 then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 perform pg_catalog.set_config('lock_timeout','5s',true);
 select * into v from public.backlink_auto_contact_engine_lease l where l.singleton for update;
 if not found or v.owner_token is distinct from p_token or v.fence <> p_fence then return query select 'LOST'::text, null::timestamptz; return; end if;
 v_until := pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_ttl_seconds);
 update public.backlink_auto_contact_engine_lease l set lease_until = v_until, updated_at = pg_catalog.clock_timestamp() where l.singleton;
 return query select 'RENEWED'::text, v_until;
end $$;

create function public.release_backlink_auto_contact_engine_lease(p_token uuid, p_fence bigint) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare v public.backlink_auto_contact_engine_lease%rowtype;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if p_token is null or p_fence is null then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 perform pg_catalog.set_config('lock_timeout','5s',true);
 select * into v from public.backlink_auto_contact_engine_lease l where l.singleton for update;
 if not found or v.owner_token is distinct from p_token or v.fence <> p_fence then return 'NOT_OWNER'; end if;
 update public.backlink_auto_contact_engine_lease l set owner_token = null, lease_until = null, updated_at = pg_catalog.clock_timestamp() where l.singleton;
 return 'RELEASED';
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- D. Windows: claim and commit
-- ---------------------------------------------------------------------------------------------------------------------------
create function public.claim_backlink_auto_contact_window(p_stage text, p_token uuid, p_fence bigint, p_size integer, p_retry_slots integer)
returns table(window_id uuid, slot integer, workspace_id uuid, origin text, wrapped boolean)
language plpgsql volatile security definer set search_path = '' as $$
declare cur public.backlink_auto_contact_step_cursors%rowtype; v_retry uuid[]; v_forward uuid[]; v_wrapped uuid[]; v_need integer; v_wrap integer; v_id uuid;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 if p_stage is null or p_stage not in ('selection','continuation') or p_size is null or p_size not between 1 and 25
    or p_retry_slots is null or p_retry_slots < 0 or p_retry_slots > p_size / 2 then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 perform public._backlink_auto_contact_durable_assert_owner(p_token, p_fence);
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_auto_contact_durable:cursor:' || p_stage, 0));
 insert into public.backlink_auto_contact_step_cursors(stage) values (p_stage) on conflict do nothing;
 select * into cur from public.backlink_auto_contact_step_cursors c where c.stage = p_stage for update;
 -- the same owner generation asking again gets the SAME uncommitted window (stable across a repeated call)
 if cur.window_id is not null and cur.window_fence = p_fence then
  v_id := cur.window_id; v_retry := cur.window_retry; v_forward := cur.window_forward; v_wrap := cur.window_wrap_index;
 else
  select coalesce(pg_catalog.array_agg(w.workspace_id order by w.first_due, w.workspace_id), '{}') into v_retry from (
   select f.workspace_id, pg_catalog.min(f.next_attempt_at) as first_due from public.backlink_auto_contact_step_deferrals f
   where f.stage = p_stage and f.next_attempt_at <= pg_catalog.clock_timestamp() and public._backlink_auto_contact_orchestration_enabled(f.workspace_id)
   group by f.workspace_id order by pg_catalog.min(f.next_attempt_at), f.workspace_id limit p_retry_slots) w;
  -- a retry served here is not due again for 60 s unless re-recorded: persistent retries rotate and never monopolise the retry places
  update public.backlink_auto_contact_step_deferrals f set next_attempt_at = pg_catalog.clock_timestamp() + interval '60 seconds', updated_at = pg_catalog.clock_timestamp()
   where f.stage = p_stage and f.workspace_id = any (v_retry) and f.next_attempt_at <= pg_catalog.clock_timestamp();
  v_need := p_size - pg_catalog.cardinality(v_retry);
  select coalesce(pg_catalog.array_agg(x.workspace_id order by x.workspace_id), '{}') into v_forward from (
   select c.workspace_id from public.automation_workspace_controls c
   where c.backlinks_enabled is true and c.backlink_autonomy_enabled is true and c.disabled_reason is null
     and (cur.last_workspace_id is null or c.workspace_id > cur.last_workspace_id) and c.workspace_id <> all (v_retry)
   order by c.workspace_id limit v_need) x;
  v_wrap := null;
  if pg_catalog.cardinality(v_forward) < v_need and cur.last_workspace_id is not null then
   select coalesce(pg_catalog.array_agg(x.workspace_id order by x.workspace_id), '{}') into v_wrapped from (
    select c.workspace_id from public.automation_workspace_controls c
    where c.backlinks_enabled is true and c.backlink_autonomy_enabled is true and c.disabled_reason is null
      and c.workspace_id <= cur.last_workspace_id and c.workspace_id <> all (v_retry)
    order by c.workspace_id limit v_need - pg_catalog.cardinality(v_forward)) x;
   if pg_catalog.cardinality(v_wrapped) > 0 then v_wrap := pg_catalog.cardinality(v_forward); v_forward := v_forward || v_wrapped; end if;
  end if;
  v_id := pg_catalog.gen_random_uuid();
  update public.backlink_auto_contact_step_cursors c set window_id = v_id, window_fence = p_fence, window_retry = v_retry,
    window_forward = v_forward, window_wrap_index = v_wrap, updated_at = pg_catalog.clock_timestamp() where c.stage = p_stage;
 end if;
 if pg_catalog.cardinality(v_retry) + pg_catalog.cardinality(v_forward) = 0 then
  return query select v_id, 0, null::uuid, 'none'::text, false; return;
 end if;
 return query
  select v_id, (pg_catalog.row_number() over (order by u.ord))::integer, u.ws, u.origin, u.wrapped from (
   select r.ws, r.ord::integer as ord, 'retry'::text as origin, false as wrapped from pg_catalog.unnest(v_retry) with ordinality as r(ws, ord)
   union all
   select f.ws, (pg_catalog.cardinality(v_retry) + f.ord)::integer, 'forward'::text, (v_wrap is not null and f.ord > v_wrap)
   from pg_catalog.unnest(v_forward) with ordinality as f(ws, ord)) u;
end $$;

create function public.commit_backlink_auto_contact_window(p_stage text, p_token uuid, p_fence bigint, p_window uuid, p_settled uuid[])
returns table(status text, generation bigint, advanced integer, swept boolean)
language plpgsql volatile security definer set search_path = '' as $$
declare cur public.backlink_auto_contact_step_cursors%rowtype; v_prefix integer := 0; v_i integer; v_swept boolean := false; v_last uuid;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 if p_stage is null or p_stage not in ('selection','continuation') or p_window is null then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_auto_contact_durable:cursor:' || p_stage, 0));
 select * into cur from public.backlink_auto_contact_step_cursors c where c.stage = p_stage for update;
 if not found then raise exception 'AUTO_CONTACT_DURABLE_NO_CURSOR'; end if;
 -- replay of an already applied commit is a no-op and needs no lease (it mutates nothing)
 if cur.last_commit_window_id is not distinct from p_window then
  return query select 'ALREADY_APPLIED'::text, cur.generation, 0, false; return;
 end if;
 perform public._backlink_auto_contact_durable_assert_owner(p_token, p_fence);
 if cur.window_id is distinct from p_window or cur.window_fence is distinct from p_fence then
  return query select 'STALE'::text, cur.generation, 0, false; return;
 end if;
 if exists (select 1 from pg_catalog.unnest(coalesce(p_settled, '{}'::uuid[])) s(ws) where s.ws is null or s.ws <> all (cur.window_retry || cur.window_forward)) then
  raise exception 'AUTO_CONTACT_DURABLE_SETTLED_OUTSIDE_WINDOW';
 end if;
 for v_i in 1 .. pg_catalog.cardinality(cur.window_forward) loop
  exit when cur.window_forward[v_i] <> all (coalesce(p_settled, '{}'::uuid[]));
  v_prefix := v_i;
 end loop;
 if v_prefix > 0 then
  v_last := cur.window_forward[v_prefix];
  v_swept := cur.window_wrap_index is not null and v_prefix > cur.window_wrap_index;
 end if;
 update public.backlink_auto_contact_step_cursors c set
   last_workspace_id = case when v_prefix > 0 then v_last else c.last_workspace_id end,
   generation = c.generation + case when v_prefix > 0 then 1 else 0 end,
   sweep_count = c.sweep_count + case when v_swept then 1 else 0 end,
   window_id = null, window_fence = null, window_retry = '{}', window_forward = '{}', window_wrap_index = null,
   last_commit_window_id = p_window, updated_at = pg_catalog.clock_timestamp()
  where c.stage = p_stage returning c.generation into cur.generation;
 return query select (case when v_prefix > 0 then 'ADVANCED' else 'NOOP' end)::text, cur.generation, v_prefix, v_swept;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- E. Durable deferrals (idempotent by event id) and their clearing
-- ---------------------------------------------------------------------------------------------------------------------------
create function public.record_backlink_auto_contact_deferral(
  p_stage text, p_token uuid, p_fence bigint, p_window uuid, p_workspace uuid, p_kind text, p_subject uuid, p_cause text, p_reason text, p_event uuid)
returns table(failure_count integer, next_attempt_at timestamptz, escalated boolean, replayed boolean)
language plpgsql volatile security definer set search_path = '' as $$
declare e public.backlink_auto_contact_step_deferral_events%rowtype; f public.backlink_auto_contact_step_deferrals%rowtype;
  v_n integer; v_esc boolean; v_next timestamptz; v_now timestamptz; v_found boolean;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 if p_stage is null or p_stage not in ('selection','continuation') or p_event is null or p_workspace is null or p_subject is null or p_window is null
    or p_kind is null or p_kind not in ('workspace','resume_decision','discovery_page','begin_preparation','begin_attempt','open_token','selection_source')
    or p_cause is null or p_cause not in ('FAILURE','BUDGET','DEADLINE','PAGINATION')
    or p_reason is null or p_reason !~ '^[A-Z][A-Z0-9_]{2,63}$' then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_auto_contact_durable:event:' || p_event::text, 0));
 select * into e from public.backlink_auto_contact_step_deferral_events x where x.event_id = p_event;
 if found then
  if e.stage <> p_stage or e.workspace_id <> p_workspace or e.subject_kind <> p_kind or e.subject_id <> p_subject then raise exception 'AUTO_CONTACT_DURABLE_EVENT_CONFLICT'; end if;
  return query select e.failure_count, e.next_attempt_at, e.escalated, true; return;
 end if;
 perform public._backlink_auto_contact_durable_assert_owner(p_token, p_fence);
 if not public._backlink_auto_contact_durable_window_member(p_stage, p_window, p_workspace) then raise exception 'AUTO_CONTACT_DURABLE_WORKSPACE_NOT_IN_WINDOW'; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then raise exception 'AUTO_CONTACT_DURABLE_WORKSPACE_NOT_ENABLED'; end if;
 if not public._backlink_auto_contact_durable_subject_ok(p_workspace, p_kind, p_subject) then raise exception 'AUTO_CONTACT_DURABLE_SUBJECT_INVALID'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_auto_contact_durable:deferral:' || p_stage || ':' || p_workspace::text || ':' || p_kind || ':' || p_subject::text, 0));
 v_now := pg_catalog.clock_timestamp();
 select * into f from public.backlink_auto_contact_step_deferrals d where d.stage = p_stage and d.workspace_id = p_workspace and d.subject_kind = p_kind and d.subject_id = p_subject for update;
 v_found := found;
 if p_cause = 'FAILURE' then
  v_n := least(coalesce(f.failure_count, 0) + 1, 8);
  v_esc := v_n >= 8;
  v_next := v_now + case when v_esc then interval '24 hours' else public._backlink_auto_contact_durable_backoff(v_n) end;
  insert into public.backlink_auto_contact_step_deferrals as d (stage, workspace_id, subject_kind, subject_id, cause, reason_code, failure_count, next_attempt_at, escalated_at, created_at, updated_at)
   values (p_stage, p_workspace, p_kind, p_subject, 'FAILURE', p_reason, v_n, v_next, case when v_esc then coalesce(f.escalated_at, v_now) else null end, v_now, v_now)
  on conflict (stage, workspace_id, subject_kind, subject_id) do update set cause = 'FAILURE', reason_code = excluded.reason_code, failure_count = excluded.failure_count,
    next_attempt_at = excluded.next_attempt_at, escalated_at = excluded.escalated_at, updated_at = excluded.updated_at;
 elsif v_found and f.cause = 'FAILURE' then
  -- a budget/deadline/pagination note never weakens a failure backoff
  v_n := f.failure_count; v_esc := f.escalated_at is not null; v_next := f.next_attempt_at;
 else
  v_n := 0; v_esc := false; v_next := v_now;
  insert into public.backlink_auto_contact_step_deferrals as d (stage, workspace_id, subject_kind, subject_id, cause, reason_code, failure_count, next_attempt_at, created_at, updated_at)
   values (p_stage, p_workspace, p_kind, p_subject, p_cause, p_reason, 0, v_next, v_now, v_now)
  on conflict (stage, workspace_id, subject_kind, subject_id) do update set cause = excluded.cause, reason_code = excluded.reason_code, next_attempt_at = excluded.next_attempt_at, updated_at = excluded.updated_at;
 end if;
 insert into public.backlink_auto_contact_step_deferral_events(event_id, stage, workspace_id, subject_kind, subject_id, cause, failure_count, next_attempt_at, escalated, recorded_at)
  values (p_event, p_stage, p_workspace, p_kind, p_subject, p_cause, v_n, v_next, v_esc, v_now);
 delete from public.backlink_auto_contact_step_deferral_events x where x.event_id in (
  select y.event_id from public.backlink_auto_contact_step_deferral_events y where y.recorded_at < v_now - interval '7 days' order by y.recorded_at limit 25);
 return query select v_n, v_next, v_esc, false;
end $$;

create function public.clear_backlink_auto_contact_deferral(p_stage text, p_token uuid, p_fence bigint, p_window uuid, p_workspace uuid, p_kind text, p_subject uuid)
returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare v_n integer;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if p_stage is null or p_stage not in ('selection','continuation') or p_window is null or p_workspace is null or p_kind is null or p_subject is null then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 perform public._backlink_auto_contact_durable_assert_owner(p_token, p_fence);
 if not public._backlink_auto_contact_durable_window_member(p_stage, p_window, p_workspace) then raise exception 'AUTO_CONTACT_DURABLE_WORKSPACE_NOT_IN_WINDOW'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('backlink_auto_contact_durable:deferral:' || p_stage || ':' || p_workspace::text || ':' || p_kind || ':' || p_subject::text, 0));
 delete from public.backlink_auto_contact_step_deferrals d where d.stage = p_stage and d.workspace_id = p_workspace and d.subject_kind = p_kind and d.subject_id = p_subject;
 get diagnostics v_n = row_count;
 return v_n;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- F. Lists v2 (read only, deferrals excluded, origin-aware resume)
-- ---------------------------------------------------------------------------------------------------------------------------
create function public.list_backlink_auto_contact_resume_candidates_v2(p_workspace uuid, p_limit integer, p_origin text)
returns table(decision_id uuid, resume_state text, origin text)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if p_workspace is null or p_limit is null or p_limit < 1 or p_limit > 100 or p_origin is null or p_origin not in ('root','successor') then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
 return query
  select d.id, coalesce(r.state, 'pending'), o.origin
  from public.backlink_auto_contact_decisions d
  cross join lateral (select public._backlink_auto_contact_decision_origin(d.id) as origin) o
  left join public.backlink_auto_contact_decision_resumes r on r.decision_id = d.id
  where d.workspace_id = p_workspace and d.outcome = 'AUTO_SELECTED' and o.origin = p_origin
    and (r.decision_id is null or (r.state in ('pending','retry_scheduled') and (r.next_attempt_at is null or r.next_attempt_at <= pg_catalog.clock_timestamp())))
    and not exists (select 1 from public.backlink_auto_contact_step_deferrals f
      where f.stage = case p_origin when 'root' then 'selection' else 'continuation' end and f.workspace_id = p_workspace
        and f.subject_kind = 'resume_decision' and f.subject_id = d.id and f.next_attempt_at > pg_catalog.clock_timestamp())
  order by r.next_attempt_at asc nulls first, d.created_at asc, d.id asc
  limit p_limit;
end $$;

create function public.list_backlink_auto_contact_continuation_candidates_v2(p_workspace uuid, p_limit integer)
returns table(predecessor_decision_id uuid, source_resolution_task_id uuid, opportunity_id uuid, chain_depth integer, continuation_state text)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if p_workspace is null or p_limit is null or p_limit not between 1 and 100 then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
 return query select c.predecessor_decision_id, c.source_resolution_task_id, c.opportunity_id, c.predecessor_chain_depth, c.state
 from public.backlink_auto_contact_continuations c
 where c.workspace_id = p_workspace and c.terminal_at is null and (c.next_attempt_at is null or c.next_attempt_at <= pg_catalog.clock_timestamp())
 and not exists (select 1 from public.backlink_auto_contact_continuation_attempts a where a.predecessor_decision_id = c.predecessor_decision_id
   and a.result is null and a.lease_until > pg_catalog.clock_timestamp())
 and not exists (select 1 from public.backlink_auto_contact_step_deferrals f where f.stage = 'continuation' and f.workspace_id = p_workspace
   and f.subject_kind = 'begin_attempt' and f.subject_id = c.predecessor_decision_id and f.next_attempt_at > pg_catalog.clock_timestamp())
 order by coalesce(c.next_attempt_at, c.created_at), c.predecessor_decision_id limit p_limit;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- G. Discovery v2: reading never advances the cursor; ack advances it only over rows that are settled or durably deferred
-- ---------------------------------------------------------------------------------------------------------------------------
create function public.discover_backlink_auto_contact_continuations_v2(p_workspace uuid, p_token uuid, p_fence bigint, p_limit integer)
returns table(decision_id uuid, disposition text, scanned integer, scan_end_decision_id uuid, exhausted boolean)
language plpgsql volatile security definer set search_path = '' as $$
declare v_after timestamptz; v_id uuid; v_until timestamptz; v_until_id uuid; d public.backlink_auto_contact_decisions%rowtype; k record;
  v_scanned integer := 0; v_last uuid; v_ids uuid[] := '{}'; v_disp text[] := '{}'; v_code text;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 if p_workspace is null or p_limit is null or p_limit not between 1 and 100 then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 perform public._backlink_auto_contact_durable_assert_owner(p_token, p_fence);
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_continuation:discovery:' || p_workspace::text, 0)) then return; end if;
 perform pg_catalog.set_config('lock_timeout','5s',true);
 insert into public.backlink_auto_contact_discovery_cursors(workspace_id) values (p_workspace) on conflict do nothing;
 select c.after_created_at, c.after_id, c.sweep_until_created_at, c.sweep_until_id into v_after, v_id, v_until, v_until_id
 from public.backlink_auto_contact_discovery_cursors c where c.workspace_id = p_workspace;
 if v_until is null then
  select x.created_at, x.id into v_until, v_until_id from public.backlink_auto_contact_decisions x
  where x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED' order by x.created_at desc, x.id desc limit 1;
  if v_until is not null then
   update public.backlink_auto_contact_discovery_cursors c set sweep_until_created_at = v_until, sweep_until_id = v_until_id where c.workspace_id = p_workspace;
  end if;
 end if;
 if v_until is null then return query select null::uuid, 'NONE'::text, 0, null::uuid, true; return; end if;
 for d in select x.* from public.backlink_auto_contact_decisions x
  where x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED' and (x.created_at, x.id) <= (v_until, v_until_id)
    and (v_after is null or (x.created_at, x.id) > (v_after, v_id))
  order by x.created_at, x.id limit p_limit loop
  v_scanned := v_scanned + 1; v_last := d.id;
  if exists (select 1 from public.backlink_auto_contact_decisions x where x.supersedes_decision_id = d.id)
     or exists (select 1 from public.backlink_auto_contact_continuations c where c.predecessor_decision_id = d.id) then continue; end if;
  if exists (select 1 from public.backlink_auto_contact_step_deferrals f where f.stage = 'continuation' and f.workspace_id = p_workspace
     and f.subject_kind = 'discovery_page' and f.subject_id = d.id and f.next_attempt_at > pg_catalog.clock_timestamp()) then continue; end if;
  begin
   v_code := null;
   if public._backlink_auto_contact_decision_fingerprint(d.id) is null then
    perform public._backlink_auto_contact_continuation_notice(p_workspace, d.id, 'DECISION_ADDRESS_UNPROVEN');
    v_code := 'DECISION_ADDRESS_UNPROVEN';
   else
    begin
     perform public._backlink_contact_selection_context_internal(p_workspace, d.source_resolution_task_id, d.id);
    exception when others then
     if sqlerrm <> 'CONTACT_SELECTION_CONTEXT_INVALID' then raise; end if;
     perform public._backlink_auto_contact_continuation_notice(p_workspace, d.id, 'CONTACT_SELECTION_CONTEXT_INVALID');
     v_code := 'CONTACT_SELECTION_CONTEXT_INVALID';
    end;
    if v_code is null then
     if exists (select 1 from public.backlink_auto_contact_preparation_retries x where x.predecessor_decision_id = d.id
        and (x.terminal_at is not null or x.next_attempt_at > pg_catalog.clock_timestamp())) then continue; end if;
     select * into k from public._backlink_auto_contact_continuation_check(p_workspace, d.id);
     if k.o_code in ('HUMAN_DECISION_EXISTS','OUTREACH_EXISTS','CHAIN_LIMIT_REACHED','DECISION_ADDRESS_UNPROVEN') then
      perform public._backlink_auto_contact_continuation_notice(p_workspace, d.id, k.o_code);
     end if;
     v_code := k.o_code;
    end if;
   end if;
   v_ids := v_ids || d.id; v_disp := v_disp || v_code;
  exception when others then
   -- one poisoned row must not block the sweep (R7): reported as ROW_ERROR so the caller can defer it durably; lock/serialization/cancel conditions are never swallowed
   if sqlstate in ('55P03','40001','40P01','57014','25P02') then raise; end if;
   v_ids := v_ids || d.id; v_disp := v_disp || 'ROW_ERROR'::text;
  end;
 end loop;
 if pg_catalog.cardinality(v_ids) = 0 then
  return query select null::uuid, 'NONE'::text, v_scanned, v_last, v_scanned < p_limit; return;
 end if;
 return query select x.id, x.disp, v_scanned, v_last, v_scanned < p_limit from rows from (pg_catalog.unnest(v_ids), pg_catalog.unnest(v_disp)) as x(id, disp);
end $$;

create function public.ack_backlink_auto_contact_discovery(p_workspace uuid, p_token uuid, p_fence bigint, p_through uuid, p_settled uuid[])
returns table(status text, swept boolean)
language plpgsql volatile security definer set search_path = '' as $$
declare v_after timestamptz; v_id uuid; v_until timestamptz; v_until_id uuid; t public.backlink_auto_contact_decisions%rowtype; d public.backlink_auto_contact_decisions%rowtype; v_n integer := 0; v_swept boolean := false;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise exception 'AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED'; end if;
 if p_workspace is null or p_through is null then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 perform public._backlink_auto_contact_durable_assert_owner(p_token, p_fence);
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then raise exception 'AUTO_CONTACT_DURABLE_WORKSPACE_NOT_ENABLED'; end if;
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('backlink_contact_continuation:discovery:' || p_workspace::text, 0)) then
  return query select 'BUSY'::text, false; return;
 end if;
 perform pg_catalog.set_config('lock_timeout','5s',true);
 select c.after_created_at, c.after_id, c.sweep_until_created_at, c.sweep_until_id into v_after, v_id, v_until, v_until_id
 from public.backlink_auto_contact_discovery_cursors c where c.workspace_id = p_workspace for update;
 if not found or v_until is null then return query select 'NO_SWEEP'::text, false; return; end if;
 if v_after is not null and v_id = p_through then return query select 'ALREADY_APPLIED'::text, false; return; end if;
 select * into t from public.backlink_auto_contact_decisions x where x.id = p_through and x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED';
 if not found or (t.created_at, t.id) > (v_until, v_until_id) or (v_after is not null and (t.created_at, t.id) <= (v_after, v_id)) then
  raise exception 'AUTO_CONTACT_DISCOVERY_ACK_OUT_OF_RANGE';
 end if;
 for d in select x.* from public.backlink_auto_contact_decisions x
  where x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED' and (x.created_at, x.id) <= (t.created_at, t.id)
    and (v_after is null or (x.created_at, x.id) > (v_after, v_id))
  order by x.created_at, x.id limit 101 loop
  v_n := v_n + 1;
  if v_n > 100 then raise exception 'AUTO_CONTACT_DISCOVERY_ACK_RANGE_TOO_LARGE'; end if;
  if not (d.id = any (coalesce(p_settled, '{}'::uuid[])) or public._backlink_auto_contact_discovery_silent(d.id, p_workspace)) then
   raise exception 'AUTO_CONTACT_DISCOVERY_ACK_GAP';
  end if;
 end loop;
 if not exists (select 1 from public.backlink_auto_contact_decisions x where x.workspace_id = p_workspace and x.outcome = 'AUTO_SELECTED'
    and (x.created_at, x.id) > (t.created_at, t.id) and (x.created_at, x.id) <= (v_until, v_until_id)) then
  update public.backlink_auto_contact_discovery_cursors c set after_created_at = null, after_id = null, sweep_until_created_at = null, sweep_until_id = null where c.workspace_id = p_workspace;
  v_swept := true;
 else
  update public.backlink_auto_contact_discovery_cursors c set after_created_at = t.created_at, after_id = t.id where c.workspace_id = p_workspace;
 end if;
 return query select 'ACKED'::text, v_swept;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- H. Recovery and supervision reads (aggregates and constant fields only; no address, token or message)
-- ---------------------------------------------------------------------------------------------------------------------------
create function public.list_backlink_auto_contact_open_preparations(p_workspace uuid, p_limit integer, p_after uuid)
returns table(attempt_id uuid, predecessor_decision_id uuid, lane text, age_seconds integer, lease_expired boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if p_workspace is null or p_limit is null or p_limit not between 1 and 100 then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
 return query select u.id, u.predecessor_decision_id, u.lane,
   least(2147483647, greatest(0, floor(extract(epoch from (pg_catalog.clock_timestamp() - u.created_at)))))::integer, u.lease_until <= pg_catalog.clock_timestamp()
 from (
  select a.id, a.predecessor_decision_id, 'preparation'::text as lane, a.created_at, a.lease_until from public.backlink_auto_contact_preparation_attempts a where a.workspace_id = p_workspace and a.result is null
  union all
  select b.id, b.predecessor_decision_id, 'execution'::text, b.created_at, b.lease_until from public.backlink_auto_contact_continuation_attempts b where b.workspace_id = p_workspace and b.result is null
 ) u where p_after is null or u.id > p_after order by u.id limit p_limit;
end $$;

create function public.list_backlink_auto_contact_stopped_sources(p_workspace uuid, p_limit integer, p_after uuid)
returns table(source_resolution_task_id uuid, state text, category text, attempt_count integer, next_attempt_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if p_workspace is null or p_limit is null or p_limit not between 1 and 100 then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return; end if;
 return query select s.source_resolution_task_id, s.state, s.category, s.attempt_count, s.next_attempt_at
 from public.backlink_auto_contact_selection_attempts s
 where s.workspace_id = p_workspace and s.state in ('blocked','retry_scheduled','exhausted') and (p_after is null or s.source_resolution_task_id > p_after)
 order by s.source_resolution_task_id limit p_limit;
end $$;

create function public.count_backlink_auto_contact_origin_unproven(p_workspace uuid) returns integer
language plpgsql stable security definer set search_path = '' as $$
declare v_n integer;
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if p_workspace is null then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then return 0; end if;
 select count(*)::integer into v_n from (select 1 from public.backlink_auto_contact_decisions d
  where d.workspace_id = p_workspace and d.outcome = 'AUTO_SELECTED' and d.supersedes_decision_id is not null
    and public._backlink_auto_contact_decision_origin(d.id) = 'unproven' limit 100) x;
 return v_n;
end $$;

create function public.summarize_backlink_auto_contact_step_deferrals(p_stage text)
returns table(subject_kind text, cause text, escalated boolean, total integer)
language plpgsql stable security definer set search_path = '' as $$
begin
 if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_DURABLE_FORBIDDEN'; end if;
 if p_stage is null or p_stage not in ('selection','continuation') then raise exception 'AUTO_CONTACT_DURABLE_INVALID_INPUT'; end if;
 return query select f.subject_kind, f.cause, f.escalated_at is not null, count(*)::integer
 from public.backlink_auto_contact_step_deferrals f where f.stage = p_stage group by f.subject_kind, f.cause, f.escalated_at is not null
 order by 1, 2, 3;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- I. Inventory (re-emitted with every earlier entry), ACL closure, assertion
-- ---------------------------------------------------------------------------------------------------------------------------
create or replace function public._backlink_auto_contact_continuation_expected_objects()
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
  ('sequence','public.backlink_auto_contact_continuation_notices_id_seq',false),
  ('function','public._backlink_auto_contact_durable_assert_owner(uuid,bigint)',false),
  ('function','public._backlink_auto_contact_durable_window_member(text,uuid,uuid)',false),
  ('function','public._backlink_auto_contact_durable_subject_ok(uuid,text,uuid)',false),
  ('function','public._backlink_auto_contact_durable_backoff(integer)',false),
  ('function','public._backlink_auto_contact_decision_origin(uuid)',false),
  ('function','public._backlink_auto_contact_discovery_silent(uuid,uuid)',false),
  ('function','public.acquire_backlink_auto_contact_engine_lease(integer)',true),
  ('function','public.renew_backlink_auto_contact_engine_lease(uuid,bigint,integer)',true),
  ('function','public.release_backlink_auto_contact_engine_lease(uuid,bigint)',true),
  ('function','public.claim_backlink_auto_contact_window(text,uuid,bigint,integer,integer)',true),
  ('function','public.commit_backlink_auto_contact_window(text,uuid,bigint,uuid,uuid[])',true),
  ('function','public.record_backlink_auto_contact_deferral(text,uuid,bigint,uuid,uuid,text,uuid,text,text,uuid)',true),
  ('function','public.clear_backlink_auto_contact_deferral(text,uuid,bigint,uuid,uuid,text,uuid)',true),
  ('function','public.list_backlink_auto_contact_resume_candidates_v2(uuid,integer,text)',true),
  ('function','public.list_backlink_auto_contact_continuation_candidates_v2(uuid,integer)',true),
  ('function','public.discover_backlink_auto_contact_continuations_v2(uuid,uuid,bigint,integer)',true),
  ('function','public.ack_backlink_auto_contact_discovery(uuid,uuid,bigint,uuid,uuid[])',true),
  ('function','public.list_backlink_auto_contact_open_preparations(uuid,integer,uuid)',true),
  ('function','public.list_backlink_auto_contact_stopped_sources(uuid,integer,uuid)',true),
  ('function','public.count_backlink_auto_contact_origin_unproven(uuid)',true),
  ('function','public.summarize_backlink_auto_contact_step_deferrals(text)',true),
  ('table','public.backlink_auto_contact_engine_lease',false),
  ('table','public.backlink_auto_contact_step_cursors',false),
  ('table','public.backlink_auto_contact_step_deferrals',false),
  ('table','public.backlink_auto_contact_step_deferral_events',false)
$$;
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

commit;
