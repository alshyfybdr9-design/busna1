-- 0600 row level security: policy helpers + narrow SELECT policies.
-- There are NO insert/update/delete policies: clients never write tables directly.
-- Writes happen only inside SECURITY DEFINER functions (owned by the table owner, which
-- bypasses RLS because RLS is not FORCEd — this is deliberate and works the same on
-- Supabase and on local Postgres).

-- ------------------------------------------------------------ policy helpers ---
-- SECURITY DEFINER so they can read membership tables without recursive RLS.
-- They only answer "is the current user X?" from auth.uid(); never trust client input.

create or replace function app.is_platform_admin()
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.platform_admins pa where pa.user_id = auth.uid())
$$;

create or replace function app.has_company_role(p_company uuid, p_roles text[])
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.memberships m
     where m.company_id = p_company and m.user_id = auth.uid()
       and m.is_active and m.role = any (p_roles))
$$;

create or replace function app.is_company_manager(p_company uuid)
returns boolean language sql stable security definer set search_path = ''
as $$ select app.has_company_role(p_company, array['owner', 'staff']) $$;

create or replace function app.is_company_owner(p_company uuid)
returns boolean language sql stable security definer set search_path = ''
as $$ select app.has_company_role(p_company, array['owner']) $$;

create or replace function app.is_company_member(p_company uuid)
returns boolean language sql stable security definer set search_path = ''
as $$ select app.has_company_role(p_company, array['owner', 'staff', 'driver', 'attendant']) $$;

create or replace function app.is_company_guardian(p_company uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.guardians g where g.company_id = p_company and g.user_id = auth.uid())
$$;

create or replace function app.is_guardian_of(p_student uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.student_guardians sg
      join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
     where sg.student_id = p_student and g.user_id = auth.uid())
$$;

-- Crew (driver or attendant) of this trip, trip is today (Riyadh), and still an active crew member.
create or replace function app.is_trip_crew_today(p_trip uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.trips t
     where t.id = p_trip
       and t.service_date = app.today_riyadh()
       and auth.uid() in (t.driver_user_id, t.attendant_user_id)
       and app.has_company_role(t.company_id, array['driver', 'attendant', 'owner', 'staff']))
$$;

create or replace function app.can_see_conversation(p_conversation uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.conversations c
      left join public.guardians g on g.id = c.guardian_id and g.company_id = c.company_id
     where c.id = p_conversation
       and (g.user_id = auth.uid() or app.is_company_manager(c.company_id)))
$$;

create or replace function app.is_my_guardian_row(p_guardian uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.guardians g where g.id = p_guardian and g.user_id = auth.uid())
$$;

-- ------------------------------------------------------------ enable RLS -------
do $$
declare
  t text;
begin
  foreach t in array array[
    'plans', 'companies', 'company_subscriptions', 'platform_invoices', 'platform_admins',
    'memberships', 'guardians', 'schools', 'students', 'student_guardians', 'consents',
    'authorized_receivers', 'buses', 'routes', 'route_stops', 'route_students', 'holidays',
    'trips', 'trip_students', 'trip_events', 'bus_positions', 'absences', 'notifications',
    'alerts', 'announcements', 'conversations', 'messages', 'fee_invoices', 'payments',
    'medical_access_log', 'audit_log', 'profiles', 'user_consents', 'student_invites']
  loop
    execute pg_catalog.format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- ------------------------------------------------------------ policies ---------
-- Platform
create policy plans_read on public.plans for select to authenticated
  using (is_active or app.is_platform_admin());

create policy companies_read on public.companies for select to authenticated
  using (app.is_platform_admin() or app.is_company_member(id) or app.is_company_guardian(id));

create policy subscriptions_read on public.company_subscriptions for select to authenticated
  using (app.is_platform_admin() or app.is_company_owner(company_id));

create policy platform_invoices_read on public.platform_invoices for select to authenticated
  using (app.is_platform_admin() or app.is_company_owner(company_id));

create policy platform_admins_self on public.platform_admins for select to authenticated
  using (user_id = (select auth.uid()));

-- People
create policy memberships_read on public.memberships for select to authenticated
  using (user_id = (select auth.uid()) or app.is_company_manager(company_id));

create policy guardians_read on public.guardians for select to authenticated
  using (user_id = (select auth.uid()) or app.is_company_manager(company_id));

-- Children (crew get rosters through definer functions, not table reads)
create policy schools_read on public.schools for select to authenticated
  using (app.is_company_member(company_id) or app.is_company_guardian(company_id));

create policy students_read on public.students for select to authenticated
  using (app.is_guardian_of(id) or app.is_company_manager(company_id));

create policy student_guardians_read on public.student_guardians for select to authenticated
  using (app.is_my_guardian_row(guardian_id) or app.is_company_manager(company_id));

create policy consents_read on public.consents for select to authenticated
  using (app.is_my_guardian_row(guardian_id) or app.is_company_manager(company_id));

create policy receivers_read on public.authorized_receivers for select to authenticated
  using (app.is_guardian_of(student_id) or app.is_company_manager(company_id));

-- invite codes: only the company (code itself is never stored, only its hash)
create policy student_invites_read on public.student_invites for select to authenticated
  using (app.is_company_manager(company_id));

-- user level: own rows only
create policy profiles_own on public.profiles for select to authenticated
  using (user_id = (select auth.uid()));

create policy user_consents_own on public.user_consents for select to authenticated
  using (user_id = (select auth.uid()));

-- Operations
create policy buses_read on public.buses for select to authenticated
  using (app.is_company_member(company_id));

create policy routes_read on public.routes for select to authenticated
  using (app.is_company_member(company_id));

create policy route_stops_read on public.route_stops for select to authenticated
  using (app.is_company_manager(company_id));

create policy route_students_read on public.route_students for select to authenticated
  using (app.is_company_manager(company_id));

create policy holidays_read on public.holidays for select to authenticated
  using (app.is_company_member(company_id) or app.is_company_guardian(company_id));

create policy trips_read on public.trips for select to authenticated
  using (app.is_company_manager(company_id) or app.is_trip_crew_today(id));

create policy trip_students_read on public.trip_students for select to authenticated
  using (app.is_company_manager(company_id) or app.is_trip_crew_today(trip_id) or app.is_guardian_of(student_id));

create policy trip_events_read on public.trip_events for select to authenticated
  using (app.is_company_manager(company_id));

-- Parents never read positions directly (only via public.track_child()).
create policy bus_positions_read on public.bus_positions for select to authenticated
  using (app.is_company_manager(company_id) or app.is_trip_crew_today(trip_id));

create policy absences_read on public.absences for select to authenticated
  using (app.is_guardian_of(student_id) or app.is_company_manager(company_id));

-- Communication
create policy notifications_own on public.notifications for select to authenticated
  using (user_id = (select auth.uid()));

create policy alerts_read on public.alerts for select to authenticated
  using (app.is_company_manager(company_id) or (trip_id is not null and app.is_trip_crew_today(trip_id)));

create policy announcements_read on public.announcements for select to authenticated
  using (app.is_company_member(company_id) or app.is_company_guardian(company_id));

create policy conversations_read on public.conversations for select to authenticated
  using (app.is_my_guardian_row(guardian_id) or app.is_company_manager(company_id));

create policy messages_read on public.messages for select to authenticated
  using (app.can_see_conversation(conversation_id));

-- Money
create policy fee_invoices_read on public.fee_invoices for select to authenticated
  using (app.is_my_guardian_row(guardian_id) or app.is_company_manager(company_id));

create policy payments_read on public.payments for select to authenticated
  using (app.is_my_guardian_row(guardian_id) or app.is_company_manager(company_id));

-- Logs: company owner only (platform owner gets companies/plans/subscriptions/invoices, not child data)
create policy medical_access_log_read on public.medical_access_log for select to authenticated
  using (app.is_company_owner(company_id));

create policy audit_log_read on public.audit_log for select to authenticated
  using ((company_id is not null and app.is_company_owner(company_id))
         or (company_id is null and app.is_platform_admin()));
