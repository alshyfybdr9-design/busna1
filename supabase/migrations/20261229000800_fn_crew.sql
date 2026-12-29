-- 0800 crew (driver / attendant) functions, offline sync, positions, medical notes.
-- All trip actions go through app.apply_trip_event() so online calls and offline sync
-- run exactly the same checks and are logged the same way (append-only trip_events).

-- Locks and returns today's trip if the caller is its driver or attendant; else 'not_found'.
create or replace function app.crew_trip_for_update(p_trip uuid)
returns public.trips
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  t public.trips%rowtype;
begin
  select * into t from public.trips x where x.id = p_trip for update;
  if not found
     or (v_uid is distinct from t.driver_user_id and v_uid is distinct from t.attendant_user_id)
     or t.service_date <> app.today_riyadh()
     or not app.has_company_role(t.company_id, array['driver', 'attendant', 'owner', 'staff']) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return t;
end;
$$;

-- Finds the child's row on the trip by id or by 6-digit board code (any digit script).
create or replace function app.trip_student_for_update(t public.trips, p_payload jsonb, out ts_id uuid, out method text)
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_student uuid;
  v_code text := app.normalize_digits(app.clean_text(p_payload->>'code', 20));
begin
  if nullif(p_payload->>'student_id', '') is not null then
    v_student := (p_payload->>'student_id')::uuid;
    method := case when p_payload->>'method' = 'code' then 'code' else 'manual' end;
  elsif v_code is not null then
    select s.id into v_student from public.students s where s.company_id = t.company_id and s.board_code = v_code;
    method := 'code';
  else
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  select x.id into ts_id from public.trip_students x
   where x.trip_id = t.id and x.company_id = t.company_id and x.student_id = v_student
   for update;
  if ts_id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function app.apply_trip_event(p_trip uuid, p_kind text, p_payload jsonb, p_client_event_id uuid, p_client_ts timestamptz)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_now timestamptz := pg_catalog.now();
  v_at timestamptz;
  t public.trips%rowtype;
  ts public.trip_students%rowtype;
  v_ts_id uuid;
  v_method text;
  v_prev public.trip_events%rowtype;
  v_result jsonb;
  v_student uuid;
  v_rec public.authorized_receivers%rowtype;
  v_name text;
  v_handed timestamptz;
  v_guardian uuid;
  v_relation text;
  v_onboard jsonb;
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

  v_at := coalesce(p_client_ts, v_now);
  if v_at > v_now + interval '2 minutes' or v_at < v_now - interval '24 hours'
     or (p_kind <> 'start' and t.started_at is not null and v_at < t.started_at - interval '10 minutes') then
    raise exception 'invalid_time' using errcode = 'P0001';
  end if;

  case p_kind
  -- ------------------------------------------------------------------ start
  when 'start' then
    if t.status in ('in_progress', 'blocked') then
      v_result := jsonb_build_object('ok', true, 'already', true, 'status', t.status);
    elsif t.status = 'completed' then
      raise exception 'trip_completed' using errcode = 'P0001';
    else
      update public.trips x set status = 'in_progress', started_at = v_at where x.id = t.id;
      update public.trip_students x set status = 'absent', updated_at = v_now
        from public.absences a
       where x.trip_id = t.id and x.status = 'expected' and a.student_id = x.student_id
         and a.company_id = t.company_id and a.day = t.service_date and a.direction in ('both', t.direction);
      perform app.audit(t.company_id, 'trip.start', 'trip', t.id);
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
      update public.trip_students x
         set status = 'boarded', boarded_at = v_at, boarded_by = v_uid, board_method = v_method, updated_at = v_now
       where x.id = ts.id;
      perform app.notify_guardians(t.company_id, v_student, t.id, 'boarded',
                                   jsonb_build_object('direction', t.direction, 'at', v_at));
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
      update public.trip_students x
         set status = 'dropped', dropped_at = v_at, dropped_by = v_uid, drop_method = v_method,
             handed_to_receiver_id = v_rec.id, handed_to_guardian_id = v_guardian,
             handed_to_name = v_name, handed_to_relation = v_relation, handed_at = v_handed, updated_at = v_now
       where x.id = ts.id;
      perform app.notify_guardians(t.company_id, v_student, t.id, 'dropped',
                                   jsonb_strip_nulls(jsonb_build_object('direction', t.direction, 'at', v_at,
                                                      'receiver_name', v_name, 'receiver_relation', v_relation)));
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
      update public.trip_students x set status = 'no_show', updated_at = v_now where x.id = ts.id;
      perform app.notify_guardians(t.company_id, v_student, t.id, 'not_boarded',
                                   jsonb_build_object('direction', t.direction, 'at', v_at));
      if t.direction = 'to_home' then
        -- a child who did not get on the bus home is a safety concern for the company
        insert into public.alerts(company_id, trip_id, kind, data, raised_by)
        values (t.company_id, t.id, 'missed_pickup', jsonb_build_object('student_id', v_student), v_uid);
      end if;
      v_result := jsonb_build_object('ok', true, 'student_id', v_student, 'status', 'no_show');
    end if;

  -- ------------------------------------------------------- handover problem
  -- way home, at the stop: the person is not on the list, or nobody is there. The child stays
  -- on board (so the trip cannot end) and the company is alerted; for 'no_receiver' the
  -- guardians are told too.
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
  when 'end' then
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
      else
        for r in select x.id, x.student_id from public.trip_students x where x.trip_id = t.id and x.status = 'expected' loop
          update public.trip_students x set status = 'no_show', updated_at = v_now where x.id = r.id;
          perform app.notify_guardians(t.company_id, r.student_id, t.id, 'not_boarded',
                                       jsonb_build_object('direction', t.direction, 'at', v_at));
        end loop;
        update public.trips x set status = 'completed', ended_at = v_at, blocked_reason = null where x.id = t.id;
        update public.alerts a set resolved_at = v_now
         where a.trip_id = t.id and a.kind = 'child_left_onboard' and a.resolved_at is null;
        perform app.audit(t.company_id, 'trip.end', 'trip', t.id);
        v_result := jsonb_build_object('ok', true, 'status', 'completed');
      end if;
    end if;

  -- ------------------------------------------------------------ emergency
  when 'emergency' then
    insert into public.alerts(company_id, trip_id, kind, data, raised_by)
    values (t.company_id, t.id, 'emergency',
            jsonb_strip_nulls(jsonb_build_object(
              'note', app.clean_text(p_payload->>'note', 200),
              'lat', case when (p_payload->>'lat') ~ '^-?[0-9]+(\.[0-9]+)?$' then (p_payload->>'lat')::double precision end,
              'lng', case when (p_payload->>'lng') ~ '^-?[0-9]+(\.[0-9]+)?$' then (p_payload->>'lng')::double precision end)),
            v_uid);
    perform app.audit(t.company_id, 'trip.emergency', 'trip', t.id);
    v_result := jsonb_build_object('ok', true);

  else
    raise exception 'invalid_input' using errcode = 'P0001';
  end case;

  insert into public.trip_events(company_id, trip_id, client_event_id, kind, student_id, payload, client_ts, actor_user_id, result)
  values (t.company_id, t.id, p_client_event_id, p_kind, v_student, p_payload, p_client_ts, v_uid, v_result);

  return v_result;
end;
$$;

-- ------------------------------------------------------------ public wrappers ---
create or replace function public.start_trip(p_trip uuid, p_client_event_id uuid default null)
returns jsonb language sql volatile security definer set search_path = ''
as $$ select app.apply_trip_event(p_trip, 'start', '{}'::jsonb, p_client_event_id, null) $$;

-- Board by student id (manual) or by the child's 6-digit code.
create or replace function public.record_board(p_trip uuid, p_student uuid default null, p_code text default null,
                                               p_client_event_id uuid default null)
returns jsonb language sql volatile security definer set search_path = ''
as $$
  select app.apply_trip_event(p_trip, 'board',
           jsonb_strip_nulls(jsonb_build_object('student_id', p_student, 'code', p_code)), p_client_event_id, null)
$$;

-- to_school: drop at school. to_home: p_receiver_id (parent's list) OR p_guardian_id (linked guardian).
create or replace function public.record_drop(p_trip uuid, p_student uuid, p_receiver_id uuid default null,
                                              p_guardian_id uuid default null, p_client_event_id uuid default null)
returns jsonb language sql volatile security definer set search_path = ''
as $$
  select app.apply_trip_event(p_trip, 'drop',
           jsonb_strip_nulls(jsonb_build_object('student_id', p_student, 'receiver_id', p_receiver_id,
                                                'guardian_id', p_guardian_id)),
           p_client_event_id, null)
$$;

-- p_problem: 'unknown_receiver' | 'no_receiver'. The child stays on board.
create or replace function public.report_handover_problem(p_trip uuid, p_student uuid, p_problem text,
                                                          p_client_event_id uuid default null)
returns jsonb language sql volatile security definer set search_path = ''
as $$
  select app.apply_trip_event(p_trip, 'handover_problem',
           jsonb_build_object('student_id', p_student, 'problem', p_problem), p_client_event_id, null)
$$;

create or replace function public.mark_not_boarded(p_trip uuid, p_student uuid, p_client_event_id uuid default null)
returns jsonb language sql volatile security definer set search_path = ''
as $$ select app.apply_trip_event(p_trip, 'not_boarded', jsonb_build_object('student_id', p_student), p_client_event_id, null) $$;

-- Returns {ok:false, error:'child_onboard', students:[...]} and blocks the trip while a child is on board.
create or replace function public.end_trip(p_trip uuid, p_client_event_id uuid default null)
returns jsonb language sql volatile security definer set search_path = ''
as $$ select app.apply_trip_event(p_trip, 'end', '{}'::jsonb, p_client_event_id, null) $$;

create or replace function public.raise_emergency(p_trip uuid, p_note text default null, p_lat double precision default null,
                                                  p_lng double precision default null, p_client_event_id uuid default null)
returns jsonb language sql volatile security definer set search_path = ''
as $$
  select app.apply_trip_event(p_trip, 'emergency',
           jsonb_strip_nulls(jsonb_build_object('note', p_note, 'lat', p_lat, 'lng', p_lng)), p_client_event_id, null)
$$;

-- ------------------------------------------------------------------ positions ---
create or replace function app.push_position_core(p_trip uuid, p_lat double precision, p_lng double precision,
                                                  p_speed_kmh real, p_heading real, p_accuracy_m real, p_recorded_at timestamptz)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_now timestamptz := pg_catalog.now();
  v_at timestamptz := coalesce(p_recorded_at, pg_catalog.now());
  t public.trips%rowtype;
  old public.bus_positions%rowtype;
  v_trail jsonb;
  v_near integer := 0;
  r record;
begin
  select * into t from public.trips x where x.id = p_trip;
  if not found
     or (v_uid is distinct from t.driver_user_id and v_uid is distinct from t.attendant_user_id)
     or t.service_date <> app.today_riyadh()
     or not app.has_company_role(t.company_id, array['driver', 'attendant', 'owner', 'staff']) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if t.status not in ('in_progress', 'blocked') then
    raise exception 'trip_not_running' using errcode = 'P0001';
  end if;
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if v_at > v_now + interval '2 minutes' or v_at < v_now - interval '24 hours' then
    raise exception 'invalid_time' using errcode = 'P0001';
  end if;

  select * into old from public.bus_positions bp where bp.trip_id = t.id for update;
  if found then
    if old.updated_at > v_now - interval '2 seconds' then
      return jsonb_build_object('ok', true, 'throttled', true);
    end if;
    if old.recorded_at >= v_at then
      return jsonb_build_object('ok', true, 'stale', true);
    end if;
  end if;

  select coalesce(jsonb_agg(e order by i), '[]'::jsonb) into v_trail
    from jsonb_array_elements(
           jsonb_build_array(jsonb_build_object('lat', p_lat, 'lng', p_lng, 't', v_at))
           || coalesce(old.trail, '[]'::jsonb)) with ordinality as a(e, i)
   where i <= 20;

  insert into public.bus_positions(trip_id, company_id, lat, lng, speed_kmh, heading, accuracy_m, recorded_at, updated_at, trail)
  values (t.id, t.company_id, p_lat, p_lng,
          case when p_speed_kmh between 0 and 250 then p_speed_kmh end,
          case when p_heading >= 0 and p_heading < 360 then p_heading end,
          case when p_accuracy_m >= 0 then p_accuracy_m end,
          v_at, v_now, v_trail)
  on conflict (trip_id) do update
    set lat = excluded.lat, lng = excluded.lng, speed_kmh = excluded.speed_kmh, heading = excluded.heading,
        accuracy_m = excluded.accuracy_m, recorded_at = excluded.recorded_at, updated_at = excluded.updated_at,
        trail = excluded.trail;

  -- "bus is near": children waiting at a stop (to_school) or on board heading to their stop (to_home)
  for r in
    select x.student_id, rs.lat, rs.lng
      from public.trip_students x
      join public.route_stops rs on rs.id = x.stop_id and rs.company_id = x.company_id
     where x.trip_id = t.id
       and ((t.direction = 'to_school' and x.status = 'expected') or (t.direction = 'to_home' and x.status = 'boarded'))
       and app.distance_m(p_lat, p_lng, rs.lat, rs.lng) <= 600
  loop
    v_near := v_near + app.notify_guardians(t.company_id, r.student_id, t.id, 'near',
                                            jsonb_build_object('direction', t.direction));
  end loop;

  return jsonb_build_object('ok', true, 'near_notified', v_near);
end;
$$;

-- Crew of that trip only, only while it is running (in_progress, or blocked with a child still on board).
create or replace function public.push_position(p_trip uuid, p_lat double precision, p_lng double precision,
                                                p_speed_kmh real default null, p_heading real default null,
                                                p_accuracy_m real default null, p_recorded_at timestamptz default null)
returns jsonb language sql volatile security definer set search_path = ''
as $$ select app.push_position_core(p_trip, p_lat, p_lng, p_speed_kmh, p_heading, p_accuracy_m, p_recorded_at) $$;

-- -------------------------------------------------------------- offline sync ---
-- p_events: [{client_event_id, trip_id, kind, client_ts, payload}], max 200, applied in order.
-- kind: start | board | drop | not_boarded | handover_problem | end | emergency | position.
-- Each event is re-checked as if online; one bad event does not stop the others.
create or replace function public.sync_trip_events(p_events jsonb)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  e jsonb;
  v_res jsonb;
  v_out jsonb := '[]'::jsonb;
begin
  if p_events is null or jsonb_typeof(p_events) <> 'array' then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_events) > 200 then
    raise exception 'batch_too_large' using errcode = 'P0001';
  end if;
  perform app.rate_limit('sync:' || v_uid, 120, interval '10 minutes');

  for e in select x from jsonb_array_elements(p_events) x loop
    begin
      if e->>'kind' = 'position' then
        v_res := app.push_position_core((e->>'trip_id')::uuid,
                   (e->'payload'->>'lat')::double precision, (e->'payload'->>'lng')::double precision,
                   (e->'payload'->>'speed_kmh')::real, (e->'payload'->>'heading')::real,
                   (e->'payload'->>'accuracy_m')::real, (e->>'client_ts')::timestamptz);
      else
        if nullif(e->>'client_event_id', '') is null then
          raise exception 'invalid_input' using errcode = 'P0001';
        end if;
        v_res := app.apply_trip_event((e->>'trip_id')::uuid, e->>'kind', coalesce(e->'payload', '{}'::jsonb),
                                      (e->>'client_event_id')::uuid, (e->>'client_ts')::timestamptz);
      end if;
    exception when others then
      v_res := jsonb_build_object('ok', false, 'error',
                 case when sqlstate = 'P0001' then sqlerrm else 'invalid_input' end);
    end;
    v_out := v_out || jsonb_build_array(v_res || jsonb_build_object('client_event_id', e->>'client_event_id'));
  end loop;
  return v_out;
end;
$$;

-- ------------------------------------------------------------- crew: today ---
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
             'direction', t.direction, 'status', t.status, 'started_at', t.started_at, 'ended_at', t.ended_at,
             'my_role', case when t.driver_user_id = v_uid then 'driver' else 'attendant' end,
             'counts', (select jsonb_build_object(
                          'total', count(*),
                          'expected', count(*) filter (where x.status = 'expected'),
                          'boarded', count(*) filter (where x.status = 'boarded'),
                          'dropped', count(*) filter (where x.status = 'dropped'),
                          'no_show', count(*) filter (where x.status = 'no_show'),
                          'absent', count(*) filter (where x.status = 'absent'))
                          from public.trip_students x where x.trip_id = t.id))
             order by (t.direction = 'to_home'), r.name)
      from public.trips t
      join public.routes r on r.id = t.route_id and r.company_id = t.company_id
      join public.schools sc on sc.id = r.school_id and sc.company_id = r.company_id
      left join public.buses b on b.id = t.bus_id and b.company_id = t.company_id
     where t.service_date = app.today_riyadh()
       and v_uid in (t.driver_user_id, t.attendant_user_id)
       and app.has_company_role(t.company_id, array['driver', 'attendant', 'owner', 'staff'])), '[]'::jsonb);
end;
$$;

-- Children on a trip in stop order. Crew of today's trip or company owner/staff.
-- Never returns medical text (only has_medical_note) and never another child's home coordinates
-- beyond the stop the company assigned.
create or replace function public.trip_roster(p_trip uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  t public.trips%rowtype;
begin
  perform app.require_uid();
  select * into t from public.trips x where x.id = p_trip;
  if not found or not (app.is_trip_crew_today(t.id) or app.is_company_manager(t.company_id)) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return jsonb_build_object(
    'trip_id', t.id, 'direction', t.direction, 'status', t.status, 'service_date', t.service_date,
    'students', coalesce((
      select jsonb_agg(jsonb_build_object(
               'student_id', s.id, 'full_name', s.full_name, 'grade', s.grade,
               'stop_id', rs.id, 'stop_seq', rs.seq, 'stop_name', rs.name, 'stop_lat', rs.lat, 'stop_lng', rs.lng,
               'status', x.status, 'boarded_at', x.boarded_at, 'dropped_at', x.dropped_at,
               'handed_to_name', x.handed_to_name, 'handed_at', x.handed_at,
               'has_medical_note', s.medical_notes_enc is not null,
               'receivers', case when t.direction = 'to_home' then coalesce((
                   select jsonb_agg(jsonb_build_object('id', ar.id, 'full_name', ar.full_name, 'relation', ar.relation)
                                    order by ar.created_at)
                     from public.authorized_receivers ar
                    where ar.student_id = s.id and ar.company_id = t.company_id and ar.is_active), '[]'::jsonb) end,
               'guardians', case when t.direction = 'to_home' then coalesce((
                   select jsonb_agg(jsonb_build_object('id', g.id, 'full_name', g.full_name, 'relation', sg.relation)
                                    order by g.created_at)
                     from public.student_guardians sg
                     join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
                    where sg.student_id = s.id and sg.company_id = t.company_id), '[]'::jsonb) end)
               order by rs.seq nulls last, s.full_name)
        from public.trip_students x
        join public.students s on s.id = x.student_id and s.company_id = x.company_id
        left join public.route_stops rs on rs.id = x.stop_id and rs.company_id = x.company_id
       where x.trip_id = t.id), '[]'::jsonb));
end;
$$;

-- ------------------------------------------------------------- medical notes ---
-- Allowed: crew (driver/attendant) of a trip TODAY that includes the child, or the company owner.
-- Every attempt is logged (allowed or refused). Refusal and unknown id look the same.
create or replace function public.student_medical(p_student uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  s public.students%rowtype;
  v_role text;
  v_trip uuid;
begin
  perform app.rate_limit('medical:' || v_uid, 60, interval '10 minutes');
  select * into s from public.students x where x.id = p_student;
  if not found then
    return jsonb_build_object('allowed', false);
  end if;

  -- Brief rule 5: crew of the child's trip and the company OWNER only (not staff).
  if app.has_company_role(s.company_id, array['owner']) then
    v_role := 'owner';
  else
    select t.id, case when t.driver_user_id = v_uid then 'driver' else 'attendant' end
      into v_trip, v_role
      from public.trips t
      join public.trip_students x on x.trip_id = t.id and x.company_id = t.company_id
     where x.student_id = s.id and t.company_id = s.company_id
       and t.service_date = app.today_riyadh()
       and v_uid in (t.driver_user_id, t.attendant_user_id)
       and app.has_company_role(t.company_id, array['driver', 'attendant'])
     order by t.started_at desc nulls last
     limit 1;
  end if;

  insert into public.medical_access_log(company_id, student_id, viewer_user_id, viewer_role, trip_id, allowed)
  values (s.company_id, s.id, v_uid, v_role, v_trip, v_role is not null);

  if v_role is null then
    return jsonb_build_object('allowed', false);
  end if;
  return jsonb_build_object('allowed', true, 'student_id', s.id,
                            'has_notes', s.medical_notes_enc is not null,
                            'notes', app.decrypt_medical(s.medical_notes_enc));
end;
$$;
