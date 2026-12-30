-- Stage 7 (docs/ux.md §16): what the UX review found missing.
--   * crew correction after the 10-second undo (R-33): append-only, audited, with a reason; a wrong
--     «نزل» goes back to «في الباص» (and end_trip blocks again), a wrong «ركب» to «ما ركب»; parents told
--   * P-05: data export / account deletion requests (records the platform acts on; audited)
--   * platform support contact (app_settings) for owners' «تواصلوا مع باصنا»
--   * §4.6 parent «طلب إضافة طالب»: a PENDING student the company approves or rejects

alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('near', 'boarded', 'dropped', 'not_boarded', 'no_receiver', 'resolved', 'trip_canceled',
                  'announcement', 'payment', 'invoice_issued', 'payment_confirmed', 'payment_failed', 'message',
                  'owner_invited', 'corrected', 'child_added', 'request_rejected'));

alter table public.trip_events drop constraint trip_events_kind_check;
alter table public.trip_events add constraint trip_events_kind_check
  check (kind in ('start', 'board', 'drop', 'not_boarded', 'handover_problem', 'end', 'emergency', 'undo', 'resolve',
                  'correction'));

-- ============================================================ correction ===
-- p_to: 'boarded' (from dropped / no_show: the child IS on the bus) or 'not_boarded' (from boarded:
-- the child is NOT on the bus). p_reason: wrong_child | mistake | other. While the trip runs only.
-- Who: the trip's driver/attendant today, or the company owner (from the trip view).
create or replace function public.correct_trip_record(p_trip uuid, p_student uuid, p_to text, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_now timestamptz := pg_catalog.now();
  t public.trips%rowtype;
  ts public.trip_students%rowtype;
  v_prev jsonb;
  v_status text;
  v_result jsonb;
begin
  select * into t from public.trips x where x.id = p_trip for update;
  if not found
     or not (app.is_company_owner(t.company_id)
             or (t.service_date = app.today_riyadh()
                 and v_uid in (t.driver_user_id, t.attendant_user_id)
                 and app.has_company_role(t.company_id, array['driver', 'attendant']))) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  select * into ts from public.trip_students x
   where x.trip_id = t.id and x.company_id = t.company_id and x.student_id = p_student
   for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if coalesce(p_to, '') not in ('boarded', 'not_boarded') or coalesce(p_reason, '') not in ('wrong_child', 'mistake', 'other') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if t.status not in ('in_progress', 'blocked') then
    raise exception 'trip_not_running' using errcode = 'P0001';
  end if;
  perform app.rate_limit('correct:' || v_uid, 30, interval '10 minutes');
  if (p_to = 'boarded' and ts.status not in ('dropped', 'no_show'))
     or (p_to = 'not_boarded' and ts.status <> 'boarded') then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;

  v_prev := jsonb_build_object('status', ts.status, 'boarded_at', ts.boarded_at, 'boarded_by', ts.boarded_by,
    'board_method', ts.board_method, 'dropped_at', ts.dropped_at, 'dropped_by', ts.dropped_by, 'drop_method', ts.drop_method,
    'handed_to_guardian_id', ts.handed_to_guardian_id, 'handed_to_receiver_id', ts.handed_to_receiver_id,
    'handed_to_name', ts.handed_to_name, 'handed_to_relation', ts.handed_to_relation, 'handed_at', ts.handed_at);
  if p_to = 'boarded' then
    v_status := 'boarded';
    update public.trip_students x
       set status = 'boarded',
           boarded_at = coalesce(x.boarded_at, v_now), boarded_by = coalesce(x.boarded_by, v_uid),
           board_method = coalesce(x.board_method, 'manual'),
           dropped_at = null, dropped_by = null, drop_method = null,
           handed_to_guardian_id = null, handed_to_receiver_id = null, handed_to_name = null, handed_to_relation = null,
           handed_at = null, updated_at = v_now
     where x.id = ts.id;
  else
    v_status := 'no_show';
    update public.trip_students x
       set status = 'no_show', boarded_at = null, boarded_by = null, board_method = null, updated_at = v_now
     where x.id = ts.id;
  end if;
  -- a held (undo window) notification of the wrong record must not go out any more
  delete from public.notifications n
   where n.trip_id = t.id and n.student_id = p_student and n.deliver_after > v_now
     and n.kind in ('boarded', 'dropped', 'not_boarded');

  v_result := jsonb_build_object('ok', true, 'student_id', p_student, 'status', v_status, 'from', ts.status);
  insert into public.trip_events(company_id, trip_id, kind, student_id, payload, actor_user_id, result, prev_state)
  values (t.company_id, t.id, 'correction', p_student,
          jsonb_build_object('from', ts.status, 'to', v_status, 'reason', p_reason), v_uid, v_result, v_prev);
  perform app.audit(t.company_id, 'trip.correction', 'trip', t.id,
                    jsonb_build_object('student_id', p_student, 'from', ts.status, 'to', v_status, 'reason', p_reason));
  -- parents: one notice per correction (not deduplicated per trip)
  insert into public.notifications(company_id, user_id, student_id, kind, data)
  select t.company_id, g.user_id, p_student, 'corrected',
         jsonb_build_object('trip_id', t.id, 'direction', t.direction, 'status', v_status, 'at', v_now)
    from public.student_guardians sg
    join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
   where sg.student_id = p_student and sg.company_id = t.company_id;
  return v_result;
end;
$$;

-- ======================================================= data requests (P-05) ===
-- One request = one row per company the parent belongs to (same request_id): each company is told
-- (its own audit log) and the platform closes the request for all of them at once.
create table public.data_requests (
  id          uuid primary key default gen_random_uuid(),
  request_id  uuid not null,
  company_id  uuid not null references public.companies(id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('export', 'delete')),
  status      text not null default 'open' check (status in ('open', 'done', 'canceled')),
  created_at  timestamptz not null default now(),
  closed_at   timestamptz,
  closed_by   uuid references auth.users(id) on delete set null,
  note        text check (char_length(note) <= 300),
  unique (request_id, company_id)
);
create unique index data_requests_open_uq on public.data_requests(user_id, kind, company_id) where status = 'open';
create index data_requests_request_idx on public.data_requests(request_id);
alter table public.data_requests enable row level security;   -- no policies: functions only
revoke all on public.data_requests from public, anon, authenticated;

-- the caller's requests, one entry per request_id
create or replace function app.data_requests_json(p_user uuid, p_kind text default null)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(x.j order by x.created_at desc), '[]'::jsonb)
    from (select r.request_id, min(r.created_at) created_at,
                 jsonb_build_object('id', r.request_id, 'kind', min(r.kind), 'status', min(r.status),
                                    'created_at', min(r.created_at), 'closed_at', max(r.closed_at)) j
            from public.data_requests r
           where r.user_id = p_user and (p_kind is null or r.kind = p_kind)
             and r.created_at > pg_catalog.now() - interval '180 days'
           group by r.request_id) x
$$;

create or replace function app.open_data_request(p_kind text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_req uuid;
  c uuid;
begin
  select r.request_id into v_req from public.data_requests r
   where r.user_id = v_uid and r.kind = p_kind and r.status = 'open' limit 1;
  if v_req is null then
    perform app.rate_limit('data_request:' || v_uid, 10, interval '1 day');
    if not exists (select 1 from public.guardians g where g.user_id = v_uid) then
      raise exception 'not_found' using errcode = 'P0001';   -- no company holds data about this account
    end if;
    v_req := gen_random_uuid();
    for c in select distinct g.company_id from public.guardians g where g.user_id = v_uid loop
      insert into public.data_requests(request_id, company_id, user_id, kind) values (v_req, c, v_uid, p_kind);
      perform app.audit(c, 'privacy.' || p_kind || '_requested', 'data_request', v_req, jsonb_build_object('request_id', v_req));
    end loop;
  end if;
  return (select e from jsonb_array_elements(app.data_requests_json(v_uid, p_kind)) e where e->>'id' = v_req::text);
end;
$$;

create or replace function public.request_data_export()
returns jsonb
language sql volatile security definer
set search_path = ''
as $$ select app.open_data_request('export') $$;

-- Parents only (company accounts are closed by the company); refused while an invoice is unpaid.
create or replace function public.request_account_deletion()
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
begin
  if exists (select 1 from public.memberships m where m.user_id = v_uid and m.is_active) or app.is_platform_admin() then
    raise exception 'not_allowed' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.fee_invoices i
               join public.student_guardians sg on sg.student_id = i.student_id and sg.company_id = i.company_id
               join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
              where g.user_id = v_uid and i.status in ('due', 'overdue', 'pending')) then
    raise exception 'unpaid_invoices' using errcode = 'P0001';
  end if;
  return app.open_data_request('delete');
end;
$$;

create or replace function public.cancel_data_request(p_kind text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  r record;
  n integer := 0;
begin
  for r in update public.data_requests x set status = 'canceled', closed_at = pg_catalog.now(), closed_by = v_uid
            where x.user_id = v_uid and x.kind = p_kind and x.status = 'open'
           returning x.company_id, x.request_id loop
    n := n + 1;
    perform app.audit(r.company_id, 'privacy.' || p_kind || '_canceled', 'data_request', r.request_id, jsonb_build_object('request_id', r.request_id));
  end loop;
  if n = 0 then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function public.my_data_requests()
returns jsonb
language sql stable security definer
set search_path = ''
as $$ select app.data_requests_json(auth.uid()) $$;

-- Platform: requests (the account's phone + company names; no child data) and closing them.
create or replace function public.platform_data_requests()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  return coalesce((
    select jsonb_agg(x.j order by (x.j->>'status' = 'open') desc, x.created_at desc)
      from (select min(r.created_at) created_at,
                   jsonb_build_object('id', r.request_id, 'kind', min(r.kind), 'status', min(r.status),
                     'created_at', min(r.created_at), 'closed_at', max(r.closed_at), 'phone', min(u.phone),
                     'companies', jsonb_agg(c.name order by c.name)) j
              from public.data_requests r
              join public.companies c on c.id = r.company_id
              left join auth.users u on u.id = r.user_id
             group by r.request_id
            having min(r.status) = 'open' or max(r.closed_at) > pg_catalog.now() - interval '90 days') x), '[]'::jsonb);
end;
$$;

-- Deletion: personal data goes; records the law or the children's safety need stay WITHOUT the name
-- (payments, invoices, board/drop history). The Auth user itself is removed by the owner in Supabase
-- Auth (README); from here on that account has no app data and no child.
create or replace function app.anonymize_parent(p_user uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  -- P7-4: the people this parent allowed to collect a child go too (fewer people may collect a child,
  -- never more). Receivers another guardian of the child added stay: that guardian keeps them.
  update public.authorized_receivers ar set is_active = false, removed_at = coalesce(ar.removed_at, pg_catalog.now()),
         full_name = 'مستلم (محذوف)', phone = null
   where ar.added_by = p_user;
  delete from public.consents c using public.guardians g where c.guardian_id = g.id and g.user_id = p_user;
  delete from public.student_guardians sg using public.guardians g where sg.guardian_id = g.id and g.user_id = p_user;
  update public.messages m set body = '—'
    from public.conversations cv join public.guardians g on g.id = cv.guardian_id
   where m.conversation_id = cv.id and g.user_id = p_user and m.sender_side = 'parent';
  update public.guardians g set full_name = 'ولي أمر (محذوف)', phone = null where g.user_id = p_user;
  delete from public.notifications n where n.user_id = p_user;
  delete from public.push_subscriptions p where p.user_id = p_user;
  delete from public.user_consents uc where uc.user_id = p_user;
  delete from public.profiles p where p.user_id = p_user;
end;
$$;
revoke all on function app.anonymize_parent(uuid) from public, anon, authenticated;

create or replace function public.platform_complete_data_request(p_request uuid, p_note text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_platform_admin();
  v_note text := app.clean_text(p_note, 300);
  v_user uuid;
  v_kind text;
  r record;
begin
  select x.user_id, x.kind into v_user, v_kind from public.data_requests x where x.request_id = p_request and x.status = 'open' limit 1;
  if v_user is null then
    if exists (select 1 from public.data_requests x where x.request_id = p_request) then
      raise exception 'invalid_state' using errcode = 'P0001';
    end if;
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_kind = 'delete' then
    perform app.anonymize_parent(v_user);
  end if;
  for r in update public.data_requests x set status = 'done', closed_at = pg_catalog.now(), closed_by = v_uid, note = v_note
            where x.request_id = p_request and x.status = 'open' returning x.company_id loop
    perform app.audit(r.company_id, 'privacy.' || v_kind || '_done', 'data_request', p_request, jsonb_build_object('request_id', p_request));
  end loop;
  perform app.platform_audit('privacy.' || v_kind || '_done', 'data_request', p_request, jsonb_build_object('request_id', p_request));
  return jsonb_build_object('id', p_request, 'kind', v_kind, 'status', 'done');
end;
$$;

-- ==================================================== platform support contact ===
create or replace function public.platform_contact()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_uid();
  return jsonb_build_object(
    'phone', (select s.value #>> '{}' from public.app_settings s where s.key = 'platform_support_phone'),
    'email', (select s.value #>> '{}' from public.app_settings s where s.key = 'platform_support_email'),
    'whatsapp', (select s.value #>> '{}' from public.app_settings s where s.key = 'platform_support_whatsapp'));
end;
$$;

create or replace function public.platform_set_contact(p_phone text, p_email text, p_whatsapp text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_phone text := case when coalesce(pg_catalog.btrim(p_phone), '') = '' then null else app.normalize_sa_phone(p_phone) end;
  v_email text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_email, ''))), '');
  v_wa text := nullif(pg_catalog.btrim(coalesce(p_whatsapp, '')), '');
begin
  perform app.require_platform_admin();
  if (p_phone is not null and pg_catalog.btrim(p_phone) <> '' and v_phone is null)
     or (v_email is not null and (char_length(v_email) > 120 or v_email !~ '^[^@\s<>"]+@[^@\s<>"]+\.[a-z]{2,}$'))
     or (v_wa is not null and v_wa !~ '^https://wa\.me/[0-9]{8,15}$') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  insert into public.app_settings(key, value) values
    ('platform_support_phone', coalesce(pg_catalog.to_jsonb(v_phone), 'null'::jsonb)),
    ('platform_support_email', coalesce(pg_catalog.to_jsonb(v_email), 'null'::jsonb)),
    ('platform_support_whatsapp', coalesce(pg_catalog.to_jsonb(v_wa), 'null'::jsonb))
  on conflict (key) do update set value = excluded.value, updated_at = pg_catalog.now();
  perform app.platform_audit('platform.contact', 'app_settings', null, jsonb_build_object('phone', v_phone, 'email', v_email, 'whatsapp', v_wa));
  return public.platform_contact();
end;
$$;

-- ================================================= §4.6 parent child request ===
-- The request is a PENDING student (company-side record, no route, no trips) plus a child_requests row
-- with the requester. No guardian row and no link exist until the company approves (P7-1): filing a
-- request gives no reach into the company (announcements, schools, messages, the company row).
create table public.child_requests (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies(id) on delete cascade,
  student_id   uuid not null,
  requested_by uuid not null references auth.users(id) on delete cascade,
  relation     text not null check (relation in ('father', 'mother', 'guardian', 'other')),
  school_name  text check (char_length(school_name) <= 120),
  district     text check (char_length(district) <= 80),
  note         text check (char_length(note) <= 300),
  status       text not null default 'pending' check (status in ('pending', 'approved')),
  created_at   timestamptz not null default now(),
  decided_at   timestamptz,
  decided_by   uuid references auth.users(id) on delete set null,
  unique (student_id),
  foreign key (company_id, student_id) references public.students(company_id, id) on delete cascade
);
create index child_requests_company_idx on public.child_requests(company_id, status);
create index child_requests_user_idx on public.child_requests(requested_by, status);
alter table public.child_requests enable row level security;  -- no policies: functions only
revoke all on public.child_requests from public, anon, authenticated;

-- Parent channels need an ACTIVE linked child (P7-1); messages: an active child of that company.
create or replace function app.is_company_guardian(p_company uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.guardians g
                   join public.student_guardians sg on sg.guardian_id = g.id and sg.company_id = g.company_id
                   join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
                  where g.company_id = p_company and g.user_id = auth.uid() and s.status = 'active')
$$;

create or replace function app.my_guardian_in(p_company uuid)
returns uuid
language sql stable security definer
set search_path = ''
as $$
  select g.id from public.guardians g
   where g.company_id = p_company and g.user_id = auth.uid()
     and exists (select 1 from public.student_guardians sg join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
                  where sg.guardian_id = g.id and sg.company_id = g.company_id and s.status = 'active')
   limit 1
$$;

-- Active companies to pick from (name + city only: public business information).
create or replace function public.request_companies(p_q text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_q text := app.clean_text(p_q, 60);
begin
  perform app.require_uid();
  if v_q is null or char_length(v_q) < 2 then
    return '[]'::jsonb;
  end if;
  perform app.rate_limit('company_search:' || auth.uid(), 60, interval '10 minutes');   -- P7-2: no scraping
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'city', c.city) order by c.name)
      from (select * from public.companies c
             where c.status = 'active' and (c.name ilike '%' || v_q || '%' or c.city ilike '%' || v_q || '%')
             order by c.name limit 20) c), '[]'::jsonb);
end;
$$;

create or replace function public.request_child(p_company uuid, p_full_name text, p_school_name text, p_district text,
                                                p_note text, p_relation text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_name text := app.clean_text(p_full_name, 80);
  v_school text := app.clean_text(p_school_name, 120);
  v_district text := app.clean_text(p_district, 80);
  v_note text := app.clean_text(p_note, 300);
  v_student uuid;
begin
  if not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception 'profile_required' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.user_consents uc where uc.user_id = v_uid and uc.purpose = 'transport' and uc.withdrawn_at is null) then
    raise exception 'consent_required' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.companies x where x.id = p_company and x.status = 'active') then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_name is null or char_length(v_name) < 2 or v_school is null or char_length(v_school) < 2
     or coalesce(p_relation, '') not in ('father', 'mother', 'guardian', 'other') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  perform app.rate_limit('child_request:' || v_uid, 5, interval '1 day');
  perform app.rate_limit('child_request_company:' || p_company, 100, interval '1 hour');   -- P7-3
  if (select count(*) from public.child_requests r where r.requested_by = v_uid and r.status = 'pending') >= 5 then
    raise exception 'rate_limited' using errcode = 'P0001';
  end if;
  insert into public.students(company_id, full_name, home_stop_label, board_code, status, created_by)
  values (p_company, v_name, v_district, app.new_board_code(p_company), 'pending', v_uid)
  returning id into v_student;
  insert into public.child_requests(company_id, student_id, requested_by, relation, school_name, district, note)
  values (p_company, v_student, v_uid, p_relation, v_school, v_district, v_note);
  perform app.audit(p_company, 'student.requested', 'student', v_student, '{}'::jsonb);
  return jsonb_build_object('ok', true, 'student_id', v_student, 'status', 'pending');
end;
$$;

-- the requester's open requests (for the pending cards on Home)
create or replace function public.my_child_requests()
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('student_id', r.student_id, 'full_name', s.full_name, 'company_id', r.company_id,
           'company_name', c.name, 'created_at', r.created_at) order by r.created_at), '[]'::jsonb)
    from public.child_requests r
    join public.students s on s.id = r.student_id and s.company_id = r.company_id
    join public.companies c on c.id = r.company_id
   where r.requested_by = auth.uid() and r.status = 'pending'
$$;

-- the parent withdraws a request that is still pending: the pending student goes away
create or replace function public.cancel_child_request(p_student uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  r public.child_requests;
begin
  select * into r from public.child_requests x
   where x.student_id = p_student and x.requested_by = v_uid and x.status = 'pending' for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform app.audit(r.company_id, 'student.request_canceled', 'student', p_student);
  delete from public.students s where s.id = p_student and s.company_id = r.company_id and s.status = 'pending';
end;
$$;

-- manager rejects: the requester is told; the pending student goes away (nothing kept)
create or replace function public.reject_student_request(p_student uuid, p_reason text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  r public.child_requests;
  v_name text;
begin
  perform app.require_uid();
  select * into r from public.child_requests x where x.student_id = p_student and x.status = 'pending' for update;
  if not found or not app.is_company_manager(r.company_id) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  select s.full_name into v_name from public.students s where s.id = p_student;
  perform app.audit(r.company_id, 'student.request_rejected', 'student', p_student,
                    jsonb_build_object('reason', app.clean_text(p_reason, 200)));
  delete from public.students s where s.id = p_student and s.company_id = r.company_id and s.status = 'pending';
  insert into public.notifications(company_id, user_id, kind, data)
  values (r.company_id, r.requested_by, 'request_rejected', jsonb_build_object('name', v_name));
end;
$$;

-- approve_student: as before; for a parent's request it now creates the guardian, the link and the
-- consents (from the requester's own policy consent), closes the request and tells the parent
create or replace function public.approve_student(p_student uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
  r public.child_requests;
  v_guardian uuid;
  v_name text;
  v_phone text;
  c record;
begin
  perform app.require_uid();
  select s.company_id into v_company from public.students s where s.id = p_student;
  if v_company is null or not app.is_company_manager(v_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  update public.students s set status = 'active', updated_at = pg_catalog.now()
   where s.id = p_student and s.status = 'pending';
  update public.child_requests x set status = 'approved', decided_at = pg_catalog.now(), decided_by = auth.uid()
   where x.student_id = p_student and x.status = 'pending'
  returning * into r;
  if r.id is not null then
    select p.full_name into v_name from public.profiles p where p.user_id = r.requested_by;
    select app.normalize_sa_phone(u.phone) into v_phone from auth.users u where u.id = r.requested_by;
    insert into public.guardians(company_id, user_id, full_name, phone)
    values (v_company, r.requested_by, coalesce(v_name, 'ولي أمر'), v_phone)
    on conflict (company_id, user_id) do update set full_name = excluded.full_name
    returning id into v_guardian;
    insert into public.student_guardians(company_id, student_id, guardian_id, relation)
    values (v_company, p_student, v_guardian, r.relation)
    on conflict do nothing;
    for c in select uc.purpose, uc.policy_version from public.user_consents uc
              where uc.user_id = r.requested_by and uc.withdrawn_at is null loop
      insert into public.consents(company_id, student_id, guardian_id, purpose, policy_version)
      values (v_company, p_student, v_guardian, c.purpose, c.policy_version)
      on conflict (student_id, guardian_id, purpose) where withdrawn_at is null do nothing;
    end loop;
    insert into public.notifications(company_id, user_id, student_id, kind, data)
    values (v_company, r.requested_by, p_student, 'child_added', '{}'::jsonb);
    perform app.audit(v_company, 'guardian.link', 'student', p_student, jsonb_build_object('guardian_id', v_guardian, 'how', 'request'));
  end if;
  perform app.audit(v_company, 'student.approve', 'student', p_student);
end;
$$;

-- request details for the owner's «طلبات الإضافة» (manager only; what the parent wrote)
create or replace function public.owner_student_requests(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_manager(p_company);
  return coalesce((
    select jsonb_agg(jsonb_build_object('student_id', r.student_id, 'full_name', s.full_name, 'school_name', r.school_name,
             'district', r.district, 'note', r.note, 'guardian_name', p.full_name, 'guardian_phone', app.normalize_sa_phone(u.phone),
             'relation', r.relation, 'created_at', r.created_at) order by r.created_at)
      from public.child_requests r
      join public.students s on s.id = r.student_id and s.company_id = r.company_id
      left join public.profiles p on p.user_id = r.requested_by
      left join auth.users u on u.id = r.requested_by
     where r.company_id = p_company and r.status = 'pending'), '[]'::jsonb);
end;
$$;

-- ================================================================== grants ===
revoke all on function public.correct_trip_record(uuid, uuid, text, text), public.request_data_export(),
  public.request_account_deletion(), public.cancel_data_request(text), public.my_data_requests(),
  public.platform_data_requests(), public.platform_complete_data_request(uuid, text), public.platform_contact(),
  public.platform_set_contact(text, text, text), public.request_companies(text),
  public.request_child(uuid, text, text, text, text, text), public.cancel_child_request(uuid),
  public.reject_student_request(uuid, text), public.owner_student_requests(uuid), public.my_child_requests()
  from public, anon;
grant execute on function public.correct_trip_record(uuid, uuid, text, text), public.request_data_export(),
  public.request_account_deletion(), public.cancel_data_request(text), public.my_data_requests(),
  public.platform_data_requests(), public.platform_complete_data_request(uuid, text), public.platform_contact(),
  public.platform_set_contact(text, text, text), public.request_companies(text),
  public.request_child(uuid, text, text, text, text, text), public.cancel_child_request(uuid),
  public.reject_student_request(uuid, text), public.owner_student_requests(uuid), public.my_child_requests()
  to authenticated;
revoke all on function app.data_requests_json(uuid, text), app.open_data_request(text)
  from public, anon, authenticated;
