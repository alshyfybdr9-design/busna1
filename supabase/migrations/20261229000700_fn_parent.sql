-- 0700 session + parent functions (SECURITY DEFINER, search_path = '').

create or replace function app.require_uid()
returns uuid
language plpgsql stable
set search_path = ''
as $$
declare
  u uuid := auth.uid();
begin
  if u is null then
    raise exception 'not_authenticated' using errcode = 'P0001';
  end if;
  return u;
end;
$$;

-- Raises 'not_found' unless the caller is a guardian of the child. Returns the child's company.
create or replace function app.require_guardian_of(p_student uuid)
returns uuid
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  perform app.require_uid();
  select s.company_id into v_company
    from public.students s
   where s.id = p_student and s.status <> 'inactive' and app.is_guardian_of(s.id);
  if v_company is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return v_company;
end;
$$;

-- --------------------------------------------------------------- my_session ---
-- Who am I and where should the app open. Used right after sign-in.
create or replace function public.my_session()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_phone text;
  v_members jsonb;
  v_guardian jsonb;
  v_admin boolean := app.is_platform_admin();
  v_home text;
  v_name text;
  v_policy text;
begin
  select u.phone into v_phone from auth.users u where u.id = v_uid;
  select p.full_name into v_name from public.profiles p where p.user_id = v_uid;
  select uc.policy_version into v_policy from public.user_consents uc
   where uc.user_id = v_uid and uc.purpose = 'transport' and uc.withdrawn_at is null;

  select coalesce(jsonb_agg(jsonb_build_object(
           'company_id', m.company_id, 'company_name', c.name, 'role', m.role, 'full_name', m.full_name)
           order by c.name, m.role), '[]'::jsonb)
    into v_members
    from public.memberships m join public.companies c on c.id = m.company_id
   where m.user_id = v_uid and m.is_active;

  select coalesce(jsonb_agg(jsonb_build_object(
           'company_id', g.company_id, 'company_name', c.name, 'guardian_id', g.id, 'full_name', g.full_name)
           order by c.name), '[]'::jsonb)
    into v_guardian
    from public.guardians g join public.companies c on c.id = g.company_id
   where g.user_id = v_uid;

  v_home := case
    when exists (select 1 from jsonb_array_elements(v_members) e where e->>'role' in ('owner', 'staff')) then 'company'
    when exists (select 1 from jsonb_array_elements(v_members) e where e->>'role' in ('driver', 'attendant')) then 'crew'
    when jsonb_array_length(v_guardian) > 0 then 'parent'
    when v_admin then 'platform'
    else 'onboarding' end;

  return jsonb_build_object(
    'user_id', v_uid,
    'phone', app.normalize_sa_phone(v_phone),
    'full_name', v_name,
    'policy_version', v_policy,
    'policy_accepted_at', (select uc.granted_at from public.user_consents uc
                            where uc.user_id = v_uid and uc.purpose = 'transport' and uc.withdrawn_at is null),
    'is_platform_admin', v_admin,
    'memberships', v_members,
    'guardian_of', v_guardian,
    'home', v_home,
    'today', app.today_riyadh());
end;
$$;

-- --------------------------------------------------------------- my_children ---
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
          'trackable', exists (select 1 from public.trip_students x join public.trips t on t.id = x.trip_id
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
                      'child_status', ts.status, 'boarded_at', ts.boarded_at, 'dropped_at', ts.dropped_at,
                      'handed_to_name', ts.handed_to_name, 'handed_to_relation', ts.handed_to_relation,
                      'handed_at', ts.handed_at)
                      order by (t.direction = 'to_home'))
               from public.trip_students ts join public.trips t on t.id = ts.trip_id
              where ts.student_id = s.id and t.service_date = v_today), '[]'::jsonb),
          'receivers', coalesce((
             select jsonb_agg(jsonb_build_object('id', r.id, 'full_name', r.full_name, 'relation', r.relation, 'phone', r.phone)
                      order by r.created_at)
               from public.authorized_receivers r where r.student_id = s.id and r.is_active), '[]'::jsonb),
          'absences', coalesce((
             select jsonb_agg(jsonb_build_object('id', a.id, 'day', a.day, 'direction', a.direction) order by a.day)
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

-- ------------------------------------------------------- first run (user level) ---
-- docs/ux.md §4.3: the parent's own name, asked once.
create or replace function public.set_my_profile(p_full_name text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_name text := app.clean_text(p_full_name, 60);
begin
  if v_name is null or pg_catalog.char_length(v_name) < 2 then
    raise exception 'invalid_name' using errcode = 'P0001';
  end if;
  insert into public.profiles(user_id, full_name) values (v_uid, v_name)
  on conflict (user_id) do update set full_name = excluded.full_name, updated_at = pg_catalog.now();
end;
$$;

-- docs/ux.md §4.4: privacy consent. 'transport' is required; accepting again with a new
-- policy version replaces the old acceptance (withdrawn_at set, new row).
create or replace function public.accept_policy(p_purposes text[], p_policy_version text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_version text := app.clean_text(p_policy_version, 20);
  v_purpose text;
begin
  if p_purposes is null or not ('transport' = any (p_purposes))
     or not (p_purposes <@ array['transport', 'location_sharing', 'notifications']) or v_version is null then
    raise exception 'consent_required' using errcode = 'P0001';
  end if;
  update public.user_consents c set withdrawn_at = pg_catalog.now()
   where c.user_id = v_uid and c.withdrawn_at is null
     and (c.policy_version <> v_version or not (c.purpose = any (p_purposes)));
  foreach v_purpose in array p_purposes loop
    insert into public.user_consents(user_id, purpose, policy_version)
    values (v_uid, v_purpose, v_version)
    on conflict (user_id, purpose) where withdrawn_at is null do nothing;
  end loop;
end;
$$;

-- ------------------------------------------------------------ invite codes ---
-- Every failure (wrong, used, expired, revoked, other phone) is the same {ok:false, error:'code_invalid'}:
-- no oracle. Failures RETURN instead of raising so the rate-limit hit is kept (an exception
-- would roll the counter back and make brute force free). 10 tries per user per hour.
create or replace function app.open_invite_for_caller(p_code text)
returns public.student_invites
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_code text := pg_catalog.regexp_replace(app.normalize_digits(coalesce(p_code, '')), '[^0-9]', '', 'g');
  v_phone text;
  i public.student_invites%rowtype;
begin
  perform app.rate_limit('invite:' || v_uid, 10, interval '1 hour');
  select app.normalize_sa_phone(u.phone) into v_phone from auth.users u where u.id = v_uid;
  if v_code !~ '^[0-9]{8}$' or v_phone is null then
    return null;
  end if;
  select * into i from public.student_invites x
   where x.code_hash = app.hash_invite_code(v_code)
     and x.used_at is null and x.revoked_at is null and x.expires_at > pg_catalog.now()
     and x.phone = v_phone
     and exists (select 1 from public.students s where s.id = x.student_id and s.status <> 'inactive');
  if not found then
    return null;
  end if;
  return i;
end;
$$;

-- Confirm screen: child's name, school and company for a valid code (nothing is linked yet).
create or replace function public.preview_invite(p_code text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  i public.student_invites%rowtype := app.open_invite_for_caller(p_code);
begin
  if i.id is null then
    return jsonb_build_object('ok', false, 'error', 'code_invalid');
  end if;
  return (select jsonb_build_object('ok', true, 'student_name', s.full_name, 'school_name', sc.name,
                                    'company_name', c.name, 'already_linked', app.is_guardian_of(s.id))
            from public.students s
            join public.companies c on c.id = s.company_id
            left join public.schools sc on sc.id = s.school_id and sc.company_id = s.company_id
           where s.id = i.student_id);
end;
$$;

-- Links the caller as a guardian of the invited child. Needs the first-run name and policy.
-- Returns {ok:true, student_id} or {ok:false, error: code_invalid | already_linked}.
create or replace function public.claim_invite(p_code text, p_relation text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  i public.student_invites%rowtype;
  v_guardian uuid;
  v_name text;
  c record;
begin
  if p_relation is null or p_relation not in ('father', 'mother', 'guardian', 'other') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  select p.full_name into v_name from public.profiles p where p.user_id = v_uid;
  if v_name is null then
    raise exception 'profile_required' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.user_consents uc where uc.user_id = v_uid and uc.purpose = 'transport' and uc.withdrawn_at is null) then
    raise exception 'consent_required' using errcode = 'P0001';
  end if;

  i := app.open_invite_for_caller(p_code);
  if i.id is null then
    return jsonb_build_object('ok', false, 'error', 'code_invalid');
  end if;
  if app.is_guardian_of(i.student_id) then
    return jsonb_build_object('ok', false, 'error', 'already_linked', 'student_id', i.student_id);
  end if;

  insert into public.guardians(company_id, user_id, full_name, phone)
  values (i.company_id, v_uid, v_name, i.phone)
  on conflict (company_id, user_id) do update set full_name = excluded.full_name
  returning id into v_guardian;

  insert into public.student_guardians(company_id, student_id, guardian_id, relation)
  values (i.company_id, i.student_id, v_guardian, p_relation);

  -- the parent's policy consent applies to this child (company-visible record)
  for c in select uc.purpose, uc.policy_version from public.user_consents uc
            where uc.user_id = v_uid and uc.withdrawn_at is null loop
    insert into public.consents(company_id, student_id, guardian_id, purpose, policy_version)
    values (i.company_id, i.student_id, v_guardian, c.purpose, c.policy_version)
    on conflict (student_id, guardian_id, purpose) where withdrawn_at is null do nothing;
  end loop;

  update public.student_invites x set used_at = pg_catalog.now(), used_by = v_uid where x.id = i.id;
  perform app.audit(i.company_id, 'guardian.link', 'student', i.student_id,
                    jsonb_build_object('guardian_id', v_guardian, 'invite_id', i.id));
  return jsonb_build_object('ok', true, 'student_id', i.student_id);
end;
$$;

-- --------------------------------------------------------- medical consent ---
-- Parent allows (or withdraws) a medical note for their child. The company writes the note
-- (public.set_student_medical_note). Withdrawing deletes the note. The parent never reads it.
create or replace function public.set_medical_consent(p_student uuid, p_granted boolean)
returns void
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
  if coalesce(p_granted, false) then
    select uc.policy_version into v_version from public.user_consents uc
     where uc.user_id = v_uid and uc.purpose = 'transport' and uc.withdrawn_at is null;
    insert into public.consents(company_id, student_id, guardian_id, purpose, policy_version)
    values (v_company, p_student, v_guardian, 'medical_note', coalesce(v_version, 'v1'))
    on conflict (student_id, guardian_id, purpose) where withdrawn_at is null do nothing;
    perform app.audit(v_company, 'consent.medical_grant', 'student', p_student);
  else
    update public.consents c set withdrawn_at = pg_catalog.now()
     where c.student_id = p_student and c.guardian_id = v_guardian and c.purpose = 'medical_note' and c.withdrawn_at is null;
    if not exists (select 1 from public.consents c
                    where c.student_id = p_student and c.purpose = 'medical_note' and c.withdrawn_at is null) then
      update public.students s set medical_notes_enc = null, updated_at = pg_catalog.now() where s.id = p_student;
    end if;
    perform app.audit(v_company, 'consent.medical_withdraw', 'student', p_student);
  end if;
end;
$$;

-- ------------------------------------------------------- authorized receivers ---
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
  if (select count(*) from public.authorized_receivers r where r.student_id = p_student and r.is_active) >= 10 then
    raise exception 'limit_reached' using errcode = 'P0001';
  end if;
  insert into public.authorized_receivers(company_id, student_id, full_name, relation, phone, added_by)
  values (v_company, p_student, v_name, v_relation, v_phone, v_uid)
  returning id into v_id;
  perform app.audit(v_company, 'receiver.add', 'authorized_receiver', v_id, jsonb_build_object('student_id', p_student));
  return v_id;
end;
$$;

create or replace function public.remove_authorized_receiver(p_receiver uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_student uuid;
  v_company uuid;
begin
  perform app.require_uid();
  select r.student_id into v_student from public.authorized_receivers r where r.id = p_receiver and r.is_active;
  if v_student is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  v_company := app.require_guardian_of(v_student);
  update public.authorized_receivers r set is_active = false, removed_at = pg_catalog.now() where r.id = p_receiver;
  perform app.audit(v_company, 'receiver.remove', 'authorized_receiver', p_receiver, jsonb_build_object('student_id', v_student));
end;
$$;

-- ------------------------------------------------------------------ absences ---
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

  insert into public.absences(company_id, student_id, day, direction, reason, reported_by)
  values (v_company, p_student, p_day, p_direction, app.clean_text(p_reason, 200), v_uid)
  on conflict (student_id, day, direction) do update set reason = excluded.reason, reported_by = excluded.reported_by
  returning id into v_id;

  -- already generated trips that have not picked the child up yet
  update public.trip_students ts set status = 'absent', updated_at = pg_catalog.now()
    from public.trips t
   where t.id = ts.trip_id and ts.student_id = p_student and ts.status = 'expected'
     and t.service_date = p_day and t.status in ('planned', 'in_progress')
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
  if a.day < app.today_riyadh() then
    raise exception 'invalid_date' using errcode = 'P0001';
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

-- ------------------------------------------------------------- child_history ---
create or replace function public.child_history(p_student uuid, p_days integer default 30)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_company uuid := app.require_guardian_of(p_student);
  v_days integer := least(greatest(coalesce(p_days, 30), 1), 120);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'trip_id', t.id, 'service_date', t.service_date, 'direction', t.direction,
             'child_status', ts.status, 'boarded_at', ts.boarded_at, 'board_method', ts.board_method,
             'dropped_at', ts.dropped_at, 'handed_to_name', ts.handed_to_name,
             'handed_to_relation', ts.handed_to_relation, 'handed_at', ts.handed_at)
             order by t.service_date desc, (t.direction = 'to_home') desc)
      from public.trip_students ts
      join public.trips t on t.id = ts.trip_id and t.company_id = ts.company_id
     where ts.student_id = p_student and ts.company_id = v_company
       and t.service_date > app.today_riyadh() - v_days
       and t.service_date <= app.today_riyadh()), '[]'::jsonb);
end;
$$;

-- --------------------------------------------------------------- track_child ---
-- Live bus position for ONE child: only the child's own guardian, only while that child's
-- trip is running today (Riyadh) and the child is expected or on board. Latest point only.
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
  v_target_lat double precision;
  v_target_lng double precision;
  v_dist double precision;
  v_eta integer;
begin
  perform app.rate_limit('track:' || v_uid, 240, interval '10 minutes');

  -- the caller's own location_sharing consent for this child must be active
  if not exists (select 1 from public.consents c
                   join public.guardians g on g.id = c.guardian_id and g.company_id = c.company_id
                  where c.student_id = p_student and g.user_id = v_uid
                    and c.purpose = 'location_sharing' and c.withdrawn_at is null) then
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

  if t.direction = 'to_school' and ts.status = 'boarded' then
    v_target_lat := v_school.lat; v_target_lng := v_school.lng;
  else
    v_target_lat := v_stop.lat; v_target_lng := v_stop.lng;
  end if;

  if p.trip_id is not null then
    v_dist := app.distance_m(p.lat, p.lng, v_target_lat, v_target_lng);
    if v_dist is not null then
      -- simple estimate: road factor 1.3, at least 20 km/h average in town
      v_eta := ceil((v_dist * 1.3) / (greatest(coalesce(p.speed_kmh, 0), 20) * 1000.0 / 60.0))::integer;
    end if;
  end if;

  return jsonb_build_object(
    'active', true,
    'trip_id', t.id,
    'direction', t.direction,
    'trip_status', t.status,
    'child_status', ts.status,
    'bus', case when p.trip_id is null then null else jsonb_build_object(
             'lat', p.lat, 'lng', p.lng, 'heading', p.heading, 'recorded_at', p.recorded_at,
             'stale', p.recorded_at < pg_catalog.now() - interval '2 minutes') end,
    'target', case when v_target_lat is null then null else jsonb_build_object(
             'kind', case when t.direction = 'to_school' and ts.status = 'boarded' then 'school' else 'stop' end,
             'lat', v_target_lat, 'lng', v_target_lng) end,
    'distance_m', case when v_dist is null then null else round(v_dist)::integer end,
    'eta_minutes', v_eta);
end;
$$;
