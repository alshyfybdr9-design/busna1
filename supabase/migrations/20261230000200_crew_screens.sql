-- 20261230 0200 stage 3a (driver + attendant screens) and security findings:
--   * F-4  server time for start/end; offline event times clamped to the trip window, never in the future
--   * undo: crew records (board / drop / not boarded) hold the parents' notification for 10 seconds
--          (notifications.deliver_after); undo_trip_event() reverts the record and cancels them
--   * F-3  resolve_blocked_trip(): owner only, audited way out of a trip blocked by a child on board
--   * F-9  rate limit on alert-creating crew actions (emergency, handover problem)
--   * end_trip(p_bus_checked): the "I checked the bus" step is recorded; false = check only
--   * start window: a trip with a scheduled time can start at most 60 minutes before it
--   * my_trips_today / trip_roster return what the crew screens need (stops, school, phones for calls)
--
-- Push delivery (not built yet, F-13) must send only notifications with deliver_after <= now().

-- ----------------------------------------------------------------- columns ---
alter table public.notifications add column deliver_after timestamptz not null default now();
create index notifications_due_idx on public.notifications(user_id, deliver_after desc);

alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('near', 'boarded', 'dropped', 'not_boarded', 'no_receiver', 'resolved', 'announcement', 'payment'));

alter table public.trip_events drop constraint trip_events_kind_check;
alter table public.trip_events add constraint trip_events_kind_check
  check (kind in ('start', 'board', 'drop', 'not_boarded', 'handover_problem', 'end', 'emergency', 'undo', 'resolve'));
-- the child's row before this event changed it (only for board / drop / not_boarded); used by undo
alter table public.trip_events add column prev_state jsonb;

alter table public.trip_students drop constraint trip_students_drop_method_check;
alter table public.trip_students add constraint trip_students_drop_method_check
  check (drop_method in ('code', 'manual', 'owner'));
alter table public.trip_students
  add column resolution text check (resolution in ('returned_to_school', 'returned_to_office', 'handed_to_guardian_at_office')),
  add column resolution_note text check (char_length(resolution_note) <= 200);

-- --------------------------------------------------------- notify_guardians ---
-- Same as stage 1 plus p_deliver_after (null = now). Callers with 5 arguments keep working.
drop function app.notify_guardians(uuid, uuid, uuid, text, jsonb);
create or replace function app.notify_guardians(p_company uuid, p_student uuid, p_trip uuid, p_kind text,
                                                p_data jsonb default '{}'::jsonb, p_deliver_after timestamptz default null)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  n integer;
begin
  insert into public.notifications(company_id, user_id, student_id, trip_id, kind, data, deliver_after)
  select p_company, g.user_id, p_student, p_trip, p_kind, coalesce(p_data, '{}'::jsonb),
         coalesce(p_deliver_after, pg_catalog.now())
    from public.student_guardians sg
    join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
   where sg.student_id = p_student and sg.company_id = p_company
  on conflict (user_id, trip_id, student_id, kind) where trip_id is not null do nothing;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- ------------------------------------------------------ apply_trip_event_core ---
-- Stage 1 body with: server time for start/end (F-4), clamped event times, prev_state for undo,
-- parents' notifications held for the undo window, alert rate limit (F-9), start window,
-- and the bus check on end.
create or replace function app.apply_trip_event_core(p_trip uuid, p_kind text, p_payload jsonb, p_client_event_id uuid, p_client_ts timestamptz)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_now timestamptz := pg_catalog.now();
  v_hold timestamptz := pg_catalog.now() + interval '10 seconds';   -- undo window (docs/ux.md §6 D4, §7 A2)
  v_at timestamptz;
  v_claim timestamptz;
  v_floor timestamptz;
  t public.trips%rowtype;
  ts public.trip_students%rowtype;
  v_ts_id uuid;
  v_method text;
  v_prev public.trip_events%rowtype;
  v_prev_state jsonb;
  v_result jsonb;
  v_student uuid;
  v_rec public.authorized_receivers%rowtype;
  v_name text;
  v_handed timestamptz;
  v_guardian uuid;
  v_relation text;
  v_onboard jsonb;
  v_checked text;
  r record;
begin
  p_payload := coalesce(p_payload, '{}'::jsonb);
  if pg_catalog.octet_length(p_payload::text) > 2000 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  t := app.crew_trip_for_update(p_trip);

  -- idempotent replay (offline sync): same client_event_id returns the stored result
  if p_client_event_id is not null then
    select * into v_prev from public.trip_events e
     where e.company_id = t.company_id and e.client_event_id = p_client_event_id;
    if found then
      if v_prev.trip_id <> t.id or v_prev.kind <> p_kind then
        raise exception 'invalid_input' using errcode = 'P0001';
      end if;
      return v_prev.result || jsonb_build_object('duplicate', true);
    end if;
  end if;

  -- F-4: the trip's own times are server times. A crew record keeps the device time (offline
  -- records happen before they reach us) but only inside the trip window and never in the future.
  if p_kind in ('start', 'end') then
    v_at := v_now;
  else
    v_at := coalesce(p_client_ts, v_now);
    if v_at > v_now + interval '2 minutes' or v_at < v_now - interval '24 hours' then
      raise exception 'invalid_time' using errcode = 'P0001';
    end if;
    if t.started_at is not null then
      -- an offline start reaches us late: accept records from the device's start time
      -- (at most 2 hours before the server start), then clamp them to the server start
      select e.client_ts into v_claim from public.trip_events e
       where e.trip_id = t.id and e.kind = 'start' and e.client_ts is not null and not (e.result ? 'already')
       order by e.id limit 1;
      v_floor := least(t.started_at, greatest(coalesce(v_claim, t.started_at), t.started_at - interval '2 hours'));
      if v_at < v_floor - interval '10 minutes' then
        raise exception 'invalid_time' using errcode = 'P0001';
      end if;
      v_at := greatest(v_at, t.started_at);
    end if;
    v_at := least(v_at, v_now);
  end if;

  -- F-9: alert-creating actions are limited per person (sync and online alike)
  if p_kind in ('emergency', 'handover_problem') then
    perform app.rate_limit('alert:' || v_uid, 20, interval '10 minutes');
  end if;

  case p_kind
  -- ------------------------------------------------------------------ start
  when 'start' then
    if t.status in ('in_progress', 'blocked') then
      v_result := jsonb_build_object('ok', true, 'already', true, 'status', t.status);
    elsif t.status = 'completed' then
      raise exception 'trip_completed' using errcode = 'P0001';
    elsif t.scheduled_at is not null and v_now < t.scheduled_at - interval '60 minutes' then
      raise exception 'too_early' using errcode = 'P0001';
    else
      update public.trips x set status = 'in_progress', started_at = v_now where x.id = t.id;
      update public.trip_students x set status = 'absent', updated_at = v_now
        from public.absences a
       where x.trip_id = t.id and x.status = 'expected' and a.student_id = x.student_id
         and a.company_id = t.company_id and a.day = t.service_date and a.direction in ('both', t.direction);
      perform app.audit(t.company_id, 'trip.start', 'trip', t.id,
                        jsonb_strip_nulls(jsonb_build_object('client_ts', p_client_ts)));
      v_result := jsonb_build_object('ok', true, 'status', 'in_progress');
    end if;

  -- ------------------------------------------------------------------ board
  when 'board' then
    if t.status <> 'in_progress' then
      raise exception 'trip_not_running' using errcode = 'P0001';
    end if;
    select x.ts_id, x.method into v_ts_id, v_method from app.trip_student_for_update(t, p_payload) x;
    select * into ts from public.trip_students x where x.id = v_ts_id;
    v_student := ts.student_id;
    if ts.status = 'boarded' then
      v_result := jsonb_build_object('ok', true, 'already', true, 'student_id', v_student, 'status', 'boarded');
    elsif ts.status = 'dropped' then
      raise exception 'already_dropped' using errcode = 'P0001';
    else
      v_prev_state := to_jsonb(ts);
      update public.trip_students x
         set status = 'boarded', boarded_at = v_at, boarded_by = v_uid, board_method = v_method, updated_at = v_now
       where x.id = ts.id;
      perform app.notify_guardians(t.company_id, v_student, t.id, 'boarded',
                                   jsonb_build_object('direction', t.direction, 'at', v_at), v_hold);
      v_result := jsonb_build_object('ok', true, 'student_id', v_student, 'status', 'boarded');
    end if;

  -- ------------------------------------------------------------------ drop
  when 'drop' then
    if t.status not in ('in_progress', 'blocked') then
      raise exception 'trip_not_running' using errcode = 'P0001';
    end if;
    select x.ts_id, x.method into v_ts_id, v_method from app.trip_student_for_update(t, p_payload) x;
    select * into ts from public.trip_students x where x.id = v_ts_id;
    v_student := ts.student_id;
    if ts.status = 'dropped' then
      v_result := jsonb_build_object('ok', true, 'already', true, 'student_id', v_student, 'status', 'dropped');
    elsif ts.status <> 'boarded' then
      raise exception 'not_on_board' using errcode = 'P0001';
    else
      if t.direction = 'to_home' then
        -- SAFETY RULE 3: hand over only to a linked guardian of THIS child or to a receiver on
        -- the parent's list. No free-text names (docs/security.md R-31, docs/ux.md §8).
        if nullif(p_payload->>'receiver_id', '') is not null then
          select * into v_rec from public.authorized_receivers ar
           where ar.id = (p_payload->>'receiver_id')::uuid and ar.student_id = v_student
             and ar.company_id = t.company_id and ar.is_active;
          if not found then
            raise exception 'receiver_not_authorized' using errcode = 'P0001';
          end if;
          v_name := v_rec.full_name;
          v_relation := v_rec.relation;
        elsif nullif(p_payload->>'guardian_id', '') is not null then
          select g.id, g.full_name, sg.relation into v_guardian, v_name, v_relation
            from public.student_guardians sg
            join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
           where sg.student_id = v_student and sg.company_id = t.company_id
             and g.id = (p_payload->>'guardian_id')::uuid;
          if v_guardian is null then
            raise exception 'receiver_not_authorized' using errcode = 'P0001';
          end if;
        else
          raise exception 'receiver_required' using errcode = 'P0001';
        end if;
        v_handed := v_at;
      end if;
      v_prev_state := to_jsonb(ts);
      update public.trip_students x
         set status = 'dropped', dropped_at = v_at, dropped_by = v_uid, drop_method = v_method,
             handed_to_receiver_id = v_rec.id, handed_to_guardian_id = v_guardian,
             handed_to_name = v_name, handed_to_relation = v_relation, handed_at = v_handed, updated_at = v_now
       where x.id = ts.id;
      perform app.notify_guardians(t.company_id, v_student, t.id, 'dropped',
                                   jsonb_strip_nulls(jsonb_build_object('direction', t.direction, 'at', v_at,
                                                      'receiver_name', v_name, 'receiver_relation', v_relation)), v_hold);
      v_result := jsonb_strip_nulls(jsonb_build_object('ok', true, 'student_id', v_student, 'status', 'dropped',
                                                       'receiver_name', v_name, 'receiver_relation', v_relation));
    end if;

  -- ------------------------------------------------------------ not_boarded
  when 'not_boarded' then
    if t.status <> 'in_progress' then
      raise exception 'trip_not_running' using errcode = 'P0001';
    end if;
    select x.ts_id, x.method into v_ts_id, v_method from app.trip_student_for_update(t, p_payload) x;
    select * into ts from public.trip_students x where x.id = v_ts_id;
    v_student := ts.student_id;
    if ts.status = 'no_show' then
      v_result := jsonb_build_object('ok', true, 'already', true, 'student_id', v_student, 'status', 'no_show');
    elsif ts.status <> 'expected' then
      raise exception 'invalid_state' using errcode = 'P0001';
    else
      v_prev_state := to_jsonb(ts);
      update public.trip_students x set status = 'no_show', updated_at = v_now where x.id = ts.id;
      perform app.notify_guardians(t.company_id, v_student, t.id, 'not_boarded',
                                   jsonb_build_object('direction', t.direction, 'at', v_at), v_hold);
      if t.direction = 'to_home' then
        -- a child who did not get on the bus home is a safety concern for the company
        insert into public.alerts(company_id, trip_id, kind, data, raised_by)
        values (t.company_id, t.id, 'missed_pickup', jsonb_build_object('student_id', v_student), v_uid);
      end if;
      v_result := jsonb_build_object('ok', true, 'student_id', v_student, 'status', 'no_show');
    end if;

  -- ------------------------------------------------------- handover problem
  when 'handover_problem' then
    if t.direction <> 'to_home' or t.status not in ('in_progress', 'blocked') then
      raise exception 'trip_not_running' using errcode = 'P0001';
    end if;
    if coalesce(p_payload->>'problem', '') not in ('unknown_receiver', 'no_receiver') then
      raise exception 'invalid_input' using errcode = 'P0001';
    end if;
    select x.ts_id, x.method into v_ts_id, v_method from app.trip_student_for_update(t, p_payload) x;
    select * into ts from public.trip_students x where x.id = v_ts_id;
    v_student := ts.student_id;
    if ts.status <> 'boarded' then
      raise exception 'not_on_board' using errcode = 'P0001';
    end if;
    insert into public.alerts(company_id, trip_id, kind, data, raised_by)
    values (t.company_id, t.id, p_payload->>'problem', jsonb_build_object('student_id', v_student), v_uid);
    if p_payload->>'problem' = 'no_receiver' then
      perform app.notify_guardians(t.company_id, v_student, t.id, 'no_receiver', jsonb_build_object('at', v_at));
    end if;
    v_result := jsonb_build_object('ok', true, 'student_id', v_student, 'status', 'boarded');

  -- ------------------------------------------------------------------ end
  -- payload.bus_checked: true = the driver ticked «تفقّدت الباص وما فيه أحد»; false = check only
  -- (refuses and alerts if a child is on board, otherwise answers bus_check_required and changes
  -- nothing); missing = stage-1 behaviour.
  when 'end' then
    v_checked := p_payload->>'bus_checked';
    if t.status = 'completed' then
      v_result := jsonb_build_object('ok', true, 'already', true, 'status', 'completed');
    elsif t.status not in ('in_progress', 'blocked') then
      raise exception 'trip_not_running' using errcode = 'P0001';
    else
      select jsonb_agg(jsonb_build_object('student_id', s.id, 'full_name', s.full_name) order by s.full_name)
        into v_onboard
        from public.trip_students x join public.students s on s.id = x.student_id and s.company_id = x.company_id
       where x.trip_id = t.id and x.status = 'boarded';

      if v_onboard is not null then
        -- SAFETY RULE 1: refuse, block the trip, alert driver + company
        update public.trips x set status = 'blocked', blocked_reason = 'child_onboard' where x.id = t.id;
        update public.alerts a set data = jsonb_build_object('students', v_onboard, 'driver_user_id', t.driver_user_id)
         where a.trip_id = t.id and a.kind = 'child_left_onboard' and a.resolved_at is null;
        if not found then
          insert into public.alerts(company_id, trip_id, kind, data, raised_by)
          values (t.company_id, t.id, 'child_left_onboard',
                  jsonb_build_object('students', v_onboard, 'driver_user_id', t.driver_user_id), v_uid);
        end if;
        perform app.audit(t.company_id, 'trip.end_refused', 'trip', t.id, jsonb_build_object('onboard', jsonb_array_length(v_onboard)));
        v_result := jsonb_build_object('ok', false, 'error', 'child_onboard', 'status', 'blocked', 'students', v_onboard);
      elsif v_checked = 'false' then
        v_result := jsonb_build_object('ok', false, 'error', 'bus_check_required', 'status', t.status);
      else
        for r in select x.id, x.student_id from public.trip_students x where x.trip_id = t.id and x.status = 'expected' loop
          update public.trip_students x set status = 'no_show', updated_at = v_now where x.id = r.id;
          perform app.notify_guardians(t.company_id, r.student_id, t.id, 'not_boarded',
                                       jsonb_build_object('direction', t.direction, 'at', v_now));
        end loop;
        update public.trips x set status = 'completed', ended_at = v_now, blocked_reason = null where x.id = t.id;
        update public.alerts a set resolved_at = v_now
         where a.trip_id = t.id and a.kind = 'child_left_onboard' and a.resolved_at is null;
        perform app.audit(t.company_id, 'trip.end', 'trip', t.id,
                          jsonb_strip_nulls(jsonb_build_object('bus_checked', v_checked = 'true', 'client_ts', p_client_ts)));
        v_result := jsonb_build_object('ok', true, 'status', 'completed');
      end if;
    end if;

  -- ------------------------------------------------------------ emergency
  when 'emergency' then
    insert into public.alerts(company_id, trip_id, kind, data, raised_by)
    values (t.company_id, t.id, 'emergency',
            jsonb_strip_nulls(jsonb_build_object(
              'note', app.clean_text(p_payload->>'note', 200),
              'at', v_at,
              'lat', case when (p_payload->>'lat') ~ '^-?[0-9]+(\.[0-9]+)?$' then (p_payload->>'lat')::double precision end,
              'lng', case when (p_payload->>'lng') ~ '^-?[0-9]+(\.[0-9]+)?$' then (p_payload->>'lng')::double precision end)),
            v_uid);
    perform app.audit(t.company_id, 'trip.emergency', 'trip', t.id);
    v_result := jsonb_build_object('ok', true);

  else
    raise exception 'invalid_input' using errcode = 'P0001';
  end case;

  insert into public.trip_events(company_id, trip_id, client_event_id, kind, student_id, payload, client_ts, actor_user_id,
                                 result, prev_state)
  values (t.company_id, t.id, p_client_event_id, p_kind, v_student, p_payload, p_client_ts, v_uid, v_result, v_prev_state);

  return v_result;
end;
$$;

-- Positions: a device time slightly ahead of the server is stored as server time (never in the future).
create or replace function app.push_position_core(p_trip uuid, p_lat double precision, p_lng double precision,
                                                  p_speed_kmh real, p_heading real, p_accuracy_m real, p_recorded_at timestamptz)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  perform app.require_driver_if_attendant(p_trip);
  if p_recorded_at is not null and p_recorded_at <= pg_catalog.now() + interval '2 minutes' then
    p_recorded_at := least(p_recorded_at, pg_catalog.now());
  end if;
  return app.push_position_inner(p_trip, p_lat, p_lng, p_speed_kmh, p_heading, p_accuracy_m, p_recorded_at);
end;
$$;

-- --------------------------------------------------------------- end_trip ---
drop function public.end_trip(uuid, uuid);
create or replace function public.end_trip(p_trip uuid, p_client_event_id uuid default null, p_bus_checked boolean default null)
returns jsonb language sql volatile security definer set search_path = ''
as $$
  select app.apply_trip_event(p_trip, 'end',
           jsonb_strip_nulls(jsonb_build_object('bus_checked', p_bus_checked)), p_client_event_id, null)
$$;

-- ------------------------------------------------------------------- undo ---
-- The person who recorded board / drop / not boarded can take it back within 10 seconds of the
-- server receiving it. The child's row goes back to what it was, the parents' notifications that
-- were still held are deleted (never sent), and an 'undo' event is appended. Audited.
create or replace function public.undo_trip_event(p_trip uuid, p_client_event_id uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_now timestamptz := pg_catalog.now();
  t public.trips%rowtype;
  e public.trip_events%rowtype;
  ts public.trip_students%rowtype;
  p jsonb;
  v_kind text;
  v_cancelled integer;
  v_result jsonb;
begin
  t := app.crew_trip_for_update(p_trip);
  select * into e from public.trip_events x
   where x.company_id = t.company_id and x.trip_id = t.id and x.client_event_id = p_client_event_id
   for update;
  if not found or e.actor_user_id is distinct from v_uid then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.trip_events u
              where u.trip_id = t.id and u.kind = 'undo' and u.payload->>'event_id' = e.id::text) then
    return jsonb_build_object('ok', true, 'already', true, 'student_id', e.student_id);
  end if;
  if e.kind not in ('board', 'drop', 'not_boarded') or e.prev_state is null then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  if v_now > e.server_ts + interval '10 seconds' then
    raise exception 'undo_expired' using errcode = 'P0001';
  end if;
  if t.status not in ('in_progress', 'blocked') then
    raise exception 'trip_not_running' using errcode = 'P0001';
  end if;

  select * into ts from public.trip_students x
   where x.trip_id = t.id and x.company_id = t.company_id and x.student_id = e.student_id
   for update;
  -- something else changed the child after this record: use a correction instead
  if ts.status is distinct from e.result->>'status' or ts.updated_at > e.server_ts then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;

  p := e.prev_state;
  update public.trip_students x
     set status = p->>'status',
         boarded_at = (p->>'boarded_at')::timestamptz, boarded_by = (p->>'boarded_by')::uuid,
         board_method = p->>'board_method',
         dropped_at = (p->>'dropped_at')::timestamptz, dropped_by = (p->>'dropped_by')::uuid,
         drop_method = p->>'drop_method',
         handed_to_guardian_id = (p->>'handed_to_guardian_id')::uuid,
         handed_to_receiver_id = (p->>'handed_to_receiver_id')::uuid,
         handed_to_name = p->>'handed_to_name', handed_to_relation = p->>'handed_to_relation',
         handed_at = (p->>'handed_at')::timestamptz,
         updated_at = v_now
   where x.id = ts.id;

  v_kind := case e.kind when 'board' then 'boarded' when 'drop' then 'dropped' else 'not_boarded' end;
  delete from public.notifications n
   where n.trip_id = t.id and n.student_id = e.student_id and n.kind = v_kind and n.deliver_after > v_now;
  get diagnostics v_cancelled = row_count;

  if e.kind = 'not_boarded' then
    update public.alerts a set resolved_at = v_now
     where a.trip_id = t.id and a.kind = 'missed_pickup' and a.resolved_at is null
       and a.data->>'student_id' = e.student_id::text and a.created_at >= e.server_ts;
  end if;

  v_result := jsonb_build_object('ok', true, 'student_id', e.student_id, 'status', p->>'status',
                                 'cancelled_notifications', v_cancelled);
  insert into public.trip_events(company_id, trip_id, kind, student_id, payload, actor_user_id, result)
  values (t.company_id, t.id, 'undo', e.student_id,
          jsonb_build_object('event_id', e.id, 'client_event_id', e.client_event_id, 'undone_kind', e.kind),
          v_uid, v_result);
  perform app.audit(t.company_id, 'trip.undo', 'trip', t.id,
                    jsonb_build_object('student_id', e.student_id, 'kind', e.kind));
  return v_result;
end;
$$;

-- ------------------------------------------------------ resolve_blocked_trip ---
-- F-3. The company OWNER records where a child who could not be handed over ended up (back at the
-- school, at the office, or collected there by a guardian). The child is no longer on board; if
-- nobody else is, a blocked trip completes. Owner only (not staff, not crew), audited, guardians told.
create or replace function public.resolve_blocked_trip(p_trip uuid, p_student uuid, p_resolution text, p_note text default null)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_now timestamptz := pg_catalog.now();
  v_note text := app.clean_text(p_note, 200);
  t public.trips%rowtype;
  ts public.trip_students%rowtype;
  v_onboard jsonb;
  v_result jsonb;
  r record;
begin
  select * into t from public.trips x where x.id = p_trip for update;
  if not found or not app.is_company_owner(t.company_id) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform app.rate_limit('resolve:' || v_uid, 60, interval '10 minutes');
  if coalesce(p_resolution, '') not in ('returned_to_school', 'returned_to_office', 'handed_to_guardian_at_office') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_resolution = 'handed_to_guardian_at_office' and (v_note is null or pg_catalog.char_length(v_note) < 2) then
    raise exception 'invalid_input' using errcode = 'P0001';   -- who collected the child
  end if;
  if t.status not in ('in_progress', 'blocked') then
    raise exception 'trip_not_running' using errcode = 'P0001';
  end if;

  select * into ts from public.trip_students x
   where x.trip_id = t.id and x.company_id = t.company_id and x.student_id = p_student
   for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if ts.status <> 'boarded' then
    raise exception 'not_on_board' using errcode = 'P0001';
  end if;

  update public.trip_students x
     set status = 'dropped', dropped_at = v_now, dropped_by = v_uid, drop_method = 'owner',
         resolution = p_resolution, resolution_note = v_note, updated_at = v_now
   where x.id = ts.id;

  update public.alerts a set resolved_at = v_now
   where a.trip_id = t.id and a.resolved_at is null and a.kind in ('unknown_receiver', 'no_receiver')
     and a.data->>'student_id' = p_student::text;

  perform app.notify_guardians(t.company_id, p_student, t.id, 'resolved',
                               jsonb_build_object('direction', t.direction, 'at', v_now, 'resolution', p_resolution));

  select jsonb_agg(jsonb_build_object('student_id', s.id, 'full_name', s.full_name) order by s.full_name)
    into v_onboard
    from public.trip_students x join public.students s on s.id = x.student_id and s.company_id = x.company_id
   where x.trip_id = t.id and x.status = 'boarded';

  if t.status = 'blocked' and v_onboard is null then
    for r in select x.id, x.student_id from public.trip_students x where x.trip_id = t.id and x.status = 'expected' loop
      update public.trip_students x set status = 'no_show', updated_at = v_now where x.id = r.id;
      perform app.notify_guardians(t.company_id, r.student_id, t.id, 'not_boarded',
                                   jsonb_build_object('direction', t.direction, 'at', v_now));
    end loop;
    update public.trips x set status = 'completed', ended_at = v_now, blocked_reason = null where x.id = t.id;
    update public.alerts a set resolved_at = v_now
     where a.trip_id = t.id and a.kind = 'child_left_onboard' and a.resolved_at is null;
    t.status := 'completed';
  elsif v_onboard is not null then
    update public.alerts a set data = a.data || jsonb_build_object('students', v_onboard)
     where a.trip_id = t.id and a.kind = 'child_left_onboard' and a.resolved_at is null;
  end if;

  v_result := jsonb_build_object('ok', true, 'student_id', p_student, 'status', 'dropped', 'trip_status', t.status);
  insert into public.trip_events(company_id, trip_id, kind, student_id, payload, actor_user_id, result)
  values (t.company_id, t.id, 'resolve', p_student,
          jsonb_strip_nulls(jsonb_build_object('resolution', p_resolution, 'note', v_note)), v_uid, v_result);
  perform app.audit(t.company_id, 'trip.resolve', 'trip', t.id,
                    jsonb_strip_nulls(jsonb_build_object('student_id', p_student, 'resolution', p_resolution,
                                                         'note', v_note, 'trip_status', t.status)));
  return v_result;
end;
$$;

-- ------------------------------------------------------- notifications due ---
-- Parents see a notification only once it is due (after the crew's undo window).
create or replace function public.my_notifications(p_limit integer default 50)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_now timestamptz := pg_catalog.now();
begin
  return jsonb_build_object(
    'unread', (select count(*) from public.notifications n
                where n.user_id = v_uid and n.read_at is null and n.deliver_after <= v_now),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', n.id, 'kind', n.kind, 'data', n.data, 'created_at', n.created_at, 'read_at', n.read_at,
               'student_id', n.student_id, 'student_name', s.full_name, 'trip_id', n.trip_id,
               'direction', t.direction, 'company_name', c.name)
               order by n.created_at desc)
        from (select * from public.notifications x where x.user_id = v_uid and x.deliver_after <= v_now
               order by x.created_at desc limit least(greatest(coalesce(p_limit, 50), 1), 100)) n
        join public.companies c on c.id = n.company_id
        left join public.students s on s.id = n.student_id and s.company_id = n.company_id
        left join public.trips t on t.id = n.trip_id and t.company_id = n.company_id), '[]'::jsonb));
end;
$$;

-- Held notifications are not visible to their owner through the table either.
drop policy notifications_own on public.notifications;
create policy notifications_own on public.notifications for select to authenticated
  using (user_id = (select auth.uid()) and deliver_after <= now());

create or replace function public.mark_notifications_read(p_ids uuid[] default null)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  n integer;
begin
  update public.notifications x set read_at = pg_catalog.now()
   where x.user_id = v_uid and x.read_at is null and x.deliver_after <= pg_catalog.now()
     and (p_ids is null or x.id = any (p_ids));
  get diagnostics n = row_count;
  return n;
end;
$$;

-- --------------------------------------------------------------- crew: today ---
create or replace function public.my_trips_today()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'trip_id', t.id, 'company_id', t.company_id, 'route_name', r.name, 'school_name', sc.name,
             'bus_plate', b.plate_number, 'bus_label', b.label,
             'direction', t.direction, 'status', t.status, 'scheduled_at', t.scheduled_at,
             'start_opens_at', t.scheduled_at - interval '60 minutes',
             'started_at', t.started_at, 'ended_at', t.ended_at,
             'my_role', case when t.driver_user_id = v_uid then 'driver' else 'attendant' end,
             'has_attendant', t.attendant_user_id is not null and t.attendant_user_id is distinct from t.driver_user_id,
             'counts', (select jsonb_build_object(
                          'total', count(*),
                          'expected', count(*) filter (where x.status = 'expected'),
                          'boarded', count(*) filter (where x.status = 'boarded'),
                          'dropped', count(*) filter (where x.status = 'dropped'),
                          'no_show', count(*) filter (where x.status = 'no_show'),
                          'absent', count(*) filter (where x.status = 'absent'))
                          from public.trip_students x where x.trip_id = t.id))
             order by t.scheduled_at nulls last, (t.direction = 'to_home'), r.name)
      from public.trips t
      join public.routes r on r.id = t.route_id and r.company_id = t.company_id
      join public.schools sc on sc.id = r.school_id and sc.company_id = r.company_id
      left join public.buses b on b.id = t.bus_id and b.company_id = t.company_id
     where t.service_date = app.today_riyadh()
       and v_uid in (t.driver_user_id, t.attendant_user_id)
       and app.has_company_role(t.company_id, array['driver', 'attendant', 'owner', 'staff'])), '[]'::jsonb);
end;
$$;

-- Children on a trip in stop order, plus what the crew screens show (route, school, bus, company
-- phone for «اتصال بالشركة»). Way home only: the people a child may be handed to, and the
-- guardians' phones for «اتصال بولي الأمر». Never medical text (only has_medical_note).
create or replace function public.trip_roster(p_trip uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  t public.trips%rowtype;
begin
  select * into t from public.trips x where x.id = p_trip;
  if not found or not (app.is_trip_crew_today(t.id) or app.is_company_manager(t.company_id)) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return (
    select jsonb_build_object(
      'trip_id', t.id, 'direction', t.direction, 'status', t.status, 'service_date', t.service_date,
      'scheduled_at', t.scheduled_at, 'started_at', t.started_at, 'ended_at', t.ended_at,
      'route_name', r.name, 'bus_label', coalesce(b.label, b.plate_number), 'bus_plate', b.plate_number,
      'school', jsonb_build_object('id', sc.id, 'name', sc.name, 'lat', sc.lat, 'lng', sc.lng),
      'company_phone', c.phone,
      'my_role', case when t.driver_user_id = v_uid then 'driver'
                      when t.attendant_user_id = v_uid then 'attendant' else 'manager' end,
      'has_attendant', t.attendant_user_id is not null and t.attendant_user_id is distinct from t.driver_user_id,
      'students', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'student_id', s.id, 'full_name', s.full_name, 'grade', s.grade, 'board_code', s.board_code,
                 'stop_id', rs.id, 'stop_seq', rs.seq, 'stop_name', rs.name, 'stop_lat', rs.lat, 'stop_lng', rs.lng,
                 'status', x.status, 'boarded_at', x.boarded_at, 'dropped_at', x.dropped_at,
                 'handed_to_name', x.handed_to_name, 'handed_at', x.handed_at, 'resolution', x.resolution,
                 'has_medical_note', s.medical_notes_enc is not null,
                 'handover_problem', (select a.kind from public.alerts a
                                       where a.trip_id = t.id and a.kind in ('unknown_receiver', 'no_receiver')
                                         and a.resolved_at is null and a.data->>'student_id' = s.id::text
                                       order by a.created_at desc limit 1),
                 'receivers', case when t.direction = 'to_home' then coalesce((
                     select jsonb_agg(jsonb_build_object('id', ar.id, 'full_name', ar.full_name, 'relation', ar.relation)
                                      order by ar.created_at)
                       from public.authorized_receivers ar
                      where ar.student_id = s.id and ar.company_id = t.company_id and ar.is_active), '[]'::jsonb) end,
                 'guardians', case when t.direction = 'to_home' then coalesce((
                     select jsonb_agg(jsonb_build_object('id', g.id, 'full_name', g.full_name, 'relation', sg.relation,
                                                         'phone', g.phone)
                                      order by g.created_at)
                       from public.student_guardians sg
                       join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
                      where sg.student_id = s.id and sg.company_id = t.company_id), '[]'::jsonb) end)
                 order by rs.seq nulls last, s.full_name)
          from public.trip_students x
          join public.students s on s.id = x.student_id and s.company_id = x.company_id
          left join public.route_stops rs on rs.id = x.stop_id and rs.company_id = x.company_id
         where x.trip_id = t.id), '[]'::jsonb))
      from public.routes r
      join public.schools sc on sc.id = r.school_id and sc.company_id = r.company_id
      join public.companies c on c.id = t.company_id
      left join public.buses b on b.id = t.bus_id and b.company_id = t.company_id
     where r.id = t.route_id and r.company_id = t.company_id);
end;
$$;

-- --------------------------------------------------------------- my_children ---
-- Stage 2 body plus today[].resolution (F-3: where the company took a child it could not hand over).
create or replace function public.my_children()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_today date := app.today_riyadh();
begin
  return coalesce((
    select jsonb_agg(x.child order by x.full_name)
      from (
        select s.full_name, jsonb_build_object(
          'id', s.id,
          'full_name', s.full_name,
          'grade', s.grade,
          'status', s.status,
          'company_id', s.company_id,
          'company_name', c.name,
          'school_id', s.school_id,
          'school_name', sch.name,
          'home_stop_label', s.home_stop_label,
          'board_code', s.board_code,
          'relation', sg.relation,
          'has_medical_note', s.medical_notes_enc is not null,
          'medical_consent', exists (select 1 from public.consents mc where mc.student_id = s.id
                                       and mc.purpose = 'medical_note' and mc.withdrawn_at is null),
          'location_sharing', app.my_location_sharing(s.id),
          'assigned', exists (select 1 from public.route_students rs where rs.student_id = s.id and rs.company_id = s.company_id),
          'holiday_today', exists (select 1 from public.holidays hd where hd.company_id = s.company_id
                                     and v_today between hd.starts_on and hd.ends_on),
          'trackable', app.my_location_sharing(s.id) and exists (
                         select 1 from public.trip_students x join public.trips t on t.id = x.trip_id
                          where x.student_id = s.id and t.service_date = v_today
                            and t.status in ('in_progress', 'blocked') and x.status in ('expected', 'boarded')),
          'guardians', coalesce((
             select jsonb_agg(jsonb_build_object('id', g2.id, 'full_name', g2.full_name, 'relation', sg2.relation,
                                                 'is_me', g2.user_id = v_uid) order by g2.created_at)
               from public.student_guardians sg2
               join public.guardians g2 on g2.id = sg2.guardian_id and g2.company_id = sg2.company_id
              where sg2.student_id = s.id), '[]'::jsonb),
          'today', coalesce((
             select jsonb_agg(jsonb_build_object(
                      'trip_id', t.id, 'direction', t.direction, 'trip_status', t.status,
                      'scheduled_at', t.scheduled_at, 'started_at', t.started_at, 'ended_at', t.ended_at,
                      'bus_label', coalesce(b.label, b.plate_number),
                      'child_status', ts.status, 'status_at', ts.updated_at,
                      'boarded_at', ts.boarded_at, 'dropped_at', ts.dropped_at,
                      'handed_to_name', ts.handed_to_name, 'handed_to_relation', ts.handed_to_relation,
                      'handed_to_guardian', ts.handed_to_guardian_id is not null, 'handed_at', ts.handed_at,
                      'resolution', ts.resolution,
                      'near', exists (select 1 from public.notifications n where n.user_id = v_uid and n.trip_id = t.id
                                        and n.student_id = s.id and n.kind = 'near'),
                      'no_receiver', exists (select 1 from public.notifications n where n.user_id = v_uid and n.trip_id = t.id
                                               and n.student_id = s.id and n.kind = 'no_receiver'),
                      'absence_cutoff_passed', app.absence_cutoff_passed(s.id, v_today, t.direction))
                      order by (t.direction = 'to_home'))
               from public.trip_students ts
               join public.trips t on t.id = ts.trip_id and t.company_id = ts.company_id
               left join public.buses b on b.id = t.bus_id and b.company_id = t.company_id
              where ts.student_id = s.id and t.service_date = v_today), '[]'::jsonb),
          'receivers', coalesce((
             select jsonb_agg(jsonb_build_object('id', r.id, 'full_name', r.full_name, 'relation', r.relation, 'phone', r.phone)
                      order by r.created_at)
               from public.authorized_receivers r where r.student_id = s.id and r.is_active), '[]'::jsonb),
          'absences', coalesce((
             select jsonb_agg(jsonb_build_object('id', a.id, 'day', a.day, 'direction', a.direction,
                                                 'cancellable', not app.absence_cutoff_passed(s.id, a.day, a.direction))
                              order by a.day)
               from public.absences a where a.student_id = s.id and a.day >= v_today), '[]'::jsonb)
        ) as child
          from public.guardians g
          join public.student_guardians sg on sg.guardian_id = g.id and sg.company_id = g.company_id
          join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
          join public.companies c on c.id = s.company_id
          left join public.schools sch on sch.id = s.school_id and sch.company_id = s.company_id
         where g.user_id = v_uid and s.status <> 'inactive'
      ) x), '[]'::jsonb);
end;
$$;

-- ------------------------------------------------------------------- grants ---
revoke all on function app.notify_guardians(uuid, uuid, uuid, text, jsonb, timestamptz) from public, anon, authenticated;
revoke all on function public.end_trip(uuid, uuid, boolean), public.undo_trip_event(uuid, uuid),
  public.resolve_blocked_trip(uuid, uuid, text, text) from public, anon;
grant execute on function public.end_trip(uuid, uuid, boolean), public.undo_trip_event(uuid, uuid),
  public.resolve_blocked_trip(uuid, uuid, text, text) to authenticated;
