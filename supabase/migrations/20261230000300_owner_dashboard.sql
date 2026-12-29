-- 20261230 0300 stage 3b: company owner dashboard (docs/ux.md §9).
--
-- Who may do what (owner = صاحب الشركة, staff = موظف الشركة):
--   * owner + staff (app.is_company_manager): day-to-day work — students, schools, buses, routes,
--     stops, trips, calendar, announcements, invite codes, alerts (ack / close).
--   * owner only (app.is_company_owner): company settings, the crew list (invite / deactivate),
--     resolve_blocked_trip (stage 3a), the medical-access log and the change log reports.
--     Reading a medical note stays owner + crew of today's trip (public.student_medical, logged).
--   * every function answers 'not_found' for another company's ids (no oracle).
-- Security items closed here: F-6 (crew assigned must be an active member with that role in the
-- same company), F-7 (invite codes hashed with HMAC and a Vault key), F-8 (parents read only the
-- announcements and schools of their own children), F-10 (rate-limited medical views are logged).

-- ================================================================== schema ===
alter table public.companies
  add column near_alert_minutes     integer not null default 2  check (near_alert_minutes between 1 and 15),
  add column absence_cutoff_minutes integer not null default 30 check (absence_cutoff_minutes between 0 and 240);

alter table public.schools add column district text check (char_length(district) <= 60);

-- a trip the company called off (holiday added late, bus broken …); parents are told
alter table public.trips drop constraint trips_status_check;
alter table public.trips add constraint trips_status_check
  check (status in ('planned', 'in_progress', 'blocked', 'completed', 'canceled'));
alter table public.trips
  add column canceled_at     timestamptz,
  add column canceled_reason text check (char_length(canceled_reason) <= 120);

alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('near', 'boarded', 'dropped', 'not_boarded', 'no_receiver', 'resolved', 'trip_canceled',
                  'announcement', 'payment'));

-- announcements: whole company (both null), one school, or one route
alter table public.announcements
  add column school_id  uuid,
  add column recipients integer not null default 0,
  add constraint announcements_school_fk foreign key (company_id, school_id) references public.schools(company_id, id) on delete cascade,
  add constraint announcements_one_target check (num_nonnulls(route_id, school_id) <= 1);

-- Crew invited by phone before that phone ever signed in (R-53). The membership is created when
-- that phone signs in (trigger on auth.users), never by the person themself.
create table public.staff_invites (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies(id) on delete cascade,
  phone         text not null check (phone ~ '^\+9665[0-9]{8}$'),
  role          text not null check (role in ('staff', 'driver', 'attendant')),
  full_name     text not null check (char_length(full_name) between 2 and 80),
  created_by    uuid references auth.users(id) on delete set null,
  created_at    timestamptz not null default now(),
  accepted_at   timestamptz,
  accepted_user uuid references auth.users(id) on delete set null,
  revoked_at    timestamptz
);
create unique index staff_invites_open_uq on public.staff_invites(company_id, phone, role)
  where accepted_at is null and revoked_at is null;
create index staff_invites_phone_idx on public.staff_invites(phone) where accepted_at is null and revoked_at is null;
alter table public.staff_invites enable row level security;
create policy staff_invites_read on public.staff_invites for select to authenticated
  using (app.is_company_owner(company_id));

-- ================================================================= helpers ===
create or replace function app.require_manager(p_company uuid)
returns void
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_uid();
  if p_company is null or not app.is_company_manager(p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function app.require_owner(p_company uuid)
returns void
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_uid();
  if p_company is null or not app.is_company_owner(p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
end;
$$;

-- F-6: a user put on a route or trip must be an ACTIVE member of this company with that role.
create or replace function app.check_crew(p_company uuid, p_user uuid, p_role text)
returns void
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if p_user is not null and not exists (
       select 1 from public.memberships m
        where m.company_id = p_company and m.user_id = p_user and m.role = p_role and m.is_active) then
    raise exception 'invalid_crew' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function app.check_bus(p_company uuid, p_bus uuid)
returns void
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if p_bus is not null and not exists (
       select 1 from public.buses b where b.company_id = p_company and b.id = p_bus and b.is_active) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
end;
$$;

-- '…' -> uuid or null (never raises), for ids inside jsonb payloads
create or replace function app.try_uuid(p text)
returns uuid
language sql immutable
set search_path = ''
as $$
  select case when p ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p::uuid end
$$;

create or replace function app.try_coord(p text, p_max double precision)
returns double precision
language sql immutable
set search_path = ''
as $$
  select case when p ~ '^-?[0-9]{1,3}(\.[0-9]{1,10})?$' and abs(p::double precision) <= p_max then p::double precision end
$$;

create or replace function app.member_name(p_company uuid, p_user uuid)
returns text
language sql stable security definer
set search_path = ''
as $$
  select m.full_name from public.memberships m
   where m.company_id = p_company and m.user_id = p_user
   order by (m.role in ('driver', 'attendant')) desc, m.is_active desc limit 1
$$;

create or replace function app.member_phone(p_company uuid, p_user uuid)
returns text
language sql stable security definer
set search_path = ''
as $$
  select m.phone from public.memberships m
   where m.company_id = p_company and m.user_id = p_user and m.phone is not null
   order by m.is_active desc limit 1
$$;

create or replace function app.company_json(p_company uuid)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone, 'city', c.city,
                            'near_alert_minutes', c.near_alert_minutes,
                            'absence_cutoff_minutes', c.absence_cutoff_minutes)
    from public.companies c where c.id = p_company
$$;

-- ====================================================== F-7: HMAC invite codes ===
-- Key from Supabase Vault (secret 'invite_key', 32+ random bytes, created by the owner in the
-- dashboard: select vault.create_secret('<random>', 'invite_key');). Codes issued before this
-- migration stop working (none exist outside local demo data).
create or replace function app.invite_key()
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  k text;
begin
  select ds.decrypted_secret into k from vault.decrypted_secrets ds where ds.name = 'invite_key' limit 1;
  if k is null or pg_catalog.length(k) < 16 then
    raise exception 'invite_key_missing' using errcode = 'P0001';
  end if;
  return k;
end;
$$;

create or replace function app.hash_invite_code(p_code text)
returns text
language sql stable security definer
set search_path = ''
as $$
  select pg_catalog.encode(extensions.hmac(p_code, app.invite_key(), 'sha256'), 'hex')
$$;

-- ============================================ F-10: refused medical views logged ===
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
  v_limited boolean := false;
begin
  -- the counter is checked without aborting, so a refused attempt is still written to the log
  begin
    perform app.rate_limit('medical:' || v_uid, 60, interval '10 minutes');
  exception when sqlstate 'P0001' then
    v_limited := true;
  end;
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
  values (s.company_id, s.id, v_uid, v_role, v_trip, v_role is not null and not v_limited);

  if v_role is null then
    return jsonb_build_object('allowed', false);
  end if;
  if v_limited then
    return jsonb_build_object('allowed', false, 'error', 'rate_limited');
  end if;
  return jsonb_build_object('allowed', true, 'student_id', s.id,
                            'has_notes', s.medical_notes_enc is not null,
                            'notes', app.decrypt_medical(s.medical_notes_enc));
end;
$$;

-- ======================================================= F-8: parents' reads ===
create or replace function app.guardian_has_school(p_school uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.student_guardians sg
      join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
      join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
     where g.user_id = auth.uid() and s.school_id = p_school and s.status <> 'inactive')
$$;

create or replace function app.guardian_sees_announcement(p_company uuid, p_route uuid, p_school uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.student_guardians sg
      join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
      join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
     where g.user_id = auth.uid() and sg.company_id = p_company and s.status <> 'inactive'
       and (   (p_route is null and p_school is null)
            or (p_school is not null and s.school_id = p_school)
            or (p_route is not null and exists (select 1 from public.route_students rs
                                                 where rs.student_id = s.id and rs.route_id = p_route))))
$$;

drop policy announcements_read on public.announcements;
create policy announcements_read on public.announcements for select to authenticated
  using (app.is_company_member(company_id) or app.guardian_sees_announcement(company_id, route_id, school_id));

drop policy schools_read on public.schools;
create policy schools_read on public.schools for select to authenticated
  using (app.is_company_member(company_id) or app.guardian_has_school(id));

-- ================================================ settings-driven behaviour ===
-- Absence cutoff from the company setting (minutes before the scheduled trip).
create or replace function app.absence_cutoff_passed(p_student uuid, p_day date, p_direction text)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select p_day < app.today_riyadh() or exists (
    select 1 from public.trip_students x
      join public.trips t on t.id = x.trip_id and t.company_id = x.company_id
      join public.companies c on c.id = t.company_id
     where x.student_id = p_student and t.service_date = p_day
       and (p_direction = 'both' or t.direction = p_direction)
       and t.status <> 'canceled'
       and (t.status <> 'planned'
            or (t.scheduled_at is not null
                and pg_catalog.now() > t.scheduled_at - pg_catalog.make_interval(mins => c.absence_cutoff_minutes))))
$$;

-- "Bus is near": the stage-1 check uses 600 m. The company setting is in minutes; at about
-- 18 km/h in town with stops that is 300 m a minute, so 2 minutes (default) = the same 600 m.
create or replace function app.push_position_core(p_trip uuid, p_lat double precision, p_lng double precision,
                                                  p_speed_kmh real, p_heading real, p_accuracy_m real, p_recorded_at timestamptz)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_res jsonb;
  t public.trips%rowtype;
  v_radius double precision;
  v_more integer := 0;
  r record;
begin
  perform app.require_driver_if_attendant(p_trip);
  if p_recorded_at is not null and p_recorded_at <= pg_catalog.now() + interval '2 minutes' then
    p_recorded_at := least(p_recorded_at, pg_catalog.now());
  end if;
  v_res := app.push_position_inner(p_trip, p_lat, p_lng, p_speed_kmh, p_heading, p_accuracy_m, p_recorded_at);
  if coalesce((v_res->>'ok')::boolean, false) and v_res ? 'near_notified' then
    select * into t from public.trips x where x.id = p_trip;
    select c.near_alert_minutes * 300.0 into v_radius from public.companies c where c.id = t.company_id;
    if v_radius > 600 then
      for r in
        select x.student_id
          from public.trip_students x
          join public.route_stops rs on rs.id = x.stop_id and rs.company_id = x.company_id
         where x.trip_id = t.id
           and ((t.direction = 'to_school' and x.status = 'expected') or (t.direction = 'to_home' and x.status = 'boarded'))
           and app.distance_m(p_lat, p_lng, rs.lat, rs.lng) <= v_radius
      loop
        v_more := v_more + app.notify_guardians(t.company_id, r.student_id, t.id, 'near',
                                                jsonb_build_object('direction', t.direction));
      end loop;
      v_res := v_res || jsonb_build_object('near_notified', (v_res->>'near_notified')::integer + v_more);
    end if;
  end if;
  return v_res;
end;
$$;

-- A canceled trip cannot be started or recorded on.
create or replace function app.apply_trip_event(p_trip uuid, p_kind text, p_payload jsonb, p_client_event_id uuid, p_client_ts timestamptz)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  if p_kind in ('start', 'end') then
    perform app.require_driver_if_attendant(p_trip);
  end if;
  if exists (select 1 from public.trips t where t.id = p_trip and t.status = 'canceled') then
    if app.is_trip_crew_today(p_trip) then
      raise exception 'trip_canceled' using errcode = 'P0001';
    end if;
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return app.apply_trip_event_core(p_trip, p_kind, p_payload, p_client_event_id, p_client_ts);
end;
$$;

-- Crew screens: canceled trips are not listed.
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
       and t.status <> 'canceled'
       and v_uid in (t.driver_user_id, t.attendant_user_id)
       and app.has_company_role(t.company_id, array['driver', 'attendant', 'owner', 'staff'])), '[]'::jsonb);
end;
$$;

-- ========================================================= staff activation ===
-- When an invited phone signs in (Supabase creates/updates auth.users), its open invites become
-- active memberships. Nothing else gives a phone a staff role (R-53).
create or replace function app.activate_staff_invites()
returns trigger
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_phone text := app.normalize_sa_phone(new.phone);
begin
  if v_phone is null then
    return new;
  end if;
  insert into public.memberships(company_id, user_id, role, full_name, phone, is_active)
  select i.company_id, new.id, i.role, i.full_name, i.phone, true
    from public.staff_invites i
   where i.phone = v_phone and i.accepted_at is null and i.revoked_at is null
  on conflict (company_id, user_id, role) do update set is_active = true, full_name = excluded.full_name, phone = excluded.phone;
  insert into public.audit_log(company_id, actor_user_id, action, entity, entity_id, data)
  select i.company_id, new.id, 'staff.joined', 'staff_invite', i.id, jsonb_build_object('role', i.role)
    from public.staff_invites i
   where i.phone = v_phone and i.accepted_at is null and i.revoked_at is null;
  update public.staff_invites i set accepted_at = pg_catalog.now(), accepted_user = new.id
   where i.phone = v_phone and i.accepted_at is null and i.revoked_at is null;
  return new;
end;
$$;

create trigger activate_staff_invites after insert or update of phone on auth.users
  for each row execute function app.activate_staff_invites();

-- ============================================================ read: overview ===
create or replace function public.owner_overview(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_today date := app.today_riyadh();
  v_alerts jsonb;
  v_running jsonb;
  v_kpis jsonb;
begin
  perform app.require_manager(p_company);

  select coalesce(jsonb_agg(a.j order by a.created_at desc), '[]'::jsonb) into v_alerts
    from (
      select al.created_at, jsonb_build_object(
               'id', al.id, 'kind', al.kind, 'created_at', al.created_at, 'acknowledged_at', al.acknowledged_at,
               'trip_id', al.trip_id, 'direction', t.direction, 'trip_status', t.status,
               'route_name', r.name, 'bus_label', coalesce(b.label, b.plate_number),
               'driver_name', app.member_name(al.company_id, t.driver_user_id),
               'driver_phone', app.member_phone(al.company_id, t.driver_user_id),
               'note', al.data->>'note',
               'lat', coalesce(app.try_coord(al.data->>'lat', 90), bp.lat),
               'lng', coalesce(app.try_coord(al.data->>'lng', 180), bp.lng),
               'position_at', case when al.data ? 'lat' then al.created_at else bp.recorded_at end,
               -- children this alert is about, with their current state on the trip
               'students', coalesce((
                  select jsonb_agg(jsonb_build_object('student_id', s.id, 'full_name', s.full_name,
                                                      'status', x.status) order by s.full_name)
                    from public.students s
                    left join public.trip_students x on x.trip_id = al.trip_id and x.student_id = s.id
                   where s.company_id = al.company_id
                     and (s.id = app.try_uuid(al.data->>'student_id')
                          or s.id in (select app.try_uuid(e->>'student_id')
                                        from jsonb_array_elements(case when jsonb_typeof(al.data->'students') = 'array'
                                                                       then al.data->'students' else '[]'::jsonb end) e))),
                  '[]'::jsonb)) j
        from public.alerts al
        left join public.trips t on t.id = al.trip_id and t.company_id = al.company_id
        left join public.routes r on r.id = t.route_id and r.company_id = t.company_id
        left join public.buses b on b.id = t.bus_id and b.company_id = t.company_id
        left join public.bus_positions bp on bp.trip_id = t.id
       where al.company_id = p_company and al.resolved_at is null
       order by al.created_at desc
       limit 50) a;

  select coalesce(jsonb_agg(x.j order by x.started_at), '[]'::jsonb) into v_running
    from (
      select t.started_at, jsonb_build_object(
               'trip_id', t.id, 'direction', t.direction, 'status', t.status, 'started_at', t.started_at,
               'route_name', r.name, 'bus_label', coalesce(b.label, b.plate_number),
               'driver_name', app.member_name(t.company_id, t.driver_user_id),
               'driver_phone', app.member_phone(t.company_id, t.driver_user_id),
               'on_board', (select count(*) from public.trip_students y where y.trip_id = t.id and y.status = 'boarded'),
               'total', (select count(*) from public.trip_students y where y.trip_id = t.id and y.status <> 'absent'),
               'done', (select count(*) from public.trip_students y where y.trip_id = t.id
                         and (y.status in ('dropped', 'no_show') or (t.direction = 'to_school' and y.status = 'boarded'))),
               'stops_left', (select count(distinct y.stop_id) from public.trip_students y
                               where y.trip_id = t.id and y.stop_id is not null
                                 and ((t.direction = 'to_school' and y.status = 'expected')
                                      or (t.direction = 'to_home' and y.status = 'boarded')))
                             + case when t.direction = 'to_school'
                                     and exists (select 1 from public.trip_students y where y.trip_id = t.id and y.status = 'boarded')
                                    then 1 else 0 end,
               'last_position_at', bp.recorded_at) j
        from public.trips t
        join public.routes r on r.id = t.route_id and r.company_id = t.company_id
        left join public.buses b on b.id = t.bus_id and b.company_id = t.company_id
        left join public.bus_positions bp on bp.trip_id = t.id
       where t.company_id = p_company and t.service_date = v_today and t.status in ('in_progress', 'blocked')) x;

  select jsonb_build_object(
           'trips_today', (select count(*) from public.trips t where t.company_id = p_company and t.service_date = v_today
                            and t.status <> 'canceled'),
           'running', (select count(*) from public.trips t where t.company_id = p_company and t.service_date = v_today
                        and t.status in ('in_progress', 'blocked')),
           'on_board_now', (select count(*) from public.trip_students x join public.trips t on t.id = x.trip_id
                             where t.company_id = p_company and t.service_date = v_today
                               and t.status in ('in_progress', 'blocked') and x.status = 'boarded'),
           'absent_today', (select count(distinct a.student_id) from public.absences a
                             where a.company_id = p_company and a.day = v_today),
           'not_boarded', (select count(*) from public.trip_students x join public.trips t on t.id = x.trip_id
                            where t.company_id = p_company and t.service_date = v_today and x.status = 'no_show'))
    into v_kpis;

  return jsonb_build_object(
    'company', app.company_json(p_company),
    'my_role', case when app.is_company_owner(p_company) then 'owner' else 'staff' end,
    'alerts', v_alerts,
    'running', v_running,
    'kpis', v_kpis,
    'follow_up', jsonb_build_object(
      'pending_students', (select count(*) from public.students s where s.company_id = p_company and s.status = 'pending')));
end;
$$;

-- ============================================================ read: students ===
create or replace function public.owner_students(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_manager(p_company);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', s.id, 'full_name', s.full_name, 'grade', s.grade, 'status', s.status, 'board_code', s.board_code,
             'school_id', s.school_id, 'school_name', sc.name,
             'route_id', rs.route_id, 'route_name', r.name, 'stop_id', rs.stop_id, 'stop_name', st.name,
             'direction', rs.direction,
             'guardians', (select count(*) from public.student_guardians sg where sg.student_id = s.id),
             'open_invites', (select count(*) from public.student_invites i where i.student_id = s.id
                               and i.used_at is null and i.revoked_at is null and i.expires_at > pg_catalog.now()),
             'has_medical_note', s.medical_notes_enc is not null,
             'created_at', s.created_at)
             order by (s.status = 'inactive'), s.full_name)
      from public.students s
      left join public.schools sc on sc.id = s.school_id and sc.company_id = s.company_id
      left join lateral (select x.* from public.route_students x where x.student_id = s.id and x.company_id = s.company_id
                          order by x.created_at desc limit 1) rs on true
      left join public.routes r on r.id = rs.route_id and r.company_id = s.company_id
      left join public.route_stops st on st.id = rs.stop_id and st.company_id = s.company_id
     where s.company_id = p_company), '[]'::jsonb);
end;
$$;

create or replace function public.owner_student(p_student uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  s public.students%rowtype;
begin
  select * into s from public.students x where x.id = p_student;
  perform app.require_manager(s.company_id);
  return (
    select jsonb_build_object(
      'id', s.id, 'full_name', s.full_name, 'grade', s.grade, 'status', s.status, 'board_code', s.board_code,
      'home_stop_label', s.home_stop_label, 'school_id', s.school_id, 'school_name', sc.name,
      'company_name', c.name,
      'route_id', rs.route_id, 'route_name', r.name, 'stop_id', rs.stop_id, 'stop_name', st.name,
      'direction', coalesce(rs.direction, 'both'),
      'has_medical_note', s.medical_notes_enc is not null,
      'medical_consent', exists (select 1 from public.consents k where k.student_id = s.id
                                  and k.purpose = 'medical_note' and k.withdrawn_at is null),
      'guardians', coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'full_name', g.full_name,
                                                                 'phone', g.phone, 'relation', sg.relation)
                                              order by sg.created_at)
                               from public.student_guardians sg
                               join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
                              where sg.student_id = s.id), '[]'::jsonb),
      'receivers', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'full_name', a.full_name,
                                                                 'relation', a.relation, 'phone', a.phone)
                                              order by a.created_at)
                               from public.authorized_receivers a where a.student_id = s.id and a.is_active), '[]'::jsonb),
      'invites', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'phone', i.phone, 'expires_at', i.expires_at,
                                                               'created_at', i.created_at) order by i.created_at desc)
                             from public.student_invites i
                            where i.student_id = s.id and i.used_at is null and i.revoked_at is null
                              and i.expires_at > pg_catalog.now()), '[]'::jsonb))
      from public.companies c
      left join public.schools sc on sc.id = s.school_id and sc.company_id = s.company_id
      left join lateral (select x.* from public.route_students x where x.student_id = s.id and x.company_id = s.company_id
                          order by x.created_at desc limit 1) rs on true
      left join public.routes r on r.id = rs.route_id and r.company_id = s.company_id
      left join public.route_stops st on st.id = rs.stop_id and st.company_id = s.company_id
     where c.id = s.company_id);
end;
$$;

-- ============================================================ read: setup ===
-- Everything the manage tabs need in one call: schools, buses, routes with ordered stops and the
-- children at each stop, crew, open crew invites (owner only), holidays from 30 days ago.
create or replace function public.owner_setup(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_owner boolean;
begin
  perform app.require_manager(p_company);
  v_owner := app.is_company_owner(p_company);
  return jsonb_build_object(
    'company', app.company_json(p_company),
    'my_role', case when v_owner then 'owner' else 'staff' end,
    'schools', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', sc.id, 'name', sc.name, 'district', sc.district, 'address', sc.address, 'lat', sc.lat, 'lng', sc.lng,
               'students', (select count(*) from public.students s where s.school_id = sc.id and s.status <> 'inactive'),
               'routes', (select count(*) from public.routes r where r.school_id = sc.id))
               order by sc.name)
        from public.schools sc where sc.company_id = p_company), '[]'::jsonb),
    'buses', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', b.id, 'label', b.label, 'plate_number', b.plate_number, 'capacity', b.capacity, 'is_active', b.is_active,
               'routes', (select count(*) from public.routes r where r.bus_id = b.id and r.is_active))
               order by (not b.is_active), b.label nulls last, b.plate_number)
        from public.buses b where b.company_id = p_company), '[]'::jsonb),
    'routes', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', r.id, 'name', r.name, 'is_active', r.is_active,
               'school_id', r.school_id, 'school_name', sc.name,
               'bus_id', r.bus_id, 'bus_label', coalesce(b.label, b.plate_number),
               'default_driver_id', r.default_driver_id, 'driver_name', app.member_name(p_company, r.default_driver_id),
               'default_attendant_id', r.default_attendant_id,
               'attendant_name', app.member_name(p_company, r.default_attendant_id),
               'to_school_time', pg_catalog.to_char(r.to_school_time, 'HH24:MI'),
               'to_home_time', pg_catalog.to_char(r.to_home_time, 'HH24:MI'),
               'students', (select count(*) from public.route_students x join public.students s on s.id = x.student_id
                             where x.route_id = r.id and s.status = 'active'),
               'stops', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'id', st.id, 'seq', st.seq, 'name', st.name, 'lat', st.lat, 'lng', st.lng,
                          'students', coalesce((
                             select jsonb_agg(jsonb_build_object('id', s.id, 'full_name', s.full_name,
                                                                 'direction', x.direction) order by s.full_name)
                               from public.route_students x join public.students s on s.id = x.student_id
                              where x.stop_id = st.id and s.status <> 'inactive'), '[]'::jsonb))
                          order by st.seq)
                   from public.route_stops st where st.route_id = r.id), '[]'::jsonb))
               order by (not r.is_active), r.name)
        from public.routes r
        join public.schools sc on sc.id = r.school_id and sc.company_id = r.company_id
        left join public.buses b on b.id = r.bus_id and b.company_id = r.company_id
       where r.company_id = p_company), '[]'::jsonb),
    'staff', coalesce((
      select jsonb_agg(jsonb_build_object(
               'member_id', m.id, 'user_id', m.user_id, 'role', m.role, 'full_name', m.full_name,
               'phone', m.phone, 'is_active', m.is_active, 'is_me', m.user_id = auth.uid())
               order by (not m.is_active), array_position(array['owner', 'staff', 'driver', 'attendant'], m.role), m.full_name)
        from public.memberships m where m.company_id = p_company), '[]'::jsonb),
    'staff_invites', case when v_owner then coalesce((
      select jsonb_agg(jsonb_build_object('id', i.id, 'role', i.role, 'full_name', i.full_name, 'phone', i.phone,
                                          'created_at', i.created_at) order by i.created_at desc)
        from public.staff_invites i
       where i.company_id = p_company and i.accepted_at is null and i.revoked_at is null), '[]'::jsonb)
      else '[]'::jsonb end,
    'holidays', coalesce((
      select jsonb_agg(jsonb_build_object('id', h.id, 'starts_on', h.starts_on, 'ends_on', h.ends_on, 'title', h.title)
                       order by h.starts_on)
        from public.holidays h where h.company_id = p_company and h.ends_on >= app.today_riyadh() - 30), '[]'::jsonb));
end;
$$;

-- ============================================================ read: trips ===
create or replace function app.trip_row_json(t public.trips)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'trip_id', t.id, 'service_date', t.service_date, 'direction', t.direction, 'status', t.status,
    'scheduled_at', t.scheduled_at, 'started_at', t.started_at, 'ended_at', t.ended_at,
    'canceled_reason', t.canceled_reason,
    'route_id', t.route_id, 'route_name', r.name,
    'bus_id', t.bus_id, 'bus_label', coalesce(b.label, b.plate_number),
    'driver_user_id', t.driver_user_id, 'driver_name', app.member_name(t.company_id, t.driver_user_id),
    'attendant_user_id', t.attendant_user_id, 'attendant_name', app.member_name(t.company_id, t.attendant_user_id),
    'counts', (select jsonb_build_object(
                 'total', count(*),
                 'expected', count(*) filter (where x.status = 'expected'),
                 'boarded', count(*) filter (where x.status = 'boarded'),
                 'dropped', count(*) filter (where x.status = 'dropped'),
                 'no_show', count(*) filter (where x.status = 'no_show'),
                 'absent', count(*) filter (where x.status = 'absent'))
                 from public.trip_students x where x.trip_id = t.id))
    from public.routes r
    left join public.buses b on b.id = t.bus_id and b.company_id = t.company_id
   where r.id = t.route_id and r.company_id = t.company_id
$$;

create or replace function public.owner_trips(p_company uuid, p_from date default null, p_to date default null)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_from date := coalesce(p_from, app.today_riyadh());
  v_to date := coalesce(p_to, coalesce(p_from, app.today_riyadh()) + 7);
begin
  perform app.require_manager(p_company);
  if v_to < v_from or v_to - v_from > 31 then
    raise exception 'invalid_date' using errcode = 'P0001';
  end if;
  return coalesce((
    select jsonb_agg(app.trip_row_json(t)
                     order by t.service_date, t.scheduled_at nulls last, (t.direction = 'to_home'))
      from public.trips t
     where t.company_id = p_company and t.service_date between v_from and v_to), '[]'::jsonb);
end;
$$;

-- One trip, live: roster in stop order, last position, open alerts.
create or replace function public.owner_trip(p_trip uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  t public.trips%rowtype;
begin
  select * into t from public.trips x where x.id = p_trip;
  perform app.require_manager(t.company_id);
  return app.trip_row_json(t) || jsonb_build_object(
    'position', (select jsonb_build_object('lat', bp.lat, 'lng', bp.lng, 'recorded_at', bp.recorded_at)
                   from public.bus_positions bp where bp.trip_id = t.id),
    'students', coalesce((
      select jsonb_agg(jsonb_build_object(
               'student_id', s.id, 'full_name', s.full_name, 'stop_name', st.name, 'stop_seq', st.seq,
               'status', x.status, 'boarded_at', x.boarded_at, 'dropped_at', x.dropped_at,
               'handed_to_name', x.handed_to_name, 'handed_to_relation', x.handed_to_relation,
               'resolution', x.resolution)
               order by st.seq nulls last, s.full_name)
        from public.trip_students x
        join public.students s on s.id = x.student_id and s.company_id = x.company_id
        left join public.route_stops st on st.id = x.stop_id and st.company_id = x.company_id
       where x.trip_id = t.id), '[]'::jsonb),
    'alerts', coalesce((
      select jsonb_agg(jsonb_build_object('id', al.id, 'kind', al.kind, 'created_at', al.created_at) order by al.created_at desc)
        from public.alerts al where al.trip_id = t.id and al.resolved_at is null), '[]'::jsonb));
end;
$$;

create or replace function public.owner_announcements(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_manager(p_company);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', a.id, 'title', a.title, 'body', a.body, 'created_at', a.created_at, 'recipients', a.recipients,
             'audience', case when a.route_id is not null then 'route' when a.school_id is not null then 'school' else 'all' end,
             'target_id', coalesce(a.route_id, a.school_id),
             'target_name', coalesce(r.name, sc.name),
             'created_by_name', app.member_name(a.company_id, a.created_by))
             order by a.created_at desc)
      from public.announcements a
      left join public.routes r on r.id = a.route_id and r.company_id = a.company_id
      left join public.schools sc on sc.id = a.school_id and sc.company_id = a.company_id
     where a.company_id = p_company), '[]'::jsonb);
end;
$$;

-- ============================================================ read: reports ===
-- Rows for the reports tab and CSV export. p_kind:
--   attendance (per day) · on_time (per trip) · absences · handovers  — owner + staff
--   medical_log · audit                                               — owner only
create or replace function public.owner_report(p_company uuid, p_kind text, p_from date, p_to date)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_rows jsonb;
begin
  perform app.require_manager(p_company);
  if p_kind in ('medical_log', 'audit') and not app.is_company_owner(p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 92 then
    raise exception 'invalid_date' using errcode = 'P0001';
  end if;

  if p_kind = 'attendance' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'day', d.service_date, 'trips', d.trips, 'expected', d.expected, 'boarded', d.boarded,
             'no_show', d.no_show, 'absent', d.absent) order by d.service_date), '[]'::jsonb) into v_rows
      from (select t.service_date,
                   count(distinct t.id) trips,
                   count(x.id) filter (where x.status <> 'absent') expected,
                   count(x.id) filter (where x.status in ('boarded', 'dropped')) boarded,
                   count(x.id) filter (where x.status = 'no_show') no_show,
                   count(x.id) filter (where x.status = 'absent') absent
              from public.trips t
              left join public.trip_students x on x.trip_id = t.id
             where t.company_id = p_company and t.service_date between p_from and p_to and t.status <> 'canceled'
             group by t.service_date) d;

  elsif p_kind = 'on_time' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'day', t.service_date, 'route', r.name, 'direction', t.direction, 'status', t.status,
             'scheduled_at', t.scheduled_at, 'started_at', t.started_at, 'ended_at', t.ended_at,
             'late_minutes', case when t.started_at is not null and t.scheduled_at is not null
                                  then greatest(0, round(extract(epoch from t.started_at - t.scheduled_at) / 60)::integer) end)
             order by t.service_date, t.scheduled_at nulls last), '[]'::jsonb) into v_rows
      from public.trips t join public.routes r on r.id = t.route_id and r.company_id = t.company_id
     where t.company_id = p_company and t.service_date between p_from and p_to;

  elsif p_kind = 'absences' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'day', a.day, 'student', s.full_name, 'direction', a.direction, 'reason', a.reason,
             'reported_at', a.created_at) order by a.day, s.full_name), '[]'::jsonb) into v_rows
      from public.absences a join public.students s on s.id = a.student_id and s.company_id = a.company_id
     where a.company_id = p_company and a.day between p_from and p_to;

  elsif p_kind = 'handovers' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'day', t.service_date, 'student', s.full_name, 'route', r.name,
             'dropped_at', x.dropped_at, 'receiver', x.handed_to_name, 'relation', x.handed_to_relation,
             'method', case when x.drop_method = 'owner' then 'company'
                            when x.handed_to_guardian_id is not null then 'guardian'
                            when x.handed_to_receiver_id is not null then 'receiver' end,
             'resolution', x.resolution,
             'by', app.member_name(t.company_id, x.dropped_by))
             order by x.dropped_at), '[]'::jsonb) into v_rows
      from public.trip_students x
      join public.trips t on t.id = x.trip_id and t.company_id = x.company_id
      join public.routes r on r.id = t.route_id and r.company_id = t.company_id
      join public.students s on s.id = x.student_id and s.company_id = x.company_id
     where t.company_id = p_company and t.direction = 'to_home' and x.status = 'dropped'
       and t.service_date between p_from and p_to;

  elsif p_kind = 'medical_log' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'viewed_at', l.viewed_at, 'student', s.full_name,
             'viewer', coalesce(app.member_name(l.company_id, l.viewer_user_id), '—'),
             'role', l.viewer_role, 'allowed', l.allowed) order by l.viewed_at desc), '[]'::jsonb) into v_rows
      from public.medical_access_log l join public.students s on s.id = l.student_id and s.company_id = l.company_id
     where l.company_id = p_company
       and l.viewed_at >= (p_from::timestamp at time zone 'Asia/Riyadh')
       and l.viewed_at < ((p_to + 1)::timestamp at time zone 'Asia/Riyadh');

  elsif p_kind = 'audit' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'at', l.created_at, 'action', l.action, 'entity', l.entity,
             'actor', coalesce(app.member_name(l.company_id, l.actor_user_id), '—')) order by l.created_at desc), '[]'::jsonb)
      into v_rows
      from (select * from public.audit_log l
             where l.company_id = p_company
               and l.created_at >= (p_from::timestamp at time zone 'Asia/Riyadh')
               and l.created_at < ((p_to + 1)::timestamp at time zone 'Asia/Riyadh')
             order by l.created_at desc limit 2000) l;
  else
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  return jsonb_build_object('kind', p_kind, 'from', p_from, 'to', p_to, 'rows', v_rows);
end;
$$;

-- ================================================================= writes ===
create or replace function public.save_company_settings(p_company uuid, p_name text, p_phone text,
                                                        p_near_alert_minutes integer, p_absence_cutoff_minutes integer)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_name text := app.clean_text(p_name, 120);
  v_phone text := app.normalize_sa_phone(p_phone);
begin
  perform app.require_owner(p_company);
  if v_name is null or char_length(v_name) < 2
     or p_near_alert_minutes is null or p_near_alert_minutes not between 1 and 15
     or p_absence_cutoff_minutes is null or p_absence_cutoff_minutes not between 0 and 240 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if app.clean_text(p_phone, 30) is not null and v_phone is null then
    raise exception 'invalid_phone' using errcode = 'P0001';
  end if;
  update public.companies c
     set name = v_name, phone = v_phone, near_alert_minutes = p_near_alert_minutes,
         absence_cutoff_minutes = p_absence_cutoff_minutes
   where c.id = p_company;
  perform app.audit(p_company, 'company.settings', 'company', p_company);
  return app.company_json(p_company);
end;
$$;

-- ---------------------------------------------------------------- schools ---
create or replace function public.save_school(p_company uuid, p_school uuid, p_name text, p_district text,
                                              p_lat double precision default null, p_lng double precision default null)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_name text := app.clean_text(p_name, 120);
  v_id uuid;
begin
  perform app.require_manager(p_company);
  if v_name is null or char_length(v_name) < 2
     or (p_lat is null) <> (p_lng is null)
     or (p_lat is not null and (p_lat not between -90 and 90 or p_lng not between -180 and 180)) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_school is null then
    insert into public.schools(company_id, name, district, lat, lng)
    values (p_company, v_name, app.clean_text(p_district, 60), p_lat, p_lng) returning id into v_id;
  else
    update public.schools s set name = v_name, district = app.clean_text(p_district, 60), lat = p_lat, lng = p_lng
     where s.id = p_school and s.company_id = p_company returning id into v_id;
    if v_id is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  end if;
  perform app.audit(p_company, case when p_school is null then 'school.create' else 'school.update' end, 'school', v_id);
  return v_id;
end;
$$;

create or replace function public.delete_school(p_school uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  select s.company_id into v_company from public.schools s where s.id = p_school;
  perform app.require_manager(v_company);
  if exists (select 1 from public.students s where s.school_id = p_school)
     or exists (select 1 from public.routes r where r.school_id = p_school)
     or exists (select 1 from public.announcements a where a.school_id = p_school) then
    raise exception 'in_use' using errcode = 'P0001';
  end if;
  delete from public.schools s where s.id = p_school;
  perform app.audit(v_company, 'school.delete', 'school', p_school);
end;
$$;

-- ------------------------------------------------------------------ buses ---
create or replace function public.save_bus(p_company uuid, p_bus uuid, p_label text, p_plate text, p_capacity integer)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_plate text := app.clean_text(p_plate, 20);
  v_id uuid;
begin
  perform app.require_manager(p_company);
  if v_plate is null or char_length(v_plate) < 2 or (p_capacity is not null and p_capacity not between 1 and 100) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.buses b where b.company_id = p_company and b.plate_number = v_plate
               and b.id is distinct from p_bus) then
    raise exception 'plate_taken' using errcode = 'P0001';
  end if;
  if p_bus is null then
    insert into public.buses(company_id, label, plate_number, capacity)
    values (p_company, app.clean_text(p_label, 40), v_plate, p_capacity) returning id into v_id;
  else
    update public.buses b set label = app.clean_text(p_label, 40), plate_number = v_plate, capacity = p_capacity
     where b.id = p_bus and b.company_id = p_company returning id into v_id;
    if v_id is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  end if;
  perform app.audit(p_company, case when p_bus is null then 'bus.create' else 'bus.update' end, 'bus', v_id);
  return v_id;
end;
$$;

create or replace function public.set_bus_active(p_bus uuid, p_active boolean)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  select b.company_id into v_company from public.buses b where b.id = p_bus;
  perform app.require_manager(v_company);
  if p_active is null then raise exception 'invalid_input' using errcode = 'P0001'; end if;
  if not p_active and exists (select 1 from public.routes r where r.bus_id = p_bus and r.is_active) then
    raise exception 'in_use' using errcode = 'P0001';
  end if;
  update public.buses b set is_active = p_active where b.id = p_bus;
  perform app.audit(v_company, case when p_active then 'bus.activate' else 'bus.deactivate' end, 'bus', p_bus);
end;
$$;

-- ----------------------------------------------------------------- routes ---
create or replace function public.save_route(p_company uuid, p_route uuid, p_name text, p_school uuid, p_bus uuid,
                                             p_driver uuid, p_attendant uuid, p_to_school_time time, p_to_home_time time)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_name text := app.clean_text(p_name, 80);
  v_id uuid;
begin
  perform app.require_manager(p_company);
  if p_route is not null and not exists (select 1 from public.routes r where r.id = p_route and r.company_id = p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_name is null or char_length(v_name) < 2 or p_school is null
     or not exists (select 1 from public.schools s where s.id = p_school and s.company_id = p_company)
     or (p_driver is not null and p_driver = p_attendant) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  perform app.check_bus(p_company, p_bus);
  perform app.check_crew(p_company, p_driver, 'driver');        -- F-6
  perform app.check_crew(p_company, p_attendant, 'attendant');  -- F-6
  if p_route is null then
    insert into public.routes(company_id, name, school_id, bus_id, default_driver_id, default_attendant_id,
                              to_school_time, to_home_time)
    values (p_company, v_name, p_school, p_bus, p_driver, p_attendant, p_to_school_time, p_to_home_time)
    returning id into v_id;
  else
    update public.routes r
       set name = v_name, school_id = p_school, bus_id = p_bus, default_driver_id = p_driver,
           default_attendant_id = p_attendant, to_school_time = p_to_school_time, to_home_time = p_to_home_time
     where r.id = p_route and r.company_id = p_company returning id into v_id;
    if v_id is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  end if;
  perform app.audit(p_company, case when p_route is null then 'route.create' else 'route.update' end, 'route', v_id,
                    jsonb_strip_nulls(jsonb_build_object('driver', p_driver, 'attendant', p_attendant, 'bus', p_bus)));
  return v_id;
end;
$$;

create or replace function public.set_route_active(p_route uuid, p_active boolean)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  select r.company_id into v_company from public.routes r where r.id = p_route;
  perform app.require_manager(v_company);
  if p_active is null then raise exception 'invalid_input' using errcode = 'P0001'; end if;
  update public.routes r set is_active = p_active where r.id = p_route;
  perform app.audit(v_company, case when p_active then 'route.activate' else 'route.deactivate' end, 'route', p_route);
end;
$$;

-- Replaces the route's stops with the given ordered list: [{id?, name, lat?, lng?}, …].
-- Stops with an id are kept (renamed / moved / reordered); new ones are added; missing ones are
-- removed unless children are still assigned to them (in_use) or a running trip uses them.
create or replace function public.save_route_stops(p_route uuid, p_stops jsonb)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
  e jsonb;
  i integer := 0;
  v_id uuid;
  v_keep uuid[] := '{}';
  v_name text;
  v_lat double precision;
  v_lng double precision;
begin
  select r.company_id into v_company from public.routes r where r.id = p_route;
  perform app.require_manager(v_company);
  if p_stops is null or jsonb_typeof(p_stops) <> 'array' or jsonb_array_length(p_stops) > 60 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  update public.route_stops s set seq = s.seq + 100 where s.route_id = p_route;   -- free the 1..60 slots
  for e in select x from jsonb_array_elements(p_stops) x loop
    i := i + 1;
    v_name := app.clean_text(e->>'name', 80);
    v_lat := app.try_coord(e->>'lat', 90);
    v_lng := app.try_coord(e->>'lng', 180);
    if v_name is null or (v_lat is null) <> (v_lng is null)
       or (e->>'lat' is not null and v_lat is null) or (e->>'lng' is not null and v_lng is null) then
      raise exception 'invalid_input' using errcode = 'P0001';
    end if;
    v_id := null;
    if e->>'id' is not null then
      update public.route_stops s set seq = i, name = v_name, lat = v_lat, lng = v_lng
       where s.id = app.try_uuid(e->>'id') and s.route_id = p_route returning s.id into v_id;
      if v_id is null then raise exception 'invalid_input' using errcode = 'P0001'; end if;
    else
      insert into public.route_stops(company_id, route_id, seq, name, lat, lng)
      values (v_company, p_route, i, v_name, v_lat, v_lng) returning id into v_id;
    end if;
    if v_id = any (v_keep) then raise exception 'invalid_input' using errcode = 'P0001'; end if;
    v_keep := v_keep || v_id;
  end loop;

  if exists (select 1 from public.route_students x where x.route_id = p_route and x.stop_id <> all (v_keep))
     or exists (select 1 from public.trip_students x join public.trips t on t.id = x.trip_id
                 join public.route_stops s on s.id = x.stop_id
                where s.route_id = p_route and s.id <> all (v_keep) and t.status in ('in_progress', 'blocked')) then
    raise exception 'in_use' using errcode = 'P0001';
  end if;
  -- past and future trips keep the child, without the removed stop
  update public.trip_students x set stop_id = null
    from public.route_stops s
   where s.id = x.stop_id and s.route_id = p_route and s.id <> all (v_keep);
  delete from public.route_stops s where s.route_id = p_route and s.id <> all (v_keep);

  perform app.audit(v_company, 'route.stops', 'route', p_route, jsonb_build_object('stops', i));
  return coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'seq', s.seq, 'name', s.name, 'lat', s.lat, 'lng', s.lng)
                                    order by s.seq)
                     from public.route_stops s where s.route_id = p_route), '[]'::jsonb);
end;
$$;

-- --------------------------------------------------------------- students ---
create or replace function public.save_student(p_company uuid, p_student uuid, p_full_name text, p_grade text,
                                               p_school uuid, p_home_stop_label text default null)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_name text := app.clean_text(p_full_name, 80);
  v_id uuid;
begin
  perform app.require_manager(p_company);
  if p_student is not null and not exists (select 1 from public.students s where s.id = p_student and s.company_id = p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_name is null or char_length(v_name) < 2
     or (p_school is not null and not exists (select 1 from public.schools s where s.id = p_school and s.company_id = p_company)) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_student is null then
    insert into public.students(company_id, full_name, grade, school_id, home_stop_label, board_code, status, created_by)
    values (p_company, v_name, app.clean_text(p_grade, 30), p_school, app.clean_text(p_home_stop_label, 120),
            app.new_board_code(p_company), 'active', auth.uid())
    returning id into v_id;
  else
    update public.students s
       set full_name = v_name, grade = app.clean_text(p_grade, 30), school_id = p_school,
           home_stop_label = app.clean_text(p_home_stop_label, 120), updated_at = pg_catalog.now()
     where s.id = p_student and s.company_id = p_company returning id into v_id;
    if v_id is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  end if;
  perform app.audit(p_company, case when p_student is null then 'student.create' else 'student.update' end, 'student', v_id);
  return v_id;
end;
$$;

-- active <-> inactive (archive). Archiving takes the child off planned trips and closes invite codes.
create or replace function public.set_student_status(p_student uuid, p_status text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  select s.company_id into v_company from public.students s where s.id = p_student;
  perform app.require_manager(v_company);
  if p_status is null or p_status not in ('active', 'inactive') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  update public.students s set status = p_status, updated_at = pg_catalog.now() where s.id = p_student;
  if p_status = 'inactive' then
    delete from public.trip_students x using public.trips t
     where t.id = x.trip_id and x.student_id = p_student and t.status = 'planned'
       and t.service_date >= app.today_riyadh() and x.status in ('expected', 'absent');
    update public.student_invites i set revoked_at = pg_catalog.now()
     where i.student_id = p_student and i.used_at is null and i.revoked_at is null;
  end if;
  perform app.audit(v_company, case when p_status = 'inactive' then 'student.archive' else 'student.restore' end,
                    'student', p_student);
end;
$$;

-- Puts a child on a route at one stop (one route per child), or takes them off (p_route null).
-- Planned trips from today follow at once; running and past trips are not touched.
create or replace function public.assign_student(p_student uuid, p_route uuid, p_stop uuid, p_direction text default 'both')
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  s public.students%rowtype;
  v_dir text := coalesce(p_direction, 'both');
begin
  select * into s from public.students x where x.id = p_student;
  perform app.require_manager(s.company_id);
  if p_route is not null then
    if not exists (select 1 from public.routes r where r.id = p_route and r.company_id = s.company_id) then
      raise exception 'not_found' using errcode = 'P0001';
    end if;
    if v_dir not in ('both', 'to_school', 'to_home')
       or not exists (select 1 from public.route_stops st where st.id = p_stop and st.route_id = p_route) then
      raise exception 'invalid_input' using errcode = 'P0001';
    end if;
  end if;

  delete from public.route_students x where x.student_id = p_student and x.route_id is distinct from p_route;
  if p_route is not null then
    insert into public.route_students(company_id, route_id, student_id, stop_id, direction)
    values (s.company_id, p_route, p_student, p_stop, v_dir)
    on conflict (route_id, student_id) do update set stop_id = excluded.stop_id, direction = excluded.direction;
  end if;

  -- planned trips from today
  delete from public.trip_students x using public.trips t
   where t.id = x.trip_id and x.student_id = p_student and t.status = 'planned'
     and t.service_date >= app.today_riyadh() and x.status in ('expected', 'absent')
     and (p_route is null or t.route_id <> p_route or v_dir not in ('both', t.direction));
  if p_route is not null and s.status = 'active' then
    update public.trip_students x set stop_id = p_stop, updated_at = pg_catalog.now()
      from public.trips t
     where t.id = x.trip_id and x.student_id = p_student and t.route_id = p_route and t.status = 'planned'
       and t.service_date >= app.today_riyadh();
    insert into public.trip_students(company_id, trip_id, student_id, stop_id, status)
    select s.company_id, t.id, p_student, p_stop,
           case when exists (select 1 from public.absences a where a.student_id = p_student and a.day = t.service_date
                               and a.direction in ('both', t.direction)) then 'absent' else 'expected' end
      from public.trips t
     where t.route_id = p_route and t.company_id = s.company_id and t.status = 'planned'
       and t.service_date >= app.today_riyadh() and v_dir in ('both', t.direction)
    on conflict (trip_id, student_id) do nothing;
  end if;
  perform app.audit(s.company_id, 'student.assign', 'student', p_student,
                    jsonb_strip_nulls(jsonb_build_object('route', p_route, 'stop', p_stop, 'direction', v_dir)));
end;
$$;

-- ------------------------------------------------------------------- crew ---
create or replace function public.invite_staff(p_company uuid, p_phone text, p_role text, p_full_name text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_phone text := app.normalize_sa_phone(p_phone);
  v_name text := app.clean_text(p_full_name, 80);
  v_user uuid;
  v_id uuid;
begin
  perform app.require_owner(p_company);
  if p_role is null or p_role not in ('staff', 'driver', 'attendant') or v_name is null or char_length(v_name) < 2 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if v_phone is null then
    raise exception 'invalid_phone' using errcode = 'P0001';
  end if;
  perform app.rate_limit('invite_staff:' || v_uid, 50, interval '1 hour');

  select u.id into v_user from auth.users u where u.phone in (pg_catalog.substr(v_phone, 2), v_phone) limit 1;
  if v_user is not null then
    insert into public.memberships(company_id, user_id, role, full_name, phone, is_active)
    values (p_company, v_user, p_role, v_name, v_phone, true)
    on conflict (company_id, user_id, role) do update set is_active = true, full_name = excluded.full_name, phone = excluded.phone
    returning id into v_id;
    perform app.audit(p_company, 'staff.add', 'membership', v_id, jsonb_build_object('role', p_role));
    return jsonb_build_object('status', 'active', 'member_id', v_id);
  end if;

  update public.staff_invites i set revoked_at = pg_catalog.now()
   where i.company_id = p_company and i.phone = v_phone and i.role = p_role and i.accepted_at is null and i.revoked_at is null;
  insert into public.staff_invites(company_id, phone, role, full_name, created_by)
  values (p_company, v_phone, p_role, v_name, v_uid) returning id into v_id;
  perform app.audit(p_company, 'staff.invite', 'staff_invite', v_id, jsonb_build_object('role', p_role));
  return jsonb_build_object('status', 'pending', 'invite_id', v_id);
end;
$$;

create or replace function public.revoke_staff_invite(p_invite uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  select i.company_id into v_company from public.staff_invites i where i.id = p_invite;
  perform app.require_owner(v_company);
  update public.staff_invites i set revoked_at = coalesce(i.revoked_at, pg_catalog.now()) where i.id = p_invite;
  perform app.audit(v_company, 'staff.invite_revoke', 'staff_invite', p_invite);
end;
$$;

-- Deactivate / reactivate a crew or staff member. Not yourself, not an owner.
create or replace function public.set_member_active(p_member uuid, p_active boolean)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  m public.memberships%rowtype;
begin
  select * into m from public.memberships x where x.id = p_member;
  perform app.require_owner(m.company_id);
  if p_active is null or m.role = 'owner' or m.user_id = auth.uid() then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  update public.memberships x set is_active = p_active where x.id = p_member;
  perform app.audit(m.company_id, case when p_active then 'staff.activate' else 'staff.deactivate' end, 'membership',
                    p_member, jsonb_build_object('role', m.role));
end;
$$;

-- ------------------------------------------------------------------ trips ---
-- Bus / driver / attendant of one planned trip (today or later). F-6 on every user.
create or replace function public.assign_trip(p_trip uuid, p_bus uuid, p_driver uuid, p_attendant uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  t public.trips%rowtype;
begin
  select * into t from public.trips x where x.id = p_trip;
  perform app.require_manager(t.company_id);
  if t.status <> 'planned' or t.service_date < app.today_riyadh() then
    raise exception 'trip_not_planned' using errcode = 'P0001';
  end if;
  if p_driver is null or p_driver = p_attendant then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  perform app.check_bus(t.company_id, p_bus);
  perform app.check_crew(t.company_id, p_driver, 'driver');
  perform app.check_crew(t.company_id, p_attendant, 'attendant');
  update public.trips x set bus_id = p_bus, driver_user_id = p_driver, attendant_user_id = p_attendant where x.id = p_trip;
  perform app.audit(t.company_id, 'trip.assign', 'trip', p_trip,
                    jsonb_strip_nulls(jsonb_build_object('bus', p_bus, 'driver', p_driver, 'attendant', p_attendant)));
  select * into t from public.trips x where x.id = p_trip;
  return app.trip_row_json(t);
end;
$$;

create or replace function app.cancel_trip_core(t public.trips, p_reason text)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_reason text := app.clean_text(p_reason, 120);
  n integer := 0;
  r record;
begin
  update public.trips x set status = 'canceled', canceled_at = pg_catalog.now(), canceled_reason = v_reason where x.id = t.id;
  for r in select x.student_id from public.trip_students x where x.trip_id = t.id and x.status = 'expected' loop
    n := n + app.notify_guardians(t.company_id, r.student_id, t.id, 'trip_canceled',
                                  jsonb_strip_nulls(jsonb_build_object('direction', t.direction, 'day', t.service_date,
                                                                       'reason', v_reason)));
  end loop;
  perform app.audit(t.company_id, 'trip.cancel', 'trip', t.id, jsonb_build_object('notified', n));
  return n;
end;
$$;

-- Calls off a planned trip (today or later). Parents of the children expected on it are told.
create or replace function public.cancel_trip(p_trip uuid, p_reason text default null)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  t public.trips%rowtype;
  n integer;
begin
  select * into t from public.trips x where x.id = p_trip;
  perform app.require_manager(t.company_id);
  if t.status <> 'planned' or t.service_date < app.today_riyadh() then
    raise exception 'trip_not_planned' using errcode = 'P0001';
  end if;
  n := app.cancel_trip_core(t, p_reason);
  return jsonb_build_object('ok', true, 'status', 'canceled', 'notified', n);
end;
$$;

-- --------------------------------------------------------------- calendar ---
-- A day (or days) without trips. Planned trips already made for those days are called off.
create or replace function public.save_holiday(p_company uuid, p_holiday uuid, p_starts_on date, p_ends_on date, p_title text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_title text := app.clean_text(p_title, 80);
  v_id uuid;
  n integer := 0;
  t public.trips%rowtype;
begin
  perform app.require_manager(p_company);
  if v_title is null or p_starts_on is null or p_ends_on is null or p_ends_on < p_starts_on
     or p_ends_on - p_starts_on > 120 or p_ends_on < app.today_riyadh() then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_holiday is null then
    insert into public.holidays(company_id, starts_on, ends_on, title)
    values (p_company, p_starts_on, p_ends_on, v_title) returning id into v_id;
  else
    update public.holidays h set starts_on = p_starts_on, ends_on = p_ends_on, title = v_title
     where h.id = p_holiday and h.company_id = p_company returning id into v_id;
    if v_id is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  end if;
  for t in select * from public.trips x
            where x.company_id = p_company and x.status = 'planned'
              and x.service_date between greatest(p_starts_on, app.today_riyadh()) and p_ends_on loop
    perform app.cancel_trip_core(t, v_title);
    n := n + 1;
  end loop;
  perform app.audit(p_company, case when p_holiday is null then 'holiday.create' else 'holiday.update' end, 'holiday', v_id,
                    jsonb_build_object('canceled_trips', n));
  return jsonb_build_object('id', v_id, 'canceled_trips', n);
end;
$$;

create or replace function public.delete_holiday(p_holiday uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  select h.company_id into v_company from public.holidays h where h.id = p_holiday;
  perform app.require_manager(v_company);
  delete from public.holidays h where h.id = p_holiday;
  perform app.audit(v_company, 'holiday.delete', 'holiday', p_holiday);
end;
$$;

-- ---------------------------------------------------------- announcements ---
-- To every parent (p_audience 'all'), the parents of one school's or one route's children.
create or replace function public.post_announcement(p_company uuid, p_audience text, p_target uuid, p_body text,
                                                    p_title text default null)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_body text := app.clean_text(p_body, 1000);
  v_title text;
  v_route uuid;
  v_school uuid;
  v_id uuid;
  n integer;
begin
  perform app.require_manager(p_company);
  if v_body is null or p_audience is null or p_audience not in ('all', 'school', 'route')
     or (p_audience = 'all' and p_target is not null) or (p_audience <> 'all' and p_target is null) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_audience = 'route' then
    select r.id into v_route from public.routes r where r.id = p_target and r.company_id = p_company;
    if v_route is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  elsif p_audience = 'school' then
    select s.id into v_school from public.schools s where s.id = p_target and s.company_id = p_company;
    if v_school is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  end if;
  perform app.rate_limit('announce:' || p_company, 20, interval '1 hour');
  v_title := coalesce(app.clean_text(p_title, 80), pg_catalog.left(v_body, 60));

  insert into public.announcements(company_id, route_id, school_id, title, body, created_by)
  values (p_company, v_route, v_school, v_title, v_body, auth.uid()) returning id into v_id;

  insert into public.notifications(company_id, user_id, kind, data)
  select distinct p_company, g.user_id, 'announcement',
         jsonb_build_object('announcement_id', v_id, 'title', v_title, 'text', v_body)
    from public.student_guardians sg
    join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
    join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
   where sg.company_id = p_company and s.status = 'active'
     and (p_audience = 'all'
          or (v_school is not null and s.school_id = v_school)
          or (v_route is not null and exists (select 1 from public.route_students rs
                                               where rs.student_id = s.id and rs.route_id = v_route)));
  get diagnostics n = row_count;
  update public.announcements a set recipients = n where a.id = v_id;
  perform app.audit(p_company, 'announcement.send', 'announcement', v_id,
                    jsonb_build_object('audience', p_audience, 'recipients', n));
  return jsonb_build_object('id', v_id, 'recipients', n);
end;
$$;

-- ----------------------------------------------------------------- alerts ---
-- Closes an alert that has no automatic end (emergency, missed pickup, lost tracking).
-- Child-on-bus and handover alerts close only through the child's drop or resolve_blocked_trip.
create or replace function public.resolve_alert(p_alert uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  a public.alerts%rowtype;
begin
  select * into a from public.alerts x where x.id = p_alert;
  perform app.require_manager(a.company_id);
  if a.kind not in ('emergency', 'missed_pickup', 'tracking_lost') then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  update public.alerts x
     set resolved_at = coalesce(x.resolved_at, pg_catalog.now()),
         acknowledged_at = coalesce(x.acknowledged_at, pg_catalog.now()),
         acknowledged_by = coalesce(x.acknowledged_by, auth.uid())
   where x.id = p_alert;
  perform app.audit(a.company_id, 'alert.resolve', 'alert', p_alert, jsonb_build_object('kind', a.kind));
end;
$$;

-- ================================================================= grants ===
revoke all on table public.staff_invites from anon, authenticated;
grant select (id, company_id, phone, role, full_name, created_by, created_at, accepted_at, accepted_user, revoked_at)
  on public.staff_invites to authenticated;

revoke all on function
  app.require_manager(uuid), app.require_owner(uuid), app.check_crew(uuid, uuid, text), app.check_bus(uuid, uuid),
  app.try_uuid(text), app.try_coord(text, double precision), app.member_name(uuid, uuid), app.member_phone(uuid, uuid),
  app.company_json(uuid), app.invite_key(), app.hash_invite_code(text), app.activate_staff_invites(),
  app.trip_row_json(public.trips), app.cancel_trip_core(public.trips, text),
  app.absence_cutoff_passed(uuid, date, text),
  app.push_position_core(uuid, double precision, double precision, real, real, real, timestamptz),
  app.apply_trip_event(uuid, text, jsonb, uuid, timestamptz)
from public, anon, authenticated;

-- RLS policy helpers answer only about auth.uid()
revoke all on function app.guardian_has_school(uuid), app.guardian_sees_announcement(uuid, uuid, uuid)
  from public, anon;
grant execute on function app.guardian_has_school(uuid), app.guardian_sees_announcement(uuid, uuid, uuid)
  to authenticated;

revoke all on function
  public.student_medical(uuid), public.my_trips_today(),
  public.owner_overview(uuid), public.owner_students(uuid), public.owner_student(uuid), public.owner_setup(uuid),
  public.owner_trips(uuid, date, date), public.owner_trip(uuid), public.owner_announcements(uuid),
  public.owner_report(uuid, text, date, date),
  public.save_company_settings(uuid, text, text, integer, integer),
  public.save_school(uuid, uuid, text, text, double precision, double precision), public.delete_school(uuid),
  public.save_bus(uuid, uuid, text, text, integer), public.set_bus_active(uuid, boolean),
  public.save_route(uuid, uuid, text, uuid, uuid, uuid, uuid, time, time), public.set_route_active(uuid, boolean),
  public.save_route_stops(uuid, jsonb),
  public.save_student(uuid, uuid, text, text, uuid, text), public.set_student_status(uuid, text),
  public.assign_student(uuid, uuid, uuid, text),
  public.invite_staff(uuid, text, text, text), public.revoke_staff_invite(uuid), public.set_member_active(uuid, boolean),
  public.assign_trip(uuid, uuid, uuid, uuid), public.cancel_trip(uuid, text),
  public.save_holiday(uuid, uuid, date, date, text), public.delete_holiday(uuid),
  public.post_announcement(uuid, text, uuid, text, text), public.resolve_alert(uuid)
from public, anon;

grant execute on function
  public.student_medical(uuid), public.my_trips_today(),
  public.owner_overview(uuid), public.owner_students(uuid), public.owner_student(uuid), public.owner_setup(uuid),
  public.owner_trips(uuid, date, date), public.owner_trip(uuid), public.owner_announcements(uuid),
  public.owner_report(uuid, text, date, date),
  public.save_company_settings(uuid, text, text, integer, integer),
  public.save_school(uuid, uuid, text, text, double precision, double precision), public.delete_school(uuid),
  public.save_bus(uuid, uuid, text, text, integer), public.set_bus_active(uuid, boolean),
  public.save_route(uuid, uuid, text, uuid, uuid, uuid, uuid, time, time), public.set_route_active(uuid, boolean),
  public.save_route_stops(uuid, jsonb),
  public.save_student(uuid, uuid, text, text, uuid, text), public.set_student_status(uuid, text),
  public.assign_student(uuid, uuid, uuid, text),
  public.invite_staff(uuid, text, text, text), public.revoke_staff_invite(uuid), public.set_member_active(uuid, boolean),
  public.assign_trip(uuid, uuid, uuid, uuid), public.cancel_trip(uuid, text),
  public.save_holiday(uuid, uuid, date, date, text), public.delete_holiday(uuid),
  public.post_announcement(uuid, text, uuid, text, text), public.resolve_alert(uuid)
to authenticated;
