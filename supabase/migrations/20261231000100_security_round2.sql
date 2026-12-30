-- 20261231 0100 security round 2 (docs/security.md §7.2): N-1, N-2, N-4, N-5.
-- (N-3 is in web/js/crew.js.)
--
-- N-1  invite_staff never makes an existing account staff by itself and answers the same for every
--      phone ('pending'). The invited person sees the invite in the app and accepts or declines it
--      (my_staff_invites / accept_staff_invite / decline_staff_invite). Only that creates the membership.
-- N-2  Staff invites expire after 7 days. A phone that had NO account when it was invited is
--      activated automatically only after it is VERIFIED (auth.users.phone_confirmed_at set; Supabase
--      creates the auth.users row when an OTP is only requested) and only while the invite is fresh.
-- N-4  start/end keep the device time only when it is plausible (now-24h .. now+2min), else null.
-- N-5  resolve_blocked_trip works only on a blocked trip; "handed to a guardian at the office" names a
--      linked guardian or a listed receiver of that child (as at the bus door), not free text.

-- ============================================================ N-1 / N-2 ===
alter table public.staff_invites add column declined_at timestamptz;

-- an invite is valid for 7 days from when the owner made it
create or replace function app.staff_invite_expires(p_created timestamptz)
returns timestamptz
language sql immutable
set search_path = ''
as $$ select p_created + interval '7 days' $$;

create or replace function app.staff_invite_is_open(i public.staff_invites)
returns boolean
language sql stable
set search_path = ''
as $$
  select i.accepted_at is null and i.revoked_at is null and i.declined_at is null
     and app.staff_invite_expires(i.created_at) > pg_catalog.now()
$$;

drop trigger activate_staff_invites on auth.users;

-- A brand-new account (it did not exist when the owner invited the phone) joins as soon as its phone
-- is verified. Accounts that already existed must accept in the app (N-1).
create or replace function app.activate_staff_invites()
returns trigger
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_phone text := app.normalize_sa_phone(new.phone);
  r record;
begin
  if v_phone is null or new.phone_confirmed_at is null then
    return new;                                   -- OTP requested, not verified yet
  end if;
  if tg_op = 'UPDATE' and old.phone_confirmed_at is not null and old.phone is not distinct from new.phone then
    return new;                                   -- already verified before: nothing new
  end if;
  for r in
    select i.* from public.staff_invites i
     where i.phone = v_phone and app.staff_invite_is_open(i) and i.created_at <= new.created_at
     order by i.created_at
     for update
  loop
    insert into public.memberships(company_id, user_id, role, full_name, phone, is_active)
    values (r.company_id, new.id, r.role, r.full_name, r.phone, true)
    on conflict (company_id, user_id, role) do update
      set is_active = true, full_name = excluded.full_name, phone = excluded.phone;
    update public.staff_invites i set accepted_at = pg_catalog.now(), accepted_user = new.id where i.id = r.id;
    insert into public.audit_log(company_id, actor_user_id, action, entity, entity_id, data)
    values (r.company_id, new.id, 'staff.joined', 'staff_invite', r.id, jsonb_build_object('role', r.role, 'how', 'new_account'));
  end loop;
  return new;
end;
$$;

create trigger activate_staff_invites after insert or update of phone, phone_confirmed_at on auth.users
  for each row execute function app.activate_staff_invites();

-- Always a pending invite, whatever the phone (no account oracle, no membership without consent).
create or replace function public.invite_staff(p_company uuid, p_phone text, p_role text, p_full_name text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_phone text := app.normalize_sa_phone(p_phone);
  v_name text := app.clean_text(p_full_name, 80);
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

  -- a new invite replaces an earlier one for the same phone and role (open, expired or declined)
  update public.staff_invites i set revoked_at = pg_catalog.now()
   where i.company_id = p_company and i.phone = v_phone and i.role = p_role and i.accepted_at is null and i.revoked_at is null;
  insert into public.staff_invites(company_id, phone, role, full_name, created_by)
  values (p_company, v_phone, p_role, v_name, v_uid) returning id into v_id;
  perform app.audit(p_company, 'staff.invite', 'staff_invite', v_id, jsonb_build_object('role', p_role));
  return jsonb_build_object('status', 'pending', 'invite_id', v_id,
                            'expires_at', app.staff_invite_expires(pg_catalog.now()));
end;
$$;

-- The invited person's phone (from their verified session), E.164.
create or replace function app.my_phone()
returns text
language sql stable security definer
set search_path = ''
as $$ select app.normalize_sa_phone(u.phone) from auth.users u where u.id = auth.uid() $$;

-- Open invites for the signed-in phone: «شركة X تدعوك كسائق».
create or replace function public.my_staff_invites()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_phone text := app.my_phone();
begin
  if v_phone is null then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', i.id, 'company_id', i.company_id, 'company_name', c.name,
                                        'role', i.role, 'full_name', i.full_name,
                                        'expires_at', app.staff_invite_expires(i.created_at))
                     order by i.created_at)
      from public.staff_invites i join public.companies c on c.id = i.company_id
     where i.phone = v_phone and app.staff_invite_is_open(i) and c.status = 'active'
       and not exists (select 1 from public.memberships m
                        where m.company_id = i.company_id and m.user_id = v_uid and m.role = i.role and m.is_active)),
    '[]'::jsonb);
end;
$$;

create or replace function public.accept_staff_invite(p_invite uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_phone text := app.my_phone();
  i public.staff_invites%rowtype;
  v_id uuid;
begin
  select * into i from public.staff_invites x where x.id = p_invite for update;
  if not found or v_phone is null or i.phone <> v_phone or not app.staff_invite_is_open(i) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  insert into public.memberships(company_id, user_id, role, full_name, phone, is_active)
  values (i.company_id, v_uid, i.role, i.full_name, i.phone, true)
  on conflict (company_id, user_id, role) do update set is_active = true, full_name = excluded.full_name, phone = excluded.phone
  returning id into v_id;
  update public.staff_invites x set accepted_at = pg_catalog.now(), accepted_user = v_uid where x.id = i.id;
  perform app.audit(i.company_id, 'staff.joined', 'staff_invite', i.id, jsonb_build_object('role', i.role, 'how', 'accepted'));
  return jsonb_build_object('ok', true, 'company_id', i.company_id, 'role', i.role, 'member_id', v_id);
end;
$$;

create or replace function public.decline_staff_invite(p_invite uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_phone text := app.my_phone();
  i public.staff_invites%rowtype;
begin
  select * into i from public.staff_invites x where x.id = p_invite for update;
  if not found or v_phone is null or i.phone <> v_phone or not app.staff_invite_is_open(i) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  update public.staff_invites x set declined_at = pg_catalog.now() where x.id = i.id;
  perform app.audit(i.company_id, 'staff.declined', 'staff_invite', i.id, jsonb_build_object('role', i.role));
  return jsonb_build_object('ok', true);
end;
$$;

-- owner_setup: invites now carry their expiry and state (open / expired / declined)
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
                                          'created_at', i.created_at, 'expires_at', app.staff_invite_expires(i.created_at),
                                          'state', case when i.declined_at is not null then 'declined'
                                                        when app.staff_invite_expires(i.created_at) <= pg_catalog.now() then 'expired'
                                                        else 'open' end)
                       order by i.created_at desc)
        from public.staff_invites i
       where i.company_id = p_company and i.accepted_at is null and i.revoked_at is null
         and i.created_at > pg_catalog.now() - interval '30 days'), '[]'::jsonb)
      else '[]'::jsonb end,
    'holidays', coalesce((
      select jsonb_agg(jsonb_build_object('id', h.id, 'starts_on', h.starts_on, 'ends_on', h.ends_on, 'title', h.title)
                       order by h.starts_on)
        from public.holidays h where h.company_id = p_company and h.ends_on >= app.today_riyadh() - 30), '[]'::jsonb));
end;
$$;

-- ================================================================== N-4 ===
-- Device time for start/end is kept for the record only when plausible; the trip uses server time.
create or replace function app.apply_trip_event(p_trip uuid, p_kind text, p_payload jsonb, p_client_event_id uuid, p_client_ts timestamptz)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_ts timestamptz := p_client_ts;
begin
  if p_kind in ('start', 'end') then
    perform app.require_driver_if_attendant(p_trip);
    if v_ts > pg_catalog.now() + interval '2 minutes' or v_ts < pg_catalog.now() - interval '24 hours' then
      v_ts := null;
    end if;
  end if;
  if exists (select 1 from public.trips t where t.id = p_trip and t.status = 'canceled') then
    if app.is_trip_crew_today(p_trip) then
      raise exception 'trip_canceled' using errcode = 'P0001';
    end if;
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return app.apply_trip_event_core(p_trip, p_kind, p_payload, p_client_event_id, v_ts);
end;
$$;

-- ================================================================== N-5 ===
drop function public.resolve_blocked_trip(uuid, uuid, text, text);
-- F-3 + N-5. The company OWNER records where a child who could not be handed over ended up. Only for a
-- BLOCKED trip (the driver tried to end it with the child on board). Collected at the office = by a
-- linked guardian or a listed receiver of that child, picked from the list.
create or replace function public.resolve_blocked_trip(p_trip uuid, p_student uuid, p_resolution text, p_note text default null,
                                                       p_guardian uuid default null, p_receiver uuid default null)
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
  v_rec public.authorized_receivers%rowtype;
  v_guardian uuid;
  v_name text;
  v_relation text;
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
  -- N-5: who collected the child at the office must be a linked guardian or a listed receiver of
  -- THIS child (as at the bus door, R-31); the note is only an extra remark.
  if p_resolution = 'handed_to_guardian_at_office' and p_guardian is null and p_receiver is null then
    raise exception 'invalid_input' using errcode = 'P0001';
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
  -- N-5: only a trip the driver could not end (a child still on board) is resolved here
  if t.status <> 'blocked' then
    raise exception 'trip_not_blocked' using errcode = 'P0001';
  end if;
  if p_resolution = 'handed_to_guardian_at_office' then
    if p_receiver is not null then
      select * into v_rec from public.authorized_receivers ar
       where ar.id = p_receiver and ar.student_id = p_student and ar.company_id = t.company_id and ar.is_active;
      if not found then
        raise exception 'receiver_not_authorized' using errcode = 'P0001';
      end if;
      v_name := v_rec.full_name;
      v_relation := v_rec.relation;
    else
      select g.id, g.full_name, sg.relation into v_guardian, v_name, v_relation
        from public.student_guardians sg
        join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
       where sg.student_id = p_student and sg.company_id = t.company_id and g.id = p_guardian;
      if v_guardian is null then
        raise exception 'receiver_not_authorized' using errcode = 'P0001';
      end if;
    end if;
  end if;

  update public.trip_students x
     set status = 'dropped', dropped_at = v_now, dropped_by = v_uid, drop_method = 'owner',
         resolution = p_resolution, resolution_note = v_note, updated_at = v_now,
         handed_to_receiver_id = v_rec.id, handed_to_guardian_id = v_guardian,
         handed_to_name = v_name, handed_to_relation = v_relation,
         handed_at = case when v_name is not null then v_now end
   where x.id = ts.id;

  update public.alerts a set resolved_at = v_now
   where a.trip_id = t.id and a.resolved_at is null and a.kind in ('unknown_receiver', 'no_receiver')
     and a.data->>'student_id' = p_student::text;

  perform app.notify_guardians(t.company_id, p_student, t.id, 'resolved',
                               jsonb_strip_nulls(jsonb_build_object('direction', t.direction, 'at', v_now, 'resolution', p_resolution,
                                                     'receiver_name', v_name)));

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
          jsonb_strip_nulls(jsonb_build_object('resolution', p_resolution, 'note', v_note,
                                               'guardian_id', v_guardian, 'receiver_id', v_rec.id)), v_uid, v_result);
  perform app.audit(t.company_id, 'trip.resolve', 'trip', t.id,
                    jsonb_strip_nulls(jsonb_build_object('student_id', p_student, 'resolution', p_resolution,
                                                         'note', v_note, 'collected_by', v_name, 'trip_status', t.status)));
  return v_result;
end;
$$;

-- ================================================================ grants ===
revoke all on function app.staff_invite_expires(timestamptz), app.staff_invite_is_open(public.staff_invites),
  app.activate_staff_invites(), app.my_phone()
from public, anon, authenticated;

revoke all on function public.invite_staff(uuid, text, text, text), public.my_staff_invites(),
  public.accept_staff_invite(uuid), public.decline_staff_invite(uuid), public.owner_setup(uuid),
  public.resolve_blocked_trip(uuid, uuid, text, text, uuid, uuid)
from public, anon;
grant execute on function public.invite_staff(uuid, text, text, text), public.my_staff_invites(),
  public.accept_staff_invite(uuid), public.decline_staff_invite(uuid), public.owner_setup(uuid),
  public.resolve_blocked_trip(uuid, uuid, text, text, uuid, uuid)
to authenticated;
revoke all on function app.apply_trip_event(uuid, text, jsonb, uuid, timestamptz) from public, anon, authenticated;
grant select (declined_at) on public.staff_invites to authenticated;   -- RLS: owner of that company only
