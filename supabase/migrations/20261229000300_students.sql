-- 0300 students: schools, students (minimal data), guardians link, consent, authorized receivers.
-- No national ID, no birth date, no photo. Medical notes are encrypted (pgcrypto) with a key
-- kept in Supabase Vault (secret name 'medical_key'); the ciphertext column is never granted
-- to API roles, and plaintext is only returned by public.student_medical().

create table public.schools (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name       text not null check (char_length(name) between 2 and 120),
  address    text check (char_length(address) <= 200),
  lat        double precision check (lat between -90 and 90),
  lng        double precision check (lng between -180 and 180),
  created_at timestamptz not null default now(),
  unique (company_id, id)
);

create table public.students (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references public.companies(id) on delete cascade,
  full_name         text not null check (char_length(full_name) between 2 and 80),
  grade             text check (char_length(grade) <= 30),
  school_id         uuid,
  home_stop_label   text check (char_length(home_stop_label) <= 120),   -- e.g. "عند باب العمارة"
  home_lat          double precision check (home_lat between -90 and 90),
  home_lng          double precision check (home_lng between -180 and 180),
  -- 6-digit code the attendant types/scans when the child boards (unique per company)
  board_code        text not null check (board_code ~ '^[0-9]{6}$'),
  medical_notes_enc bytea,           -- pgp_sym_encrypt(...); NEVER granted to API roles
  status            text not null default 'pending' check (status in ('pending', 'active', 'inactive')),
  created_by        uuid references auth.users(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, board_code),
  foreign key (company_id, school_id) references public.schools(company_id, id)
);

create table public.student_guardians (
  company_id  uuid not null,
  student_id  uuid not null,
  guardian_id uuid not null,
  relation    text not null check (relation in ('father', 'mother', 'guardian', 'other')),
  created_at  timestamptz not null default now(),
  primary key (student_id, guardian_id),
  foreign key (company_id, student_id)  references public.students(company_id, id) on delete cascade,
  foreign key (company_id, guardian_id) references public.guardians(company_id, id) on delete cascade
);
create index student_guardians_guardian_idx on public.student_guardians(guardian_id);

-- Parental consent, one row per purpose. Withdrawal sets withdrawn_at (never deleted).
create table public.consents (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null,
  student_id     uuid not null,
  guardian_id    uuid not null,
  purpose        text not null check (purpose in ('transport', 'location_sharing', 'medical_note', 'notifications')),
  policy_version text not null check (char_length(policy_version) between 1 and 20),
  granted_at     timestamptz not null default now(),
  withdrawn_at   timestamptz,
  foreign key (company_id, student_id)  references public.students(company_id, id) on delete cascade,
  foreign key (company_id, guardian_id) references public.guardians(company_id, id) on delete cascade
);
create unique index consents_active_uq on public.consents(student_id, guardian_id, purpose) where withdrawn_at is null;

-- People allowed to receive the child on the way home. Added by a guardian.
create table public.authorized_receivers (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null,
  student_id  uuid not null,
  full_name   text not null check (char_length(full_name) between 2 and 80),
  relation    text not null check (char_length(relation) between 1 and 30),
  phone       text check (phone ~ '^\+9665[0-9]{8}$'),
  is_active   boolean not null default true,
  added_by    uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  removed_at  timestamptz,
  unique (company_id, id),
  foreign key (company_id, student_id) references public.students(company_id, id) on delete cascade
);
create index authorized_receivers_student_idx on public.authorized_receivers(student_id) where is_active;

-- Linking a parent to a child (docs/ux.md §5): the company creates a one-time 8-digit code
-- bound to the student AND the guardian's phone, valid 7 days, revocable. Only a hash of
-- the code is stored. The parent proves the phone with OTP and types the code.
create table public.student_invites (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null,
  student_id  uuid not null,
  phone       text not null check (phone ~ '^\+9665[0-9]{8}$'),
  code_hash   text not null,
  expires_at  timestamptz not null,
  created_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  used_at     timestamptz,
  used_by     uuid references auth.users(id) on delete set null,
  revoked_at  timestamptz,
  foreign key (company_id, student_id) references public.students(company_id, id) on delete cascade
);
create unique index student_invites_open_code_uq on public.student_invites(code_hash)
  where used_at is null and revoked_at is null;
create index student_invites_student_idx on public.student_invites(student_id);

create or replace function app.hash_invite_code(p_code text)
returns text
language sql immutable
set search_path = ''
as $$
  select pg_catalog.encode(extensions.digest('busna-invite:' || p_code, 'sha256'), 'hex')
$$;

-- ------------------------------------------------------------ medical crypto ---
-- Key comes from Supabase Vault. Not executable by any API role.
create or replace function app.medical_key()
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  k text;
begin
  select ds.decrypted_secret into k from vault.decrypted_secrets ds where ds.name = 'medical_key' limit 1;
  if k is null or pg_catalog.length(k) < 16 then
    raise exception 'medical_key_missing' using errcode = 'P0001';
  end if;
  return k;
end;
$$;

create or replace function app.encrypt_medical(p text)
returns bytea
language sql volatile security definer
set search_path = ''
as $$
  select case when app.clean_text(p, 1000) is null then null
              else extensions.pgp_sym_encrypt(app.clean_text(p, 1000), app.medical_key(), 'cipher-algo=aes256') end
$$;

create or replace function app.decrypt_medical(p bytea)
returns text
language sql stable security definer
set search_path = ''
as $$
  select case when p is null then null else extensions.pgp_sym_decrypt(p, app.medical_key()) end
$$;

-- Unused 6-digit board code for a company.
create or replace function app.new_board_code(p_company uuid)
returns text
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  c text;
  i integer := 0;
begin
  loop
    c := app.random_code(6, '0123456789');
    exit when not exists (select 1 from public.students s where s.company_id = p_company and s.board_code = c);
    i := i + 1;
    if i > 50 then raise exception 'board_code_exhausted' using errcode = 'P0001'; end if;
  end loop;
  return c;
end;
$$;
