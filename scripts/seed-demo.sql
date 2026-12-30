-- LOCAL DEMO DATA ONLY. Every name, phone and place here is made up.
-- Loaded by `npm run db:reset` (scripts/db-reset.sh --seed). Never run on a real project.
-- Fixed UUIDs so tests can refer to them (see tests/db/helpers.mjs).
--
-- Phones (Supabase stores them without '+'):
--   966500000001 platform admin
--   Company A: 101 owner, 102 driver, 103 driver 2, 104 attendant, 105 parent 1, 106 parent 2,
--              107 new parent (not linked yet; invite code 12345678 for عمر)
--   Company B: 201 owner, 202 driver, 203 attendant, 204 parent

insert into auth.users(id, phone) values
  ('f0000000-0000-4000-8000-000000000001', '966500000001'),
  ('a1000000-0000-4000-8000-000000000001', '966500000101'),
  ('a2000000-0000-4000-8000-000000000001', '966500000102'),
  ('a2000000-0000-4000-8000-000000000002', '966500000103'),
  ('a3000000-0000-4000-8000-000000000001', '966500000104'),
  ('a4000000-0000-4000-8000-000000000001', '966500000105'),
  ('a4000000-0000-4000-8000-000000000002', '966500000106'),
  ('a4000000-0000-4000-8000-000000000003', '966500000107'),
  ('b1000000-0000-4000-8000-000000000001', '966500000201'),
  ('b2000000-0000-4000-8000-000000000001', '966500000202'),
  ('b3000000-0000-4000-8000-000000000001', '966500000203'),
  ('b4000000-0000-4000-8000-000000000001', '966500000204');

insert into public.platform_admins(user_id) values ('f0000000-0000-4000-8000-000000000001');

insert into public.plans(id, name, price_month_halalas, price_term_halalas, max_students, max_buses, features) values
  ('f1000000-0000-4000-8000-000000000001', 'الباقة الأساسية', 50000, 135000, 300, 10, '{"payments": true, "messages": true}'),
  ('f1000000-0000-4000-8000-000000000002', 'الباقة المبدئية', 20000, null, 60, 3, '{"payments": false, "messages": true}');

insert into public.companies(id, name, phone, city) values
  ('a0000000-0000-4000-8000-000000000001', 'نقل الواحة (تجريبي)',   '+966500000101', 'الرياض'),
  ('b0000000-0000-4000-8000-000000000001', 'مسارات الشمال (تجريبي)', '+966500000201', 'الرياض');

-- A: paid until the end of next month; B: on a 14-day trial (11 days left)
insert into public.company_subscriptions(id, company_id, plan_id, starts_on, billing_period, trial_ends_on, paid_until) values
  ('f2000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001',
   app.today_riyadh() - 60, 'month', null, app.today_riyadh() + 20),
  ('f2000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001',
   app.today_riyadh() - 3, 'month', app.today_riyadh() + 11, null);

-- the platform's Tap account runs in TEST mode locally (Vault tap_secret_platform below is a local fake)
insert into public.app_settings(key, value) values ('platform_tap_live_mode', 'false'),
  -- platform support contact shown to company owners (made-up values)
  ('platform_support_phone', '"+966500000009"'), ('platform_support_email', '"support@busna.example"'),
  ('platform_support_whatsapp', '"https://wa.me/966500000009"');

insert into public.memberships(company_id, user_id, role, full_name, phone) values
  ('a0000000-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000001', 'owner',     'فهد التجريبي',   '+966500000101'),
  ('a0000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000001', 'driver',    'سالم السائق',    '+966500000102'),
  ('a0000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000002', 'driver',    'ماجد السائق',    '+966500000103'),
  ('a0000000-0000-4000-8000-000000000001', 'a3000000-0000-4000-8000-000000000001', 'attendant', 'نورة المرافقة',  '+966500000104'),
  ('b0000000-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000001', 'owner',     'عبدالله التجريبي', '+966500000201'),
  ('b0000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001', 'driver',    'ناصر السائق',    '+966500000202'),
  ('b0000000-0000-4000-8000-000000000001', 'b3000000-0000-4000-8000-000000000001', 'attendant', 'هند المرافقة',   '+966500000203');

insert into public.guardians(id, company_id, user_id, full_name, phone) values
  ('a6000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'a4000000-0000-4000-8000-000000000001', 'أبو سارة', '+966500000105'),
  ('a6000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'a4000000-0000-4000-8000-000000000002', 'أم لينا',  '+966500000106'),
  ('b6000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'b4000000-0000-4000-8000-000000000001', 'أبو يوسف', '+966500000204');

insert into public.schools(id, company_id, name, lat, lng) values
  ('a7000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'مدرسة الربيع (تجريبية)', 24.7136, 46.6753),
  ('b7000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'مدرسة الندى (تجريبية)',  24.8000, 46.6500);

insert into public.students(id, company_id, full_name, grade, school_id, home_stop_label, board_code, medical_notes_enc, status) values
  ('a5000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'سارة', 'الثالث', 'a7000000-0000-4000-8000-000000000001', 'عند المسجد', '100001',
   app.encrypt_medical('حساسية من الفول السوداني (بيانات تجريبية)'), 'active'),
  ('a5000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'عمر',  'الأول',  'a7000000-0000-4000-8000-000000000001', 'عند المسجد', '100002', null, 'active'),
  ('a5000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', 'لينا', 'الخامس', 'a7000000-0000-4000-8000-000000000001', 'بجانب الحديقة', '100003',
   app.encrypt_medical('ربو خفيف، معها بخاخ (بيانات تجريبية)'), 'active'),
  ('b5000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'يوسف', 'الثاني', 'b7000000-0000-4000-8000-000000000001', 'أمام البيت', '200001',
   app.encrypt_medical('سكري نوع أول (بيانات تجريبية)'), 'active');

insert into public.student_guardians(company_id, student_id, guardian_id, relation) values
  ('a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001', 'father'),
  ('a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000002', 'a6000000-0000-4000-8000-000000000001', 'father'),
  ('a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000003', 'a6000000-0000-4000-8000-000000000002', 'mother'),
  ('b0000000-0000-4000-8000-000000000001', 'b5000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-000000000001', 'father');

insert into public.consents(company_id, student_id, guardian_id, purpose, policy_version)
select sg.company_id, sg.student_id, sg.guardian_id, p, 'v1'
  from public.student_guardians sg, unnest(array['transport', 'location_sharing', 'notifications']) p;
-- medical_note consent only where a note exists
insert into public.consents(company_id, student_id, guardian_id, purpose, policy_version)
select sg.company_id, sg.student_id, sg.guardian_id, 'medical_note', 'v1'
  from public.student_guardians sg join public.students s on s.id = sg.student_id
 where s.medical_notes_enc is not null;

insert into public.profiles(user_id, full_name)
select g.user_id, g.full_name from public.guardians g;
insert into public.user_consents(user_id, purpose, policy_version)
select g.user_id, p, 'v1' from public.guardians g, unnest(array['transport', 'location_sharing', 'notifications']) p;

-- guardians can always receive their own child; the list below is the extra people a parent allowed
insert into public.authorized_receivers(id, company_id, student_id, full_name, relation, phone) values
  ('a8000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000001', 'خالد (تجريبي)', 'خال', '+966500000199'),
  ('a8000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000003', 'هيا (تجريبي)', 'جدة', null);

-- demo invite: phone 0500000107 can link عمر with code 12345678 (second guardian)
insert into public.student_invites(company_id, student_id, phone, code_hash, expires_at, created_by) values
  ('a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000002', '+966500000107',
   app.hash_invite_code('12345678'), now() + interval '7 days', 'a1000000-0000-4000-8000-000000000001');

insert into public.buses(id, company_id, plate_number, label, capacity) values
  ('a9000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'ر ي ض 1001', 'باص 1', 24),
  ('a9000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'ر ي ض 1002', 'باص 2', 24),
  ('b9000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'ش م ل 2001', 'باص 1', 30);

insert into public.routes(id, company_id, name, school_id, bus_id, default_driver_id, default_attendant_id) values
  ('aa000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'مسار حي الورود', 'a7000000-0000-4000-8000-000000000001',
   'a9000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000001', 'a3000000-0000-4000-8000-000000000001'),
  ('aa000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'مسار حي الياسمين', 'a7000000-0000-4000-8000-000000000001',
   'a9000000-0000-4000-8000-000000000002', 'a2000000-0000-4000-8000-000000000002', null),
  ('ba000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'مسار حي النرجس', 'b7000000-0000-4000-8000-000000000001',
   'b9000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001', 'b3000000-0000-4000-8000-000000000001');

insert into public.route_stops(id, company_id, route_id, seq, name, lat, lng) values
  ('ab000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000001', 1, 'محطة المسجد',  24.7300, 46.6900),
  ('ab000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000001', 2, 'محطة السوق',   24.7250, 46.6850),
  ('ab000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000002', 1, 'محطة الحديقة', 24.7000, 46.6600),
  ('bb000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'ba000000-0000-4000-8000-000000000001', 1, 'محطة النرجس',  24.8300, 46.6400);

insert into public.route_students(company_id, route_id, student_id, stop_id) values
  ('a0000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000001', 'ab000000-0000-4000-8000-000000000001'),
  ('a0000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000002', 'ab000000-0000-4000-8000-000000000002'),
  ('a0000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000002', 'a5000000-0000-4000-8000-000000000003', 'ab000000-0000-4000-8000-000000000003'),
  ('b0000000-0000-4000-8000-000000000001', 'ba000000-0000-4000-8000-000000000001', 'b5000000-0000-4000-8000-000000000001', 'bb000000-0000-4000-8000-000000000001');

insert into public.holidays(company_id, starts_on, ends_on, title) values
  ('a0000000-0000-4000-8000-000000000001', app.today_riyadh() + 40, app.today_riyadh() + 49, 'إجازة منتصف الفصل (تجريبي)');

insert into public.announcements(company_id, title, body, created_by) values
  ('a0000000-0000-4000-8000-000000000001', 'تنبيه تجريبي', 'هذا إعلان تجريبي للعرض فقط.', 'a1000000-0000-4000-8000-000000000001');

-- trips for today (Riyadh), both directions, every route — weekend included so the demo always has data
do $$
begin
  perform app.generate_trips('a0000000-0000-4000-8000-000000000001', app.today_riyadh(), true);
  perform app.generate_trips('b0000000-0000-4000-8000-000000000001', app.today_riyadh(), true);
end $$;

-- ------------------------------------------------------------------ stage 4: fees (made up)
-- Company A: a monthly fee for everyone and a term fee for one route. December: سارة paid (a local
-- fake charge id, no real Tap), عمر overdue. January: due for the three children. Company B: one due.
insert into public.fee_plans(id, company_id, name, school_id, route_id, period, amount_halalas) values
  ('ac000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'رسوم النقل الشهرية', null, null, 'month', 35000),
  ('ac000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'رسوم الفصل - مسار حي الياسمين', null,
   'aa000000-0000-4000-8000-000000000002', 'term', 120000),
  ('bc000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'رسوم النقل', null, null, 'month', 30000);

insert into public.fee_invoices(id, company_id, student_id, title, amount_halalas, subtotal_halalas, plan_id, period, due_on, created_at) values
  ('ad000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000001',
   'رسوم النقل الشهرية', 35000, 35000, 'ac000000-0000-4000-8000-000000000001', 'ديسمبر 2026', app.today_riyadh() - 20, now() - interval '30 days'),
  ('ad000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000002',
   'رسوم النقل الشهرية', 35000, 35000, 'ac000000-0000-4000-8000-000000000001', 'ديسمبر 2026', app.today_riyadh() - 20, now() - interval '30 days'),
  ('ad000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000001',
   'رسوم النقل الشهرية', 35000, 35000, 'ac000000-0000-4000-8000-000000000001', 'يناير 2027', app.today_riyadh() + 10, now() - interval '1 day'),
  ('ad000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000002',
   'رسوم النقل الشهرية', 35000, 35000, 'ac000000-0000-4000-8000-000000000001', 'يناير 2027', app.today_riyadh() + 10, now() - interval '1 day'),
  ('ad000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000003',
   'رسوم النقل الشهرية', 35000, 35000, 'ac000000-0000-4000-8000-000000000001', 'يناير 2027', app.today_riyadh() + 10, now() - interval '1 day'),
  ('bd000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'b5000000-0000-4000-8000-000000000001',
   'رسوم النقل', 30000, 30000, 'bc000000-0000-4000-8000-000000000001', 'يناير 2027', app.today_riyadh() + 10, now() - interval '1 day');

insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, tap_charge_id, tap_reference, tap_status, status, verified_at)
values ('a0000000-0000-4000-8000-000000000001', 'ad000000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001',
        35000, 'chg_LOCALSEED0001', 'LOCAL-0001', 'CAPTURED', 'captured', now() - interval '25 days');
update public.fee_invoices set status = 'paid', paid_at = now() - interval '25 days'
 where id = 'ad000000-0000-4000-8000-000000000001';

-- Local companies take Tap TEST charges (production companies default to live mode, P4-6).
update public.companies set tap_live_mode = false
 where id in ('a0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001');

-- Each company's own Tap key lives in Vault as tap_secret_<company_id>. LOCAL FAKE values only: the
-- local tests talk to a mock Tap server, never to Tap.
insert into vault.secrets(name, secret, description) values
  ('tap_secret_a0000000-0000-4000-8000-000000000001', 'local-fake-tap-key-company-a', 'LOCAL DEV ONLY, not a Tap key'),
  ('tap_secret_b0000000-0000-4000-8000-000000000001', 'local-fake-tap-key-company-b', 'LOCAL DEV ONLY, not a Tap key'),
  ('tap_secret_platform', 'local-fake-tap-key-platform', 'LOCAL DEV ONLY, not a Tap key')
on conflict (name) do nothing;

-- Stage 6: platform invoices of company A (last period paid, next period due).
insert into public.platform_invoices(id, company_id, subscription_id, amount_halalas, status, period_start, period_end,
                                     plan_id, plan_name, billing_period, due_on, paid_at) values
  ('f3000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000001',
   50000, 'paid', app.today_riyadh() - 11, app.today_riyadh() + 20, 'f1000000-0000-4000-8000-000000000001', 'الباقة الأساسية',
   'month', app.today_riyadh() - 4, now() - interval '12 days'),
  ('f3000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000001',
   50000, 'due', app.today_riyadh() + 21, app.today_riyadh() + 50, 'f1000000-0000-4000-8000-000000000001', 'الباقة الأساسية',
   'month', app.today_riyadh() + 5, null);

-- Stage 5: one conversation (أبو سارة ↔ company A). The last company message is unread.
insert into public.conversations(id, company_id, guardian_id, last_message_at) values
  ('ae000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001',
   now() - interval '50 minutes');
insert into public.messages(company_id, conversation_id, sender_user_id, sender_side, body, student_id, created_at, read_at) values
  ('a0000000-0000-4000-8000-000000000001', 'ae000000-0000-4000-8000-000000000001', 'a4000000-0000-4000-8000-000000000001', 'parent',
   'السلام عليكم، عمر عنده موعد بكرة، بنوصله الصبح بنفسنا.', 'a5000000-0000-4000-8000-000000000002',
   now() - interval '2 hours', now() - interval '1 hour'),
  ('a0000000-0000-4000-8000-000000000001', 'ae000000-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000001', 'company',
   'وعليكم السلام، تمام. سجّل غياب الصباح من التطبيق عشان السائق ما ينتظر.', null,
   now() - interval '50 minutes', null);

-- ------------------------------------------------------- stage 8: per-child subscriptions (made up)
-- سارة active for 20 more days, عمر never subscribed (red «تجديد الاشتراك»), لينا active, يوسف ended yesterday.
-- A term package for everyone in company A, so the packages sheet offers a choice.
insert into public.fee_plans(id, company_id, name, school_id, route_id, period, amount_halalas) values
  ('ac000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', 'باقة الفصل الدراسي', null, null, 'term', 95000);
update public.students set paid_until = app.today_riyadh() + 20 where id = 'a5000000-0000-4000-8000-000000000001';
update public.students set paid_until = app.today_riyadh() + 40 where id = 'a5000000-0000-4000-8000-000000000003';
update public.students set paid_until = app.today_riyadh() - 1 where id = 'b5000000-0000-4000-8000-000000000001';
update public.companies set student_cap = 50 where id = 'a0000000-0000-4000-8000-000000000001';
