-- 0100 foundation: schemas, extensions, default privileges, pure helpers.
-- Conventions for every migration in this folder:
--   * public  = API surface (tables readable through narrow RLS SELECT policies, RPC functions)
--   * app     = private helpers; NOT exposed by the Supabase API (only `public` is exposed)
--   * every SECURITY DEFINER function: `set search_path = ''`, fully qualified names,
--     checks auth.uid() + role + company first, raises short English error codes that the
--     client maps to Arabic text (web/js/copy.js). "Not yours" and "does not exist" give
--     the same error ('not_found') so ids cannot be probed.

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

create schema if not exists app;
revoke all on schema app from public;
-- authenticated needs USAGE only so RLS policies can call the app.* policy helpers.
grant usage on schema app to authenticated, service_role;

-- New functions are not executable by PUBLIC; undo Supabase's "grant all to API roles"
-- default for objects created by this role. Grants are given explicitly in the lockdown migration.
-- (the global form matters: a per-schema revoke does not remove Postgres' built-in PUBLIC EXECUTE default)
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from public;
alter default privileges in schema app    revoke execute on functions from public;
alter default privileges in schema public revoke all on tables    from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;

-- ------------------------------------------------------------ pure helpers ---

-- Arabic-Indic (٠-٩) and Persian/Urdu (۰-۹) digits -> ASCII digits.
create or replace function app.normalize_digits(p text)
returns text
language sql immutable parallel safe
set search_path = ''
as $$
  select pg_catalog.translate(p, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789')
$$;

-- Saudi mobile -> '+9665XXXXXXXX', or NULL when it is not a valid Saudi mobile.
-- Accepts 05XXXXXXXX, 5XXXXXXXX, +9665..., 009665..., 9665..., any digit script,
-- spaces, dashes, dots, brackets and bidi marks.
create or replace function app.normalize_sa_phone(p text)
returns text
language plpgsql immutable parallel safe
set search_path = ''
as $$
declare
  d text;
begin
  if p is null then
    return null;
  end if;
  d := app.normalize_digits(p);
  d := pg_catalog.regexp_replace(d, '[\s\-\(\)\.\u00a0\u200e\u200f\u202a-\u202e\u2066-\u2069]', '', 'g');
  d := pg_catalog.replace(d, '＋', '+');
  if d ~ '^\+9665[0-9]{8}$' then return d; end if;
  if d ~ '^009665[0-9]{8}$' then return '+' || pg_catalog.substr(d, 3); end if;
  if d ~ '^9665[0-9]{8}$'   then return '+' || d; end if;
  if d ~ '^05[0-9]{8}$'     then return '+966' || pg_catalog.substr(d, 2); end if;
  if d ~ '^5[0-9]{8}$'      then return '+966' || d; end if;
  return null;
end;
$$;

-- "Today" in Riyadh. All schedules use this, never the server's UTC date.
create or replace function app.today_riyadh()
returns date
language sql stable parallel safe
set search_path = ''
as $$
  select (pg_catalog.now() at time zone 'Asia/Riyadh')::date
$$;

-- Great-circle distance in metres.
create or replace function app.distance_m(lat1 double precision, lng1 double precision,
                                          lat2 double precision, lng2 double precision)
returns double precision
language sql immutable parallel safe
set search_path = ''
as $$
  select case when lat1 is null or lng1 is null or lat2 is null or lng2 is null then null else
    2 * 6371000 * asin(sqrt(
      power(sin(radians(lat2 - lat1) / 2), 2)
      + cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)
    )) end
$$;

-- Trim + collapse spaces; NULL for blank. Used for every free-text input.
create or replace function app.clean_text(p text, max_len integer)
returns text
language sql immutable parallel safe
set search_path = ''
as $$
  select nullif(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(p, ''), '\s+', ' ', 'g')), max_len), '')
$$;

-- Random code from an unambiguous alphabet (no 0/O/1/I).
create or replace function app.random_code(n integer, alphabet text default 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789')
returns text
language plpgsql volatile
set search_path = ''
as $$
declare
  b bytea := extensions.gen_random_bytes(n);
  r text := '';
  i integer;
begin
  for i in 0 .. n - 1 loop
    r := r || pg_catalog.substr(alphabet, (pg_catalog.get_byte(b, i) % pg_catalog.length(alphabet)) + 1, 1);
  end loop;
  return r;
end;
$$;

-- --------------------------------------------------------------- rate limit ---
create table app.rate_limits (
  key          text primary key,
  window_start timestamptz not null,
  hits         integer not null
);
alter table app.rate_limits enable row level security;   -- no policies: nobody but definer code

-- Raises 'rate_limited' after p_max calls in p_window for p_key.
create or replace function app.rate_limit(p_key text, p_max integer, p_window interval)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_hits integer;
begin
  insert into app.rate_limits as r (key, window_start, hits)
  values (p_key, pg_catalog.now(), 1)
  on conflict (key) do update
    set hits = case when r.window_start < pg_catalog.now() - p_window then 1 else r.hits + 1 end,
        window_start = case when r.window_start < pg_catalog.now() - p_window then pg_catalog.now() else r.window_start end
  returning hits into v_hits;
  if v_hits > p_max then
    raise exception 'rate_limited' using errcode = 'P0001';
  end if;
end;
$$;
