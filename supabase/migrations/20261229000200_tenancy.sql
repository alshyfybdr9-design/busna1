-- 0200 tenancy: platform (plans, companies, subscriptions, invoices), staff memberships, guardians.
-- Every tenant table has company_id NOT NULL and UNIQUE (company_id, id) so children
-- reference it with a composite FK and can never point at another company's row.

create table public.plans (
  id                        uuid primary key default gen_random_uuid(),
  code                      text not null unique check (code ~ '^[a-z0-9_]{2,30}$'),
  name                      text not null check (char_length(name) between 2 and 60),
  price_per_student_halalas integer not null check (price_per_student_halalas >= 0),
  max_students              integer check (max_students > 0),
  is_active                 boolean not null default true,
  created_at                timestamptz not null default now()
);

create table public.companies (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(name) between 2 and 120),
  phone      text check (phone ~ '^\+9665[0-9]{8}$'),
  city       text check (char_length(city) <= 60),
  status     text not null default 'active' check (status in ('active', 'suspended')),
  created_at timestamptz not null default now()
);

create table public.company_subscriptions (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  plan_id    uuid not null references public.plans(id),
  status     text not null default 'trial' check (status in ('trial', 'active', 'past_due', 'canceled')),
  starts_on  date not null,
  ends_on    date,
  created_at timestamptz not null default now(),
  unique (company_id, id),
  check (ends_on is null or ends_on >= starts_on)
);

-- Platform -> company invoices (subscription billing). Status set by service_role only.
create table public.platform_invoices (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies(id) on delete cascade,
  subscription_id uuid not null,
  amount_halalas  integer not null check (amount_halalas >= 0),
  currency        text not null default 'SAR' check (currency = 'SAR'),
  status          text not null default 'pending' check (status in ('pending', 'paid', 'void')),
  period_start    date not null,
  period_end      date not null,
  created_at      timestamptz not null default now(),
  paid_at         timestamptz,
  foreign key (company_id, subscription_id) references public.company_subscriptions(company_id, id),
  check (period_end >= period_start)
);

create table public.platform_admins (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- Staff of a company. A person may hold several roles (e.g. owner who also drives).
create table public.memberships (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  role       text not null check (role in ('owner', 'staff', 'driver', 'attendant')),
  full_name  text not null check (char_length(full_name) between 2 and 80),
  phone      text check (phone ~ '^\+9665[0-9]{8}$'),
  is_active  boolean not null default true,
  created_at timestamptz not null default now(),
  unique (company_id, user_id, role),
  unique (company_id, id)
);
create index memberships_user_idx on public.memberships(user_id) where is_active;

-- Parent account inside one company (a parent with children in two companies has two rows).
create table public.guardians (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  full_name  text not null check (char_length(full_name) between 2 and 80),
  phone      text check (phone ~ '^\+9665[0-9]{8}$'),
  created_at timestamptz not null default now(),
  unique (company_id, user_id),
  unique (company_id, id)
);
create index guardians_user_idx on public.guardians(user_id);

-- ------------------------------------------------------------- user level ---
-- Not tenant data: a person's own name and their acceptance of the privacy policy,
-- collected at first run before they are linked to any company (docs/ux.md §4.3-4.4).
create table public.profiles (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  full_name  text not null check (char_length(full_name) between 2 and 60),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.user_consents (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  purpose        text not null check (purpose in ('transport', 'location_sharing', 'notifications')),
  policy_version text not null check (char_length(policy_version) between 1 and 20),
  granted_at     timestamptz not null default now(),
  withdrawn_at   timestamptz
);
create unique index user_consents_active_uq on public.user_consents(user_id, purpose) where withdrawn_at is null;
