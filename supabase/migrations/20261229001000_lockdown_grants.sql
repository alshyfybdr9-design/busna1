-- 1000 lockdown: remove every default grant, then grant exactly what the app needs.
-- Any future migration that adds a table or RPC must add its grant here (new file) explicitly.

-- ------------------------------------------------------------------ revoke ---
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
revoke all on all tables    in schema app    from public, anon, authenticated;
revoke all on all functions in schema app    from public, anon, authenticated;

-- ------------------------------------------------- authenticated: table reads ---
-- SELECT only; RLS policies (0600) decide which rows. No INSERT/UPDATE/DELETE anywhere.
grant select on
  public.plans, public.companies, public.company_subscriptions, public.platform_invoices, public.platform_admins,
  public.memberships, public.guardians, public.schools, public.student_guardians, public.consents,
  public.authorized_receivers, public.buses, public.routes, public.route_stops, public.route_students,
  public.holidays, public.trips, public.trip_students, public.trip_events, public.bus_positions,
  public.absences, public.notifications, public.alerts, public.announcements, public.conversations,
  public.messages, public.fee_invoices, public.payments, public.medical_access_log, public.audit_log,
  public.profiles, public.user_consents
to authenticated;

-- invites: never the hash
grant select (id, company_id, student_id, phone, expires_at, created_by, created_at, used_at, used_by, revoked_at)
  on public.student_invites to authenticated;

-- students: every column EXCEPT medical_notes_enc
grant select (id, company_id, full_name, grade, school_id, home_stop_label, home_lat, home_lng,
              board_code, status, created_by, created_at, updated_at)
  on public.students to authenticated;

-- ------------------------------------------- authenticated: RLS policy helpers ---
-- (schema app is not exposed by the API; these only answer questions about auth.uid())
grant execute on function
  app.is_platform_admin(),
  app.has_company_role(uuid, text[]),
  app.is_company_manager(uuid),
  app.is_company_owner(uuid),
  app.is_company_member(uuid),
  app.is_company_guardian(uuid),
  app.is_guardian_of(uuid),
  app.is_trip_crew_today(uuid),
  app.can_see_conversation(uuid),
  app.is_my_guardian_row(uuid)
to authenticated;

-- ------------------------------------------------------ authenticated: RPCs ---
grant execute on function
  -- session / parent
  public.my_session(),
  public.set_my_profile(text),
  public.accept_policy(text[], text),
  public.preview_invite(text),
  public.claim_invite(text, text),
  public.my_children(),
  public.set_medical_consent(uuid, boolean),
  public.add_authorized_receiver(uuid, text, text, text),
  public.remove_authorized_receiver(uuid),
  public.report_absence(uuid, date, text, text),
  public.cancel_absence(uuid),
  public.child_history(uuid, integer),
  public.track_child(uuid),
  -- crew
  public.my_trips_today(),
  public.trip_roster(uuid),
  public.start_trip(uuid, uuid),
  public.record_board(uuid, uuid, text, uuid),
  public.record_drop(uuid, uuid, uuid, uuid, uuid),
  public.report_handover_problem(uuid, uuid, text, uuid),
  public.mark_not_boarded(uuid, uuid, uuid),
  public.end_trip(uuid, uuid),
  public.raise_emergency(uuid, text, double precision, double precision, uuid),
  public.push_position(uuid, double precision, double precision, real, real, real, timestamptz),
  public.sync_trip_events(jsonb),
  public.student_medical(uuid),
  -- company
  public.create_day_trips(uuid, date),
  public.create_invite(uuid, text),
  public.revoke_invite(uuid),
  public.set_student_medical_note(uuid, text),
  public.approve_student(uuid),
  public.ack_alert(uuid),
  public.mark_notifications_read(uuid[])
to authenticated;

-- anon: nothing (docs/security.md §3.10 allowlist is empty).

-- -------------------------------------------------------------- service_role ---
-- Server-side only (edge functions: Tap verification, push). Bypasses RLS.
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
grant execute on function app.random_code(integer, text) to service_role;
