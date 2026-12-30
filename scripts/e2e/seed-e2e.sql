-- DEV ONLY (e2e harness): applied after scripts/seed-demo.sql by scripts/e2e/stack.mjs.
-- Adds what the full-stack scenarios need on top of the demo data. Made-up people only.
--   staff A  +966500000111   staff B  +966500000211
--   parent B2 +966500000205 (أم ريم) with child ريم on route B1
--   today's trips scheduled 45 minutes from now: the driver may start them (opens 60 min before)
--   and a parent may still report an absence (closes 30 min before).

insert into auth.users(id, phone) values
  ('a1000000-0000-4000-8000-000000000002', '966500000111'),
  ('b1000000-0000-4000-8000-000000000002', '966500000211'),
  ('b4000000-0000-4000-8000-000000000002', '966500000205');

insert into public.memberships(company_id, user_id, role, full_name, phone) values
  ('a0000000-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000002', 'staff', 'منى الإدارية', '+966500000111'),
  ('b0000000-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000002', 'staff', 'سعد الإداري', '+966500000211');

insert into public.guardians(id, company_id, user_id, full_name, phone) values
  ('b6000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'b4000000-0000-4000-8000-000000000002', 'أم ريم', '+966500000205');

insert into public.students(id, company_id, full_name, grade, school_id, home_stop_label, board_code, status) values
  ('b5000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'ريم', 'الرابع',
   'b7000000-0000-4000-8000-000000000001', 'عند الصيدلية', '200002', 'active');

insert into public.student_guardians(company_id, student_id, guardian_id, relation) values
  ('b0000000-0000-4000-8000-000000000001', 'b5000000-0000-4000-8000-000000000002', 'b6000000-0000-4000-8000-000000000002', 'mother');

insert into public.consents(company_id, student_id, guardian_id, purpose, policy_version)
select 'b0000000-0000-4000-8000-000000000001', 'b5000000-0000-4000-8000-000000000002', 'b6000000-0000-4000-8000-000000000002', p, 'v1'
  from unnest(array['transport', 'location_sharing', 'notifications']) p;

insert into public.profiles(user_id, full_name) values ('b4000000-0000-4000-8000-000000000002', 'أم ريم');
insert into public.user_consents(user_id, purpose, policy_version)
select 'b4000000-0000-4000-8000-000000000002', p, 'v1' from unnest(array['transport', 'location_sharing', 'notifications']) p;

insert into public.route_students(company_id, route_id, student_id, stop_id) values
  ('b0000000-0000-4000-8000-000000000001', 'ba000000-0000-4000-8000-000000000001', 'b5000000-0000-4000-8000-000000000002',
   'bb000000-0000-4000-8000-000000000001');

-- the new child on today's B trips (generate_trips already ran in seed-demo.sql)
insert into public.trip_students(company_id, trip_id, student_id, stop_id, status)
select t.company_id, t.id, 'b5000000-0000-4000-8000-000000000002', 'bb000000-0000-4000-8000-000000000001', 'expected'
  from public.trips t
 where t.route_id = 'ba000000-0000-4000-8000-000000000001' and t.service_date = app.today_riyadh();

-- every trip today: scheduled 45 minutes from now (to_home 5 minutes later)
update public.trips
   set scheduled_at = pg_catalog.now() + case direction when 'to_school' then interval '45 minutes' else interval '50 minutes' end
 where service_date = app.today_riyadh();
