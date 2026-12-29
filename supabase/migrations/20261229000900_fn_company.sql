-- 0900 company (owner/staff) functions available in stage 1, plus maintenance jobs.
--
-- TODO (stage 3+, not implemented yet — the app must not show these features until they exist):
--   * company management RPCs: students (add/edit/deactivate), schools, buses, routes, route_stops,
--     route_students, holidays (CRUD)
--   * request_child / list_active_companies / approve or reject request (docs/ux.md §4.6)
--   * invite_staff / deactivate_member (R-53), change guardian phone / second guardian (R-54)
--   * post_announcement (+ 'announcement' notifications), send_message / mark_messages_read (R-57)
--   * fee invoices: create_fee_invoice (amount from server-side price), create_payment(invoice_id) and the
--     Tap edge functions (create charge, webhook with hashstring check + GET /v2/charges re-fetch) (R-70..R-77)
--   * platform owner RPCs: companies, plans, subscriptions, platform invoices
--   * push delivery of notifications/alerts (edge function on insert), 'tracking_lost' alert job
--   * data export / account deletion requests (P-05), retention jobs for messages/events (P-04)

-- Creates the day's trips for every active route of a company (both directions) and the
-- children expected on each. Skips holidays and, unless p_include_weekend, Friday/Saturday.
-- Internal: no caller check (used by the public wrapper below and by the local seed).
create or replace function app.generate_trips(p_company uuid, p_day date, p_include_weekend boolean default false)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  r record;
  v_dir text;
  v_trip uuid;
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
      insert into public.trips(company_id, route_id, bus_id, driver_user_id, attendant_user_id, service_date, direction)
      values (p_company, r.id, r.bus_id, r.default_driver_id, r.default_attendant_id, p_day, v_dir)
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

create or replace function public.create_day_trips(p_company uuid, p_day date default null)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_day date := coalesce(p_day, app.today_riyadh());
  v_n integer;
begin
  perform app.require_uid();
  if not app.is_company_manager(p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_day < app.today_riyadh() or v_day > app.today_riyadh() + 14 then
    raise exception 'invalid_date' using errcode = 'P0001';
  end if;
  v_n := app.generate_trips(p_company, v_day, true);
  perform app.audit(p_company, 'trips.generate', 'company', p_company, jsonb_build_object('day', v_day, 'created', v_n));
  return v_n;
end;
$$;

create or replace function public.approve_student(p_student uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  perform app.require_uid();
  select s.company_id into v_company from public.students s where s.id = p_student;
  if v_company is null or not app.is_company_manager(v_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  update public.students s set status = 'active', updated_at = pg_catalog.now()
   where s.id = p_student and s.status = 'pending';
  perform app.audit(v_company, 'student.approve', 'student', p_student);
end;
$$;

-- Invite code for one guardian phone (docs/ux.md §5). Returns the plain code ONCE; only its hash is kept.
-- Any earlier open code for the same child + phone is revoked.
create or replace function public.create_invite(p_student uuid, p_phone text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_company uuid;
  v_phone text := app.normalize_sa_phone(p_phone);
  v_code text;
  v_id uuid;
  v_expires timestamptz := pg_catalog.now() + interval '7 days';
  n integer := 0;
begin
  select s.company_id into v_company from public.students s where s.id = p_student and s.status <> 'inactive';
  if v_company is null or not app.is_company_manager(v_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_phone is null then
    raise exception 'invalid_phone' using errcode = 'P0001';
  end if;
  perform app.rate_limit('create_invite:' || v_uid, 100, interval '1 hour');

  update public.student_invites x set revoked_at = pg_catalog.now()
   where x.student_id = p_student and x.phone = v_phone and x.used_at is null and x.revoked_at is null;

  loop
    v_code := app.random_code(8, '0123456789');
    begin
      insert into public.student_invites(company_id, student_id, phone, code_hash, expires_at, created_by)
      values (v_company, p_student, v_phone, app.hash_invite_code(v_code), v_expires, v_uid)
      returning id into v_id;
      exit;
    exception when unique_violation then
      n := n + 1;
      if n > 20 then raise; end if;
    end;
  end loop;

  perform app.audit(v_company, 'invite.create', 'student', p_student, jsonb_build_object('invite_id', v_id));
  return jsonb_build_object('invite_id', v_id, 'code', v_code, 'expires_at', v_expires, 'phone', v_phone);
end;
$$;

create or replace function public.revoke_invite(p_invite uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  perform app.require_uid();
  select x.company_id into v_company from public.student_invites x where x.id = p_invite;
  if v_company is null or not app.is_company_manager(v_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  update public.student_invites x set revoked_at = coalesce(x.revoked_at, pg_catalog.now()) where x.id = p_invite;
  perform app.audit(v_company, 'invite.revoke', 'student_invite', p_invite);
end;
$$;

-- Company writes the medical note (the parent sends it by message). Needs the parent's
-- 'medical_note' consent. Empty text clears it. The note text is never audit-logged.
create or replace function public.set_student_medical_note(p_student uuid, p_notes text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
  v_notes text := app.clean_text(p_notes, 1000);
begin
  perform app.require_uid();
  select s.company_id into v_company from public.students s where s.id = p_student;
  if v_company is null or not app.is_company_manager(v_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_notes is not null and not exists (
       select 1 from public.consents c where c.student_id = p_student and c.purpose = 'medical_note' and c.withdrawn_at is null) then
    raise exception 'consent_required' using errcode = 'P0001';
  end if;
  update public.students s set medical_notes_enc = app.encrypt_medical(v_notes), updated_at = pg_catalog.now()
   where s.id = p_student;
  perform app.audit(v_company, case when v_notes is null then 'medical.clear' else 'medical.set' end, 'student', p_student);
end;
$$;

-- Owner/staff, or crew of the alert's trip today.
create or replace function public.ack_alert(p_alert uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  a public.alerts%rowtype;
begin
  perform app.require_uid();
  select * into a from public.alerts x where x.id = p_alert;
  if not found or not (app.is_company_manager(a.company_id)
                       or (a.trip_id is not null and app.is_trip_crew_today(a.trip_id))) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  update public.alerts x set acknowledged_at = coalesce(x.acknowledged_at, pg_catalog.now()),
                             acknowledged_by = coalesce(x.acknowledged_by, auth.uid())
   where x.id = p_alert;
  perform app.audit(a.company_id, 'alert.ack', 'alert', p_alert, jsonb_build_object('kind', a.kind));
end;
$$;

-- Marks the caller's own notifications as read (all when p_ids is null). Returns how many.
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
   where x.user_id = v_uid and x.read_at is null and (p_ids is null or x.id = any (p_ids));
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Retention (R-23 / P-04): drop position data 24 h after a trip ends. Schedule on Supabase with
-- pg_cron, e.g.  select cron.schedule('purge-positions', '17 * * * *', 'select app.purge_positions()');
create or replace function app.purge_positions(p_hours integer default 24)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  n integer;
begin
  delete from public.bus_positions bp
   using public.trips t
   where t.id = bp.trip_id
     and (   (t.status = 'completed' and t.ended_at < pg_catalog.now() - pg_catalog.make_interval(hours => p_hours))
          or t.service_date < app.today_riyadh() - 2);
  get diagnostics n = row_count;
  return n;
end;
$$;
