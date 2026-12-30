-- =============================================================================
-- LOCAL ONLY. NOT A MIGRATION. Never run this on a real Supabase project.
--
-- A minimal stand-in for what Supabase already provides, so the migrations in
-- supabase/migrations/ can run (and be tested with real RLS) on plain Postgres 16:
--   * roles: anon, authenticated, service_role (service_role bypasses RLS, like Supabase)
--   * schema auth: auth.users (only the columns we use), auth.uid(), auth.jwt(), auth.role()
--     reading current_setting('request.jwt.claims', true) exactly like Supabase/PostgREST
--   * Supabase default privileges on schema public (new objects granted to the API roles),
--     so our lockdown migration is tested against the same defaults it must undo
--   * schema vault: vault.decrypted_secrets + vault.create_secret(), the same names the
--     real Supabase Vault exposes. The local secret is a DEV PLACEHOLDER, not a real key.
--   * schema extensions (Supabase installs pgcrypto there)
-- =============================================================================

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end $$;

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
grant usage on schema extensions to anon, authenticated, service_role;

-- ---------------------------------------------------------------- auth -------
create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;

create table if not exists auth.users (
  id                 uuid primary key default gen_random_uuid(),
  phone              text unique,           -- Supabase stores E.164 without '+', e.g. 966501234567
  -- Supabase sets this when the OTP is VERIFIED (the row itself is created when an OTP is only
  -- requested). Rows inserted by local tests/seed stand for users who signed in, so the default
  -- here is now(); tests that model an unverified phone insert null explicitly.
  phone_confirmed_at timestamptz default now(),
  email              text unique,
  raw_app_meta_data  jsonb not null default '{}'::jsonb,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at         timestamptz not null default now()
);

create or replace function auth.jwt() returns jsonb
language sql stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')
  )::jsonb
$$;

create or replace function auth.uid() returns uuid
language sql stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;

create or replace function auth.role() returns text
language sql stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  )::text
$$;

grant execute on function auth.uid(), auth.jwt(), auth.role() to anon, authenticated, service_role;

-- ---------------------------------------------------- Supabase defaults ------
-- On Supabase, objects created by `postgres` in schema public are granted to the
-- API roles by default. Reproduce that so the lockdown migration is really tested.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

-- ---------------------------------------------------------------- vault ------
-- Same public names as Supabase Vault. Real Vault encrypts at rest; this stub does not.
create schema if not exists vault;
revoke all on schema vault from public;

create table if not exists vault.secrets (
  id          uuid primary key default gen_random_uuid(),
  name        text unique,
  description text not null default '',
  secret      text not null,
  created_at  timestamptz not null default now()
);

create or replace view vault.decrypted_secrets as
  select id, name, description, secret as decrypted_secret, created_at from vault.secrets;

create or replace function vault.create_secret(new_secret text, new_name text default null, new_description text default '')
returns uuid
language sql
as $$
  insert into vault.secrets(secret, name, description) values (new_secret, new_name, new_description)
  returning id
$$;
revoke all on function vault.create_secret(text, text, text) from public;

-- DEV PLACEHOLDER key for medical notes (local tests only). On Supabase the owner
-- creates the real one himself:  select vault.create_secret('<random 32+ bytes>', 'medical_key');
insert into vault.secrets(name, secret, description)
values ('medical_key', 'local-dev-placeholder-not-a-real-key', 'LOCAL DEV ONLY')
on conflict (name) do nothing;

-- DEV PLACEHOLDER key for the invite-code HMAC (F-7, local tests only). On Supabase the owner
-- creates the real one himself:  select vault.create_secret('<random 32+ bytes>', 'invite_key');
insert into vault.secrets(name, secret, description)
values ('invite_key', 'local-dev-invite-placeholder-key', 'LOCAL DEV ONLY')
on conflict (name) do nothing;
