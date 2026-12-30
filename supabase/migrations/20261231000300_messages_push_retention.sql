-- 20261231 0300 stage 5: messages (parent ↔ company), the write-only medical note path (F-2),
-- Web Push delivery (F-13) and retention jobs (F-11, P-04).
-- docs/ux.md §4.17, §4.18, §9.2, §11; docs/security.md R-44, R-56, R-57, R-95, P-04.
--
-- Messages: one conversation per guardian per company. The guardian sees only their own; owner and
-- staff of that company see all of the company's; crew never (they are neither). Plain text only:
-- tags are stripped, control characters removed, 1..2000 characters, rate limited. The owner can close
-- a conversation (the parent then cannot write) and reopen it. Health information never goes through
-- chat: parents use submit_medical_note(), which encrypts straight into the student's note and never
-- returns it.
--
-- Push: devices register a Web Push subscription (per company the user belongs to, so the row is
-- tenant-owned like everything else). The push-send edge function (service_role) claims due
-- notifications with notify_due() — deliver_after <= now(), not sent, not canceled — and drops
-- subscriptions the push service reports gone (404/410). Payloads are built from copy.js and carry the
-- child's first name only; never medical data, never receiver names or message text.
--
-- Jobs: app.schedule_jobs() schedules push (every minute, pg_net → push-send) and retention (daily) with
-- pg_cron. It does nothing where pg_cron / pg_net are missing (local); the owner runs it after enabling
-- them (README).

-- ================================================================ messages ===
alter table public.conversations
  add column closed_at timestamptz,
  add column closed_by uuid references auth.users(id) on delete set null;

alter table public.messages
  add column student_id uuid,
  add constraint messages_student_fk foreign key (company_id, student_id) references public.students(company_id, id) on delete set null (student_id);
create index messages_unread_idx on public.messages(conversation_id, sender_side) where read_at is null;
create index conversations_company_idx on public.conversations(company_id, last_message_at desc);

alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('near', 'boarded', 'dropped', 'not_boarded', 'no_receiver', 'resolved', 'trip_canceled',
                  'announcement', 'payment', 'invoice_issued', 'payment_confirmed', 'payment_failed', 'message'));

-- Plain text: no tags, no control characters (newlines and tabs kept), at most 3 newlines in a row.
-- Returns null for empty text; raises message_too_long above 2000 characters.
create or replace function app.message_text(p text)
returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  v text := coalesce(p, '');
begin
  v := pg_catalog.regexp_replace(v, '<[^>]*>', '', 'g');                                 -- no HTML
  v := pg_catalog.regexp_replace(v, '[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]', '', 'g');
  v := pg_catalog.regexp_replace(v, '\r\n?', E'\n', 'g');
  v := pg_catalog.regexp_replace(v, E'\n{4,}', E'\n\n\n', 'g');
  v := pg_catalog.btrim(v, E' \n\t');
  if v = '' then
    return null;
  end if;
  if pg_catalog.char_length(v) > 2000 then
    raise exception 'message_too_long' using errcode = 'P0001';
  end if;
  return v;
end;
$$;

create or replace function app.first_name(p text)
returns text
language sql immutable
set search_path = ''
as $$ select pg_catalog.split_part(pg_catalog.btrim(coalesce(p, '')), ' ', 1) $$;

create or replace function app.message_json(m public.messages, p_viewer_side text)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', m.id, 'side', m.sender_side, 'mine', m.sender_side = p_viewer_side, 'body', m.body,
    'created_at', m.created_at, 'read', m.read_at is not null,
    'student_id', m.student_id,
    'student_name', (select app.first_name(s.full_name) from public.students s where s.id = m.student_id and s.company_id = m.company_id),
    'sender_name', case when m.sender_side = 'company' and p_viewer_side = 'company'
                        then (select mb.full_name from public.memberships mb
                               where mb.company_id = m.company_id and mb.user_id = m.sender_user_id limit 1) end)
$$;

-- The signed-in user's guardian row in a company (null if none).
create or replace function app.my_guardian_in(p_company uuid)
returns uuid
language sql stable security definer
set search_path = ''
as $$
  select g.id from public.guardians g where g.company_id = p_company and g.user_id = auth.uid() limit 1
$$;

-- Tell the other side. To the guardian: one 'message' notification per company message. To the
-- company: owner and staff, only when the parent starts a new unread run (no notification flood).
create or replace function app.notify_message(c public.conversations, p_side text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  if p_side = 'company' then
    insert into public.notifications(company_id, user_id, student_id, kind, data)
    select c.company_id, g.user_id, null, 'message', jsonb_build_object('side', 'company', 'conversation_id', c.id)
      from public.guardians g where g.id = c.guardian_id and g.company_id = c.company_id and g.user_id is not null;
  elsif not exists (select 1 from public.messages m
                     where m.conversation_id = c.id and m.sender_side = 'parent' and m.read_at is null) then
    insert into public.notifications(company_id, user_id, student_id, kind, data)
    select c.company_id, mb.user_id, null, 'message', jsonb_build_object('side', 'parent', 'conversation_id', c.id)
      from public.memberships mb
     where mb.company_id = c.company_id and mb.role in ('owner', 'staff') and mb.is_active;
  end if;
end;
$$;

-- ----------------------------------------------------------- parent side ---
-- One row per company the parent's children ride with (whether or not a conversation exists yet).
create or replace function public.my_conversations()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
begin
  return coalesce((
    select jsonb_agg(x.j order by x.last_at desc nulls last, x.name)
      from (
        select co.name, c.last_message_at as last_at, jsonb_build_object(
          'company_id', co.id, 'company_name', co.name, 'company_phone', co.phone,
          'conversation_id', c.id, 'closed', c.closed_at is not null,
          'unread', coalesce((select count(*) from public.messages m
                               where m.conversation_id = c.id and m.sender_side = 'company' and m.read_at is null), 0),
          'last_message', (select jsonb_build_object('body', pg_catalog.left(m.body, 120), 'side', m.sender_side, 'created_at', m.created_at)
                             from public.messages m where m.conversation_id = c.id order by m.created_at desc limit 1)) as j
          from public.guardians g
          join public.companies co on co.id = g.company_id and co.status = 'active'
          left join public.conversations c on c.company_id = g.company_id and c.guardian_id = g.id
         where g.user_id = v_uid
           and exists (select 1 from public.student_guardians sg join public.students s on s.id = sg.student_id
                        where sg.guardian_id = g.id and sg.company_id = g.company_id and s.status <> 'inactive')
      ) x), '[]'::jsonb);
end;
$$;

-- The thread with one company (latest 200 messages, oldest first). Does not mark anything read.
create or replace function public.my_conversation(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_guardian uuid := app.my_guardian_in(p_company);
  c public.conversations%rowtype;
begin
  if v_guardian is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  select * into c from public.conversations x where x.company_id = p_company and x.guardian_id = v_guardian;
  return (
    select jsonb_build_object(
      'company_id', co.id, 'company_name', co.name, 'company_phone', co.phone,
      'conversation_id', c.id, 'closed', c.closed_at is not null,
      'children', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', app.first_name(s.full_name)) order by s.full_name)
                              from public.student_guardians sg join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
                             where sg.guardian_id = v_guardian and sg.company_id = p_company and s.status <> 'inactive'), '[]'::jsonb),
      'messages', coalesce((select jsonb_agg(app.message_json(m, 'parent') order by m.created_at, m.id)
                              from (select * from public.messages m where m.conversation_id = c.id
                                     order by m.created_at desc limit 200) m), '[]'::jsonb))
      from public.companies co where co.id = p_company);
end;
$$;

-- The parent writes to the company (creates the conversation on the first message).
create or replace function public.send_message(p_company uuid, p_body text, p_student uuid default null)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_guardian uuid := app.my_guardian_in(p_company);
  v_body text;
  c public.conversations%rowtype;
  m public.messages%rowtype;
begin
  if v_guardian is null or not exists (select 1 from public.companies co where co.id = p_company and co.status = 'active') then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if p_student is not null and not exists (select 1 from public.student_guardians sg
                                            where sg.student_id = p_student and sg.guardian_id = v_guardian and sg.company_id = p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  v_body := app.message_text(p_body);
  if v_body is null then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  perform app.rate_limit('msg:' || v_uid, 20, interval '10 minutes');
  insert into public.conversations(company_id, guardian_id) values (p_company, v_guardian)
  on conflict (company_id, guardian_id) do nothing;
  select * into c from public.conversations x where x.company_id = p_company and x.guardian_id = v_guardian for update;
  if c.closed_at is not null or c.is_blocked then
    raise exception 'conversation_closed' using errcode = 'P0001';
  end if;
  perform app.notify_message(c, 'parent');   -- before the insert: only the first unread message notifies
  insert into public.messages(company_id, conversation_id, sender_user_id, sender_side, body, student_id)
  values (p_company, c.id, v_uid, 'parent', v_body, p_student) returning * into m;
  update public.conversations x set last_message_at = m.created_at where x.id = c.id;
  return app.message_json(m, 'parent');
end;
$$;

-- --------------------------------------------------------- company side ---
create or replace function public.owner_conversations(p_company uuid, p_filter text default 'all')
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_manager(p_company);
  return (
    with conv as (
      select c.*, g.full_name as guardian_name, g.phone as guardian_phone,
             (select count(*) from public.messages m
               where m.conversation_id = c.id and m.sender_side = 'parent' and m.read_at is null) as unread
        from public.conversations c
        join public.guardians g on g.id = c.guardian_id and g.company_id = c.company_id
       where c.company_id = p_company and c.last_message_at is not null
    )
    select jsonb_build_object(
      'company', app.company_json(p_company),
      'my_role', case when app.is_company_owner(p_company) then 'owner' else 'staff' end,
      'unread_total', coalesce((select sum(unread) from conv), 0),
      'conversations', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'id', v.id, 'guardian_id', v.guardian_id, 'guardian_name', v.guardian_name, 'guardian_phone', v.guardian_phone,
                 'children', coalesce((select jsonb_agg(app.first_name(s.full_name) order by s.full_name)
                                         from public.student_guardians sg join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
                                        where sg.guardian_id = v.guardian_id and sg.company_id = p_company), '[]'::jsonb),
                 'unread', v.unread, 'closed', v.closed_at is not null, 'last_message_at', v.last_message_at,
                 'last_message', (select jsonb_build_object('body', pg_catalog.left(m.body, 120), 'side', m.sender_side, 'created_at', m.created_at)
                                    from public.messages m where m.conversation_id = v.id order by m.created_at desc limit 1))
               order by (v.unread > 0) desc, v.last_message_at desc)
          from (select * from conv
                 where coalesce(p_filter, 'all') = 'all'
                    or (p_filter = 'unread' and conv.unread > 0)
                    or (p_filter = 'closed' and conv.closed_at is not null)
                 order by conv.last_message_at desc limit 500) v), '[]'::jsonb)));
end;
$$;

create or replace function public.owner_conversation(p_conversation uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  c public.conversations%rowtype;
begin
  select * into c from public.conversations x where x.id = p_conversation;
  perform app.require_manager(c.company_id);
  return (
    select jsonb_build_object(
      'id', c.id, 'company_id', c.company_id, 'guardian_id', g.id, 'guardian_name', g.full_name, 'guardian_phone', g.phone,
      'closed', c.closed_at is not null, 'closed_at', c.closed_at,
      'my_role', case when app.is_company_owner(c.company_id) then 'owner' else 'staff' end,
      'children', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.full_name) order by s.full_name)
                              from public.student_guardians sg join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
                             where sg.guardian_id = g.id and sg.company_id = c.company_id), '[]'::jsonb),
      'messages', coalesce((select jsonb_agg(app.message_json(m, 'company') order by m.created_at, m.id)
                              from (select * from public.messages m where m.conversation_id = c.id
                                     order by m.created_at desc limit 200) m), '[]'::jsonb))
      from public.guardians g where g.id = c.guardian_id and g.company_id = c.company_id);
end;
$$;

-- Owner or staff answers. Allowed on a closed conversation too (closing stops the parent only).
create or replace function public.send_company_message(p_conversation uuid, p_body text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  c public.conversations%rowtype;
  m public.messages%rowtype;
  v_body text;
begin
  select * into c from public.conversations x where x.id = p_conversation for update;
  perform app.require_manager(c.company_id);
  v_body := app.message_text(p_body);
  if v_body is null then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  perform app.rate_limit('msg:' || v_uid, 60, interval '10 minutes');
  insert into public.messages(company_id, conversation_id, sender_user_id, sender_side, body)
  values (c.company_id, c.id, v_uid, 'company', v_body) returning * into m;
  update public.conversations x set last_message_at = m.created_at where x.id = c.id;
  -- answering means the company has read the parent's messages
  update public.messages x set read_at = m.created_at
   where x.conversation_id = c.id and x.sender_side = 'parent' and x.read_at is null;
  perform app.notify_message(c, 'company');
  return app.message_json(m, 'company');
end;
$$;

-- The caller's side read the other side's messages. Returns how many were marked.
create or replace function public.mark_conversation_read(p_conversation uuid)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  c public.conversations%rowtype;
  v_other text;
  n integer;
begin
  select * into c from public.conversations x where x.id = p_conversation;
  if c.id is not null and exists (select 1 from public.guardians g where g.id = c.guardian_id and g.user_id = v_uid) then
    v_other := 'company';
  elsif c.id is not null and app.is_company_manager(c.company_id) then
    v_other := 'parent';
  else
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  update public.messages x set read_at = pg_catalog.now()
   where x.conversation_id = c.id and x.sender_side = v_other and x.read_at is null;
  get diagnostics n = row_count;
  if v_other = 'company' then
    update public.notifications x set read_at = pg_catalog.now()
     where x.user_id = v_uid and x.kind = 'message' and x.read_at is null and x.data->>'conversation_id' = c.id::text;
  end if;
  return n;
end;
$$;

-- Owner only: close (the parent can no longer write) or reopen. Audited.
create or replace function public.set_conversation_closed(p_conversation uuid, p_closed boolean)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  c public.conversations%rowtype;
begin
  select * into c from public.conversations x where x.id = p_conversation for update;
  perform app.require_owner(c.company_id);
  if p_closed is null then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  update public.conversations x
     set closed_at = case when p_closed then coalesce(x.closed_at, pg_catalog.now()) end,
         closed_by = case when p_closed then auth.uid() end,
         is_blocked = p_closed
   where x.id = c.id;
  perform app.audit(c.company_id, case when p_closed then 'conversation.close' else 'conversation.reopen' end, 'conversation', c.id);
  return jsonb_build_object('id', c.id, 'closed', p_closed);
end;
$$;

-- --------------------------------------------- medical note, write-only (F-2) ---
-- A guardian writes (or clears) the child's note. Encrypted straight into the student row; needs the
-- 'medical_note' consent; never returned (only whether a note exists); audited without the text.
create or replace function public.submit_medical_note(p_student uuid, p_text text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_company uuid := app.require_guardian_of(p_student);
  v_text text := app.clean_text(p_text, 1000);
begin
  perform app.rate_limit('medical_note:' || v_uid, 10, interval '1 hour');
  if pg_catalog.char_length(pg_catalog.btrim(coalesce(p_text, ''))) > 1000 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if v_text is not null and not exists (
       select 1 from public.consents c where c.student_id = p_student and c.purpose = 'medical_note' and c.withdrawn_at is null) then
    raise exception 'consent_required' using errcode = 'P0001';
  end if;
  update public.students s set medical_notes_enc = app.encrypt_medical(v_text), updated_at = pg_catalog.now()
   where s.id = p_student;
  perform app.audit(v_company, case when v_text is null then 'medical.clear_by_guardian' else 'medical.set_by_guardian' end,
                    'student', p_student);
  return jsonb_build_object('ok', true, 'has_note', v_text is not null);
end;
$$;

-- =================================================================== push ===
create table public.push_subscriptions (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  endpoint     text not null check (endpoint ~ '^https://[^\s]+$' and char_length(endpoint) <= 1000),
  p256dh       text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}={0,2}$'),
  auth         text not null check (auth ~ '^[A-Za-z0-9_-]{16,32}={0,2}$'),
  user_agent   text check (char_length(user_agent) <= 200),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (company_id, endpoint)
);
create index push_subscriptions_user_idx on public.push_subscriptions(user_id);
alter table public.push_subscriptions enable row level security;
-- no policies and no grants: devices register through the functions below, only push-send reads them
grant all on public.push_subscriptions to service_role;

alter table public.notifications
  add column sent_at     timestamptz,      -- handed to push-send (or nothing to send to)
  add column canceled_at timestamptz;      -- never push (e.g. superseded); undo deletes held rows outright
create index notifications_push_due_idx on public.notifications(deliver_after) where sent_at is null and canceled_at is null;
-- notifications created before push existed are not pushed now
update public.notifications set sent_at = created_at where sent_at is null;

-- Companies the signed-in user belongs to (active member or guardian of an active child).
create or replace function app.my_companies()
returns setof uuid
language sql stable security definer
set search_path = ''
as $$
  select mb.company_id from public.memberships mb where mb.user_id = auth.uid() and mb.is_active
  union
  select g.company_id from public.guardians g where g.user_id = auth.uid()
$$;

-- This device wants pushes for the signed-in user. One row per company of the user, so company
-- deletion and tenancy work as for every other table. A device that signs in as someone else moves.
create or replace function public.save_push_subscription(p_endpoint text, p_key text, p_auth text, p_user_agent text default null)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  n integer;
begin
  if p_endpoint is null or p_endpoint !~ '^https://[^\s]+$' or char_length(p_endpoint) > 1000
     or p_key is null or p_key !~ '^[A-Za-z0-9_-]{80,100}={0,2}$'
     or p_auth is null or p_auth !~ '^[A-Za-z0-9_-]{16,32}={0,2}$' then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  perform app.rate_limit('push_sub:' || v_uid, 30, interval '1 hour');
  delete from public.push_subscriptions ps
   where ps.endpoint = p_endpoint and (ps.user_id <> v_uid or ps.company_id not in (select app.my_companies()));
  insert into public.push_subscriptions(company_id, user_id, endpoint, p256dh, auth, user_agent)
  select co, v_uid, p_endpoint, p_key, p_auth, app.clean_text(p_user_agent, 200) from app.my_companies() co
  on conflict (company_id, endpoint) do update
     set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
         user_agent = excluded.user_agent, updated_at = pg_catalog.now();
  get diagnostics n = row_count;
  return jsonb_build_object('ok', true, 'companies', n);
end;
$$;

-- Sign-out / switch off on this device. Only the caller's own rows.
create or replace function public.remove_push_subscription(p_endpoint text)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  n integer;
begin
  delete from public.push_subscriptions ps where ps.user_id = v_uid and ps.endpoint = p_endpoint;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Whether this device (endpoint) is registered for the caller.
create or replace function public.my_push_status(p_endpoint text)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object('registered', exists (select 1 from public.push_subscriptions ps
                                                   where ps.user_id = auth.uid() and ps.endpoint = p_endpoint))
$$;

-- service_role (push-send): claim due notifications. Marks them sent at claim time (at most once;
-- a failed send is not retried), skips stale ones (> 6 h late). Returns only what the payload needs:
-- kind, the child's FIRST name, the company name and whitelisted data keys; plus the user's devices.
create or replace function public.notify_due(p_limit integer default 200)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.now();
  v_out jsonb;
begin
  with due as (
    select n.id from public.notifications n
     where n.sent_at is null and n.canceled_at is null and n.deliver_after <= v_now
     order by n.deliver_after
     limit greatest(1, least(coalesce(p_limit, 200), 1000))
     for update skip locked
  ), marked as (
    update public.notifications n set sent_at = v_now from due where n.id = due.id
    returning n.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'kind', m.kind, 'created_at', m.created_at, 'company_id', m.company_id, 'student_id', m.student_id,
           'student_first_name', (select app.first_name(s.full_name) from public.students s where s.id = m.student_id and s.company_id = m.company_id),
           'company_name', (select co.name from public.companies co where co.id = m.company_id),
           'data', (select coalesce(jsonb_object_agg(k, v), '{}'::jsonb) from jsonb_each(m.data) e(k, v)
                     where k in ('direction', 'at', 'resolution', 'day', 'reason', 'text', 'period', 'amount_halalas', 'due_on',
                                 'invoice_id', 'side', 'conversation_id')),
           'subscriptions', coalesce((select jsonb_agg(distinct jsonb_build_object('endpoint', ps.endpoint, 'p256dh', ps.p256dh, 'auth', ps.auth))
                                        from public.push_subscriptions ps where ps.user_id = m.user_id), '[]'::jsonb))
         order by m.deliver_after), '[]'::jsonb)
    into v_out
    from marked m
   where m.created_at > v_now - interval '6 hours'
     and exists (select 1 from public.push_subscriptions ps where ps.user_id = m.user_id);
  return v_out;
end;
$$;

-- service_role (push-send): the push service said this endpoint is gone (404 / 410).
create or replace function public.push_remove_endpoint(p_endpoint text)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  n integer;
begin
  delete from public.push_subscriptions ps where ps.endpoint = p_endpoint;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- ============================================================== retention ===
-- P-04: positions 24 h after the trip; rate-limit rows after a day; trip events 13 months (a school
-- year + dispute window); messages 1 year; notifications 6 months; audit and medical-view log 2 years;
-- finished invites after 30 days; push devices unused for 6 months. Each returns how many rows went.
create or replace function app.purge_rate_limits()
returns integer language plpgsql volatile security definer set search_path = ''
as $$
declare n integer;
begin
  delete from app.rate_limits r where r.window_start < pg_catalog.now() - interval '1 day';
  get diagnostics n = row_count;
  return n;
end;
$$;

create or replace function app.purge_trip_events(p_days integer default 400)
returns integer language plpgsql volatile security definer set search_path = ''
as $$
declare n integer;
begin
  delete from public.trip_events e where e.server_ts < pg_catalog.now() - pg_catalog.make_interval(days => p_days);
  get diagnostics n = row_count;
  return n;
end;
$$;

create or replace function app.purge_messages(p_days integer default 365)
returns integer language plpgsql volatile security definer set search_path = ''
as $$
declare n integer;
begin
  delete from public.messages m where m.created_at < pg_catalog.now() - pg_catalog.make_interval(days => p_days);
  get diagnostics n = row_count;
  -- conversations left without any message: forget when they last talked
  update public.conversations c set last_message_at = null
   where c.last_message_at is not null and not exists (select 1 from public.messages m where m.conversation_id = c.id);
  return n;
end;
$$;

create or replace function app.purge_notifications(p_days integer default 180)
returns integer language plpgsql volatile security definer set search_path = ''
as $$
declare n integer;
begin
  delete from public.notifications x where x.created_at < pg_catalog.now() - pg_catalog.make_interval(days => p_days);
  get diagnostics n = row_count;
  return n;
end;
$$;

create or replace function app.purge_audit(p_days integer default 730)
returns integer language plpgsql volatile security definer set search_path = ''
as $$
declare n integer; m integer;
begin
  delete from public.audit_log a where a.created_at < pg_catalog.now() - pg_catalog.make_interval(days => p_days);
  get diagnostics n = row_count;
  delete from public.medical_access_log l where l.viewed_at < pg_catalog.now() - pg_catalog.make_interval(days => p_days);
  get diagnostics m = row_count;
  return n + m;
end;
$$;

create or replace function app.purge_invites(p_days integer default 30)
returns integer language plpgsql volatile security definer set search_path = ''
as $$
declare n integer; m integer;
  v_cut timestamptz := pg_catalog.now() - pg_catalog.make_interval(days => p_days);
begin
  delete from public.student_invites i
   where coalesce(i.used_at, i.revoked_at, i.expires_at) < v_cut;
  get diagnostics n = row_count;
  delete from public.staff_invites i
   where coalesce(i.accepted_at, i.revoked_at, i.declined_at, app.staff_invite_expires(i.created_at)) < v_cut;
  get diagnostics m = row_count;
  return n + m;
end;
$$;

create or replace function app.purge_push_subscriptions(p_days integer default 180)
returns integer language plpgsql volatile security definer set search_path = ''
as $$
declare n integer;
begin
  delete from public.push_subscriptions ps where ps.updated_at < pg_catalog.now() - pg_catalog.make_interval(days => p_days);
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Everything above in one call (pg_cron, daily). Returns the counts.
create or replace function app.retention()
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
begin
  return jsonb_build_object(
    'positions', app.purge_positions(),
    'rate_limits', app.purge_rate_limits(),
    'trip_events', app.purge_trip_events(),
    'messages', app.purge_messages(),
    'notifications', app.purge_notifications(),
    'audit', app.purge_audit(),
    'invites', app.purge_invites(),
    'push_subscriptions', app.purge_push_subscriptions());
end;
$$;

-- =================================================================== jobs ===
-- pg_net → an edge function (push-send every minute, pay-reconcile every 10 minutes). Reads the project
-- URL and the shared cron secret from Vault at run time (Vault names 'project_url' and 'cron_secret',
-- created by the owner, README); the edge functions check the same value (secret CRON_SECRET).
-- No secret in SQL. Skips the HTTP call when there is nothing to do.
create or replace function app.call_edge(p_function text)
returns bigint
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
  v_id bigint;
begin
  if p_function not in ('push-send', 'pay-reconcile') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if not exists (select 1 from pg_catalog.pg_extension where extname = 'pg_net') then
    return null;
  end if;
  if p_function = 'push-send' and not exists (
       select 1 from public.notifications n where n.sent_at is null and n.canceled_at is null and n.deliver_after <= pg_catalog.now()) then
    return null;
  end if;
  if p_function = 'pay-reconcile' and not exists (select 1 from public.payments p where p.status = 'pending') then
    return null;
  end if;
  select ds.decrypted_secret into v_url from vault.decrypted_secrets ds where ds.name = 'project_url';
  select ds.decrypted_secret into v_secret from vault.decrypted_secrets ds where ds.name = 'cron_secret';
  if v_url is null or v_secret is null then
    raise notice '% not called: Vault project_url / cron_secret missing', p_function;
    return null;
  end if;
  execute 'select net.http_post(url := $1, headers := $2, body := $3, timeout_milliseconds := 20000)'
     into v_id
    using pg_catalog.rtrim(v_url, '/') || '/functions/v1/' || p_function,
          jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_secret),
          '{}'::jsonb;
  return v_id;
end;
$$;

-- Schedules (or re-schedules: cron.schedule replaces a job of the same name) the jobs. Does nothing
-- without pg_cron (local, tests). Run once after enabling pg_cron + pg_net:  select app.schedule_jobs();
create or replace function app.schedule_jobs()
returns text
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from pg_catalog.pg_extension where extname = 'pg_cron') then
    return 'pg_cron not installed: nothing scheduled';
  end if;
  execute $s$select cron.schedule('busna-retention', '23 0 * * *', 'select app.retention()')$s$;
  if exists (select 1 from pg_catalog.pg_extension where extname = 'pg_net') then
    execute $s$select cron.schedule('busna-push-send', '* * * * *', $j$select app.call_edge('push-send')$j$)$s$;
    execute $s$select cron.schedule('busna-pay-reconcile', '*/10 * * * *', $j$select app.call_edge('pay-reconcile')$j$)$s$;
    return 'scheduled: busna-retention (daily 03:23 Riyadh), busna-push-send (every minute), busna-pay-reconcile (every 10 minutes)';
  end if;
  return 'scheduled: busna-retention; pg_net not installed, so push-send and pay-reconcile are not scheduled';
end;
$$;

do $$ begin perform app.schedule_jobs(); end $$;

-- ================================================================= grants ===
revoke all on function
  app.message_text(text), app.first_name(text), app.message_json(public.messages, text), app.my_guardian_in(uuid),
  app.notify_message(public.conversations, text), app.my_companies(),
  app.purge_rate_limits(), app.purge_trip_events(integer), app.purge_messages(integer), app.purge_notifications(integer),
  app.purge_audit(integer), app.purge_invites(integer), app.purge_push_subscriptions(integer), app.retention(),
  app.call_edge(text), app.schedule_jobs()
from public, anon, authenticated;

revoke all on function
  public.my_conversations(), public.my_conversation(uuid), public.send_message(uuid, text, uuid),
  public.owner_conversations(uuid, text), public.owner_conversation(uuid), public.send_company_message(uuid, text),
  public.mark_conversation_read(uuid), public.set_conversation_closed(uuid, boolean), public.submit_medical_note(uuid, text),
  public.save_push_subscription(text, text, text, text), public.remove_push_subscription(text), public.my_push_status(text)
from public, anon;
grant execute on function
  public.my_conversations(), public.my_conversation(uuid), public.send_message(uuid, text, uuid),
  public.owner_conversations(uuid, text), public.owner_conversation(uuid), public.send_company_message(uuid, text),
  public.mark_conversation_read(uuid), public.set_conversation_closed(uuid, boolean), public.submit_medical_note(uuid, text),
  public.save_push_subscription(text, text, text, text), public.remove_push_subscription(text), public.my_push_status(text)
to authenticated;

revoke all on function public.notify_due(integer), public.push_remove_endpoint(text) from public, anon, authenticated;
grant execute on function public.notify_due(integer), public.push_remove_endpoint(text) to service_role;
