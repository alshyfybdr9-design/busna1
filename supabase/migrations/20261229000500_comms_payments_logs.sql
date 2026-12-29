-- 0500 notifications, alerts, announcements, messages, fees/payments, medical access log, audit log.

-- Parent notifications. Text is NOT stored: the client renders `kind` + `data` with web/js/copy.js
-- (and the future push edge function does the same). Never put medical data in `data`.
create table public.notifications (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  student_id uuid,
  trip_id    uuid,
  kind       text not null check (kind in ('near', 'boarded', 'dropped', 'not_boarded', 'no_receiver', 'announcement', 'payment')),
  data       jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  read_at    timestamptz,
  foreign key (company_id, student_id) references public.students(company_id, id) on delete cascade,
  foreign key (company_id, trip_id)    references public.trips(company_id, id) on delete cascade
);
-- one trip notification of each kind per parent per child (makes offline replay and GPS jitter safe)
create unique index notifications_trip_once_uq on public.notifications(user_id, trip_id, student_id, kind) where trip_id is not null;
create index notifications_user_idx on public.notifications(user_id, created_at desc);

-- Safety alerts for the company (owner/staff) and the crew of the trip.
create table public.alerts (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies(id) on delete cascade,
  trip_id         uuid,
  kind            text not null check (kind in ('child_left_onboard', 'missed_pickup', 'emergency', 'tracking_lost',
                                               'unknown_receiver', 'no_receiver')),
  data            jsonb not null default '{}'::jsonb,
  raised_by       uuid references auth.users(id) on delete set null,
  created_at      timestamptz not null default now(),
  acknowledged_at timestamptz,
  acknowledged_by uuid references auth.users(id) on delete set null,
  resolved_at     timestamptz,
  foreign key (company_id, trip_id) references public.trips(company_id, id) on delete cascade
);
create index alerts_company_open_idx on public.alerts(company_id, created_at desc) where resolved_at is null;
create index alerts_trip_idx on public.alerts(trip_id);

create table public.announcements (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  route_id   uuid,                                    -- null = whole company
  title      text not null check (char_length(title) between 1 and 80),
  body       text not null check (char_length(body) between 1 and 1000),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (company_id, route_id) references public.routes(company_id, id) on delete cascade
);

-- One conversation per parent per company.
create table public.conversations (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null,
  guardian_id     uuid not null,
  is_blocked      boolean not null default false,
  created_at      timestamptz not null default now(),
  last_message_at timestamptz,
  unique (company_id, guardian_id),
  unique (company_id, id),
  foreign key (company_id, guardian_id) references public.guardians(company_id, id) on delete cascade
);

create table public.messages (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null,
  conversation_id uuid not null,
  sender_user_id  uuid references auth.users(id) on delete set null,
  sender_side     text not null check (sender_side in ('parent', 'company')),
  body            text not null check (char_length(body) between 1 and 2000),
  created_at      timestamptz not null default now(),
  read_at         timestamptz,
  foreign key (company_id, conversation_id) references public.conversations(company_id, id) on delete cascade
);
create index messages_conversation_idx on public.messages(conversation_id, created_at);

-- Transport fees (company -> parent). Amount computed on the server. Status changes only by
-- service_role (Tap edge function after server-to-server verification).
create table public.fee_invoices (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null,
  guardian_id    uuid not null,
  student_id     uuid,
  title          text not null check (char_length(title) between 1 and 80),
  amount_halalas integer not null check (amount_halalas > 0),
  currency       text not null default 'SAR' check (currency = 'SAR'),
  status         text not null default 'pending' check (status in ('pending', 'paid', 'void')),
  due_on         date,
  created_at     timestamptz not null default now(),
  paid_at        timestamptz,
  unique (company_id, id),
  foreign key (company_id, guardian_id) references public.guardians(company_id, id),
  foreign key (company_id, student_id)  references public.students(company_id, id)
);
create index fee_invoices_guardian_idx on public.fee_invoices(guardian_id);

create table public.payments (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null,
  invoice_id      uuid not null,
  guardian_id     uuid not null,
  provider        text not null default 'tap' check (provider = 'tap'),
  tap_charge_id   text unique,
  amount_halalas  integer not null check (amount_halalas > 0),
  currency        text not null default 'SAR' check (currency = 'SAR'),
  status          text not null default 'initiated' check (status in ('initiated', 'captured', 'failed', 'canceled')),
  created_at      timestamptz not null default now(),
  verified_at     timestamptz,
  foreign key (company_id, invoice_id)  references public.fee_invoices(company_id, id),
  foreign key (company_id, guardian_id) references public.guardians(company_id, id)
);
-- one successful payment per invoice
create unique index payments_one_captured_uq on public.payments(invoice_id) where status = 'captured';

-- Defence in depth for the server (service_role) path: a payment must match its invoice's
-- guardian and amount, and a captured payment can only be for a pending/paid invoice.
create or replace function app.check_payment()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  inv public.fee_invoices%rowtype;
begin
  select * into inv from public.fee_invoices i where i.id = new.invoice_id and i.company_id = new.company_id;
  if not found or inv.guardian_id <> new.guardian_id or inv.amount_halalas <> new.amount_halalas
     or inv.currency <> new.currency or inv.status = 'void' then
    raise exception 'payment_mismatch' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger payments_check before insert or update on public.payments
  for each row execute function app.check_payment();

-- Every attempt to read medical notes (allowed or refused). Written only by student_medical().
create table public.medical_access_log (
  id             bigint generated always as identity primary key,
  company_id     uuid not null references public.companies(id) on delete cascade,
  student_id     uuid not null,
  viewer_user_id uuid references auth.users(id) on delete set null,
  viewer_role    text,
  trip_id        uuid,
  allowed        boolean not null,
  viewed_at      timestamptz not null default now(),
  foreign key (company_id, student_id) references public.students(company_id, id) on delete cascade
);
create index medical_access_log_company_idx on public.medical_access_log(company_id, viewed_at desc);

-- Append-only audit trail, written inside definer functions in the same transaction.
create table public.audit_log (
  id            bigint generated always as identity primary key,
  company_id    uuid references public.companies(id) on delete cascade,  -- null = platform-level
  actor_user_id uuid references auth.users(id) on delete set null,
  action        text not null,
  entity        text,
  entity_id     uuid,
  data          jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now()
);
create index audit_log_company_idx on public.audit_log(company_id, created_at desc);

create or replace function app.audit(p_company uuid, p_action text, p_entity text, p_entity_id uuid, p_data jsonb default '{}'::jsonb)
returns void
language sql volatile security definer
set search_path = ''
as $$
  insert into public.audit_log(company_id, actor_user_id, action, entity, entity_id, data)
  values (p_company, auth.uid(), p_action, p_entity, p_entity_id, coalesce(p_data, '{}'::jsonb))
$$;

-- Insert one notification per guardian of the child (deduplicated per trip).
create or replace function app.notify_guardians(p_company uuid, p_student uuid, p_trip uuid, p_kind text, p_data jsonb default '{}'::jsonb)
returns integer
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  n integer;
begin
  insert into public.notifications(company_id, user_id, student_id, trip_id, kind, data)
  select p_company, g.user_id, p_student, p_trip, p_kind, coalesce(p_data, '{}'::jsonb)
    from public.student_guardians sg
    join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
   where sg.student_id = p_student and sg.company_id = p_company
  on conflict (user_id, trip_id, student_id, kind) where trip_id is not null do nothing;
  get diagnostics n = row_count;
  return n;
end;
$$;
