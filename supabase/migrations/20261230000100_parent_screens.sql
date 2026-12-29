-- 20261230 0100 stage 2 (parent screens) + lead decisions:
--   * trip schedule times (routes.*_time -> trips.scheduled_at) for "رحلة الذهاب الساعة ..." and absence cutoffs
--   * start/end trip and position pushes: DRIVER ONLY (attendant records board/drop/not-boarded)
--   * set_location_sharing (per child, per guardian), my_notifications, child_month_history
--   * my_children / track_child return what the parent home + tracking screens need
--   * absence cutoff (30 min before the scheduled trip, or once the trip started) enforced on the server
--   * receivers limit 8 (docs/ux.md §4.14)

-- ------------------------------------------------------------------ schedule ---
alter table public.routes add column to_school_time time, add column to_home_time time;
alter table public.trips  add column scheduled_at timestamptz;

create or replace function app.generate_trips(p_company uuid, p_day date, p_include_weekend boolean default false)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  r record;
  v_dir text;
  v_trip uuid;
  v_time time;
  v_count integer := 0;
begin
  if not p_include_weekend and extract(isodow from p_day) in (5, 6) then
    return 0;
  end if;
  if exists (select 1 from public.holidays h where h.company_id = p_company and p_day between h.starts_on and h.ends_on) then
    return 0;
  end if;

  for r in select * from public.routes x where x.company_id = p_company and x.is_active loop
    foreach v_dir in array array['to_school', 'to_home'] loop
      v_trip := null;
      v_time := case when v_dir = 'to_school' then r.to_school_time else r.to_home_time end;
      insert into public.trips(company_id, route_id, bus_id, driver_user_id, attendant_user_id, service_date, direction, scheduled_at)
      values (p_company, r.id, r.bus_id, r.default_driver_id, r.default_attendant_id, p_day, v_dir,
              case when v_time is not null then (p_day + v_time) at time zone 'Asia/Riyadh' end)
      on conflict (route_id, service_date, direction) do nothing
      returning id into v_trip;
      continue when v_trip is null;
      v_count := v_count + 1;

      insert into public.trip_students(company_id, trip_id, student_id, stop_id, status)
      select p_company, v_trip, rs.student_id, rs.stop_id,
             case when exists (select 1 from public.absences a
                                where a.student_id = rs.student_id and a.day = p_day
                                  and a.direction in ('both', v_dir)) then 'absent' else 'expected' end
        from public.route_students rs
        join public.students s on s.id = rs.student_id and s.company_id = rs.company_id
       where rs.route_id = r.id and rs.company_id = p_company
         and s.status = 'active'
         and rs.direction in ('both', v_dir);
    end loop;
  end loop;
  return v_count;
end;
$$;

-- -------------------------------------------------------------- driver only ---
-- Start and end of a trip, and GPS positions, come from the driver of the trip only.
-- (Rename-and-wrap keeps the stage-1 bodies untouched; callers resolve the name at run time.)
alter function app.apply_trip_event(uuid, text, jsonb, uuid, timestamptz) rename to apply_trip_event_core;
alter function app.push_position_core(uuid, double precision, double precision, real, real, real, timestamptz)
  rename to push_position_inner;

create or replace function app.require_driver_if_attendant(p_trip uuid)
returns void
language plpgsql stable security definer
set search_path = ''
as $$
begin
  -- the attendant of this trip gets a clear refusal; everyone else falls through to the
  -- core checks, which answer 'not_found' (no oracle)
  if exists (select 1 from public.trips t
              where t.id = p_trip and t.attendant_user_id = auth.uid()
                and t.driver_user_id is distinct from auth.uid()) then
    raise exception 'driver_only' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function app.apply_trip_event(p_trip uuid, p_kind text, p_payload jsonb, p_client_event_id uuid, p_client_ts timestamptz)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  if p_kind in ('start', 'end') then
    perform app.require_driver_if_attendant(p_trip);
  end if;
  return app.apply_trip_event_core(p_trip, p_kind, p_payload, p_client_event_id, p_client_ts);
end;
$$;

create or replace function app.push_position_core(p_trip uuid, p_lat double precision, p_lng double precision,
                                                  p_speed_kmh real, p_heading real, p_accuracy_m real, p_recorded_at timestamptz)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  perform app.require_driver_if_attendant(p_trip);
  return app.push_position_inner(p_trip, p_lat, p_lng, p_speed_kmh, p_heading, p_accuracy_m, p_recorded_at);
end;
$$;

-- ----------------------------------------------------------- absence cutoff ---
-- True when a parent can no longer report/cancel an absence for that day+direction:
-- the trip already started, or it is less than 30 minutes before its scheduled time.
create or replace function app.absence_cutoff_passed(p_student uuid, p_day date, p_direction text)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select p_day < app.today_riyadh() or exists (
    select 1 from public.trip_students x join public.trips t on t.id = x.trip_id and t.company_id = x.company_id
     where x.student_id = p_student and t.service_date = p_day
       and (p_direction = 'both' or t.direction = p_direction)
       and (t.status <> 'planned'
            or (t.scheduled_at is not null and pg_catalog.now() > t.scheduled_at - interval '30 minutes')))
$$;

create or replace function public.report_absence(p_student uuid, p_day date, p_direction text default 'both', p_reason text default null)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_company uuid := app.require_guardian_of(p_student);
  v_today date := app.today_riyadh();
  v_id uuid;
begin
  perform app.rate_limit('absence:' || v_uid, 30, interval '1 hour');
  if p_day is null or p_day < v_today or p_day > v_today + 60 then
    raise exception 'invalid_date' using errcode = 'P0001';
  end if;
  if coalesce(p_direction, '') not in ('both', 'to_school', 'to_home') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.absences a
              where a.student_id = p_student and a.day = p_day
                and (a.direction = 'both' or p_direction = 'both' or a.direction = p_direction)) then
    raise exception 'duplicate' using errcode = 'P0001';
  end if;
  if app.absence_cutoff_passed(p_student, p_day, p_direction) then
    raise exception 'cutoff_passed' using errcode = 'P0001';
  end if;

  insert into public.absences(company_id, student_id, day, direction, reason, reported_by)
  values (v_company, p_student, p_day, p_direction, app.clean_text(p_reason, 200), v_uid)
  returning id into v_id;

  update public.trip_students ts set status = 'absent', updated_at = pg_catalog.now()
    from public.trips t
   where t.id = ts.trip_id and ts.student_id = p_student and ts.status = 'expected'
     and t.service_date = p_day and t.status = 'planned'
     and (p_direction = 'both' or t.direction = p_direction);

  perform app.audit(v_company, 'absence.report', 'student', p_student, jsonb_build_object('day', p_day, 'direction', p_direction));
  return v_id;
end;
$$;

create or replace function public.cancel_absence(p_absence uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  a public.absences%rowtype;
  v_company uuid;
begin
  perform app.require_uid();
  select * into a from public.absences x where x.id = p_absence;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  v_company := app.require_guardian_of(a.student_id);
  if app.absence_cutoff_passed(a.student_id, a.day, a.direction) then
    raise exception 'cancel_too_late' using errcode = 'P0001';
  end if;
  delete from public.absences x where x.id = p_absence;
  update public.trip_students ts set status = 'expected', updated_at = pg_catalog.now()
    from public.trips t
   where t.id = ts.trip_id and ts.student_id = a.student_id and ts.status = 'absent'
     and t.service_date = a.day and t.status = 'planned'
     and (a.direction = 'both' or t.direction = a.direction);
  perform app.audit(v_company, 'absence.cancel', 'student', a.student_id, jsonb_build_object('day', a.day));
end;
$$;

-- ---------------------------------------------------------- receivers (max 8) ---
create or replace function public.add_authorized_receiver(p_student uuid, p_full_name text, p_relation text, p_phone text default null)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_company uuid := app.require_guardian_of(p_student);
  v_name text := app.clean_text(p_full_name, 80);
  v_relation text := app.clean_text(p_relation, 30);
  v_phone text;
  v_id uuid;
begin
  perform app.rate_limit('receiver:' || v_uid, 30, interval '1 hour');
  if v_name is null or pg_catalog.char_length(v_name) < 2 then
    raise exception 'invalid_name' using errcode = 'P0001';
  end if;
  if v_relation is null then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if app.clean_text(p_phone, 40) is not null then
    v_phone := app.normalize_sa_phone(p_phone);
    if v_phone is null then
      raise exception 'invalid_phone' using errcode = 'P0001';
    end if;
  end if;
  if (select count(*) from public.authorized_receivers r where r.student_id = p_student and r.is_active) >= 8 then
    raise exception 'limit_reached' using errcode = 'P0001';
  end if;
  insert into public.authorized_receivers(company_id, student_id, full_name, relation, phone, added_by)
  values (v_company, p_student, v_name, v_relation, v_phone, v_uid)
  returning id into v_id;
  perform app.audit(v_company, 'receiver.add', 'authorized_receiver', v_id, jsonb_build_object('student_id', p_student));
  return v_id;
end;
$$;

-- -------------------------------------------------------- location sharing ---
-- The caller's own consent for live bus location for one of their children.
create or replace function public.set_location_sharing(p_student uuid, p_enabled boolean)
returns boolean
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_company uuid := app.require_guardian_of(p_student);
  v_guardian uuid;
  v_version text;
begin
  select g.id into v_guardian from public.guardians g where g.company_id = v_company and g.user_id = v_uid;
  if coalesce(p_enabled, false) then
    select uc.policy_version into v_version from public.user_consents uc
     where uc.user_id = v_uid and uc.purpose = 'transport' and uc.withdrawn_at is null;
    insert into public.consents(company_id, student_id, guardian_id, purpose, policy_version)
    values (v_company, p_student, v_guardian, 'location_sharing', coalesce(v_version, 'v1'))
    on conflict (student_id, guardian_id, purpose) where withdrawn_at is null do nothing;
  else
    update public.consents c set withdrawn_at = pg_catalog.now()
     where c.student_id = p_student and c.guardian_id = v_guardian
       and c.purpose = 'location_sharing' and c.withdrawn_at is null;
  end if;
  perform app.audit(v_company, case when p_enabled then 'consent.location_grant' else 'consent.location_withdraw' end,
                    'student', p_student);
  return coalesce(p_enabled, false);
end;
$$;

create or replace function app.my_location_sharing(p_student uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from public.consents c
                   join public.guardians g on g.id = c.guardian_id and g.company_id = c.company_id
                  where c.student_id = p_student and g.user_id = auth.uid()
                    and c.purpose = 'location_sharing' and c.withdrawn_at is null)
$$;

-- --------------------------------------------------------------- my_children ---
-- Everything the parent home card, child details, absence, receivers and settings screens need.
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

-- --------------------------------------------------------------- track_child ---
-- Same rules as stage 1 (own child, running trip today, expected/on board, location consent).
-- Adds what the map + sheet show: bus name, this family's stop and the school (never other stops).
create or replace function public.track_child(p_student uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_company uuid := app.require_guardian_of(p_student);
  t public.trips%rowtype;
  ts public.trip_students%rowtype;
  p public.bus_positions%rowtype;
  v_stop public.route_stops%rowtype;
  v_school public.schools%rowtype;
  v_bus text;
  v_target_lat double precision;
  v_target_lng double precision;
  v_dist double precision;
  v_eta integer;
begin
  perform app.rate_limit('track:' || v_uid, 240, interval '10 minutes');
  if not app.my_location_sharing(p_student) then
    return jsonb_build_object('active', false);
  end if;

  select tr.* into t
    from public.trips tr
    join public.trip_students x on x.trip_id = tr.id and x.company_id = tr.company_id
   where x.student_id = p_student and tr.company_id = v_company
     and tr.service_date = app.today_riyadh()
     and tr.status in ('in_progress', 'blocked')
     and x.status in ('expected', 'boarded')
   order by tr.started_at desc nulls last
   limit 1;
  if not found then
    return jsonb_build_object('active', false);
  end if;

  select * into ts from public.trip_students x where x.trip_id = t.id and x.student_id = p_student;
  select * into p from public.bus_positions bp where bp.trip_id = t.id;
  select * into v_stop from public.route_stops rs where rs.id = ts.stop_id and rs.company_id = v_company;
  select sc.* into v_school from public.routes r join public.schools sc on sc.id = r.school_id
   where r.id = t.route_id and r.company_id = v_company;
  select coalesce(b.label, b.plate_number) into v_bus from public.buses b where b.id = t.bus_id and b.company_id = v_company;

  if t.direction = 'to_school' and ts.status = 'boarded' then
    v_target_lat := v_school.lat; v_target_lng := v_school.lng;
  else
    v_target_lat := v_stop.lat; v_target_lng := v_stop.lng;
  end if;

  if p.trip_id is not null then
    v_dist := app.distance_m(p.lat, p.lng, v_target_lat, v_target_lng);
    if v_dist is not null then
      v_eta := ceil((v_dist * 1.3) / (greatest(coalesce(p.speed_kmh, 0), 20) * 1000.0 / 60.0))::integer;
    end if;
  end if;

  return jsonb_build_object(
    'active', true,
    'trip_id', t.id,
    'direction', t.direction,
    'trip_status', t.status,
    'child_status', ts.status,
    'boarded_at', ts.boarded_at,
    'bus_label', v_bus,
    'near', exists (select 1 from public.notifications n where n.user_id = v_uid and n.trip_id = t.id
                      and n.student_id = p_student and n.kind = 'near'),
    'bus', case when p.trip_id is null then null else jsonb_build_object(
             'lat', p.lat, 'lng', p.lng, 'heading', p.heading, 'recorded_at', p.recorded_at,
             'stale', p.recorded_at < pg_catalog.now() - interval '2 minutes') end,
    'stop', case when v_stop.lat is null then null else jsonb_build_object('lat', v_stop.lat, 'lng', v_stop.lng) end,
    'school', case when v_school.lat is null then null else jsonb_build_object('lat', v_school.lat, 'lng', v_school.lng) end,
    'target', case when v_target_lat is null then null else jsonb_build_object(
             'kind', case when t.direction = 'to_school' and ts.status = 'boarded' then 'school' else 'stop' end,
             'lat', v_target_lat, 'lng', v_target_lng) end,
    'distance_m', case when v_dist is null then null else round(v_dist)::integer end,
    'eta_minutes', v_eta);
end;
$$;

-- -------------------------------------------------------- history by month ---
-- p_month: any day of the month. Only up to today, and at most ~13 months back.
create or replace function public.child_month_history(p_student uuid, p_month date)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_company uuid := app.require_guardian_of(p_student);
  v_from date := date_trunc('month', coalesce(p_month, app.today_riyadh()))::date;
  v_to date := least((date_trunc('month', coalesce(p_month, app.today_riyadh())) + interval '1 month - 1 day')::date,
                     app.today_riyadh());
begin
  if v_from < (date_trunc('month', app.today_riyadh()) - interval '13 months')::date then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'trip_id', t.id, 'service_date', t.service_date, 'direction', t.direction, 'trip_status', t.status,
             'scheduled_at', t.scheduled_at,
             'child_status', ts.status, 'boarded_at', ts.boarded_at, 'board_method', ts.board_method,
             'dropped_at', ts.dropped_at, 'handed_to_name', ts.handed_to_name,
             'handed_to_relation', ts.handed_to_relation, 'handed_to_guardian', ts.handed_to_guardian_id is not null,
             'handed_at', ts.handed_at, 'status_at', ts.updated_at)
             order by t.service_date desc, (t.direction = 'to_home'))
      from public.trip_students ts
      join public.trips t on t.id = ts.trip_id and t.company_id = ts.company_id
     where ts.student_id = p_student and ts.company_id = v_company
       and t.service_date between v_from and v_to), '[]'::jsonb);
end;
$$;

-- ---------------------------------------------------------- my_notifications ---
-- The caller's own notifications with the child's first name and company name for the text.
create or replace function public.my_notifications(p_limit integer default 50)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
begin
  return jsonb_build_object(
    'unread', (select count(*) from public.notifications n where n.user_id = v_uid and n.read_at is null),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', n.id, 'kind', n.kind, 'data', n.data, 'created_at', n.created_at, 'read_at', n.read_at,
               'student_id', n.student_id, 'student_name', s.full_name, 'trip_id', n.trip_id,
               'direction', t.direction, 'company_name', c.name)
               order by n.created_at desc)
        from (select * from public.notifications x where x.user_id = v_uid
               order by x.created_at desc limit least(greatest(coalesce(p_limit, 50), 1), 100)) n
        join public.companies c on c.id = n.company_id
        left join public.students s on s.id = n.student_id and s.company_id = n.company_id
        left join public.trips t on t.id = n.trip_id and t.company_id = n.company_id), '[]'::jsonb));
end;
$$;

-- ------------------------------------------------------------------- grants ---
revoke all on function app.require_driver_if_attendant(uuid), app.absence_cutoff_passed(uuid, date, text),
  app.my_location_sharing(uuid), app.apply_trip_event(uuid, text, jsonb, uuid, timestamptz),
  app.push_position_core(uuid, double precision, double precision, real, real, real, timestamptz)
  from public, anon, authenticated;
revoke all on function public.set_location_sharing(uuid, boolean), public.child_month_history(uuid, date),
  public.my_notifications(integer) from public, anon;
grant execute on function public.set_location_sharing(uuid, boolean), public.child_month_history(uuid, date),
  public.my_notifications(integer) to authenticated;
