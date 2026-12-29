-- 0400 transport: buses, routes, stops, enrolment, calendar, trips, boarding records,
-- offline event log, bus positions, absences.

create table public.buses (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies(id) on delete cascade,
  plate_number text not null check (char_length(plate_number) between 2 and 20),
  label        text check (char_length(label) <= 40),
  capacity     integer check (capacity between 1 and 100),
  is_active    boolean not null default true,
  created_at   timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, plate_number)
);

create table public.routes (
  id                   uuid primary key default gen_random_uuid(),
  company_id           uuid not null references public.companies(id) on delete cascade,
  name                 text not null check (char_length(name) between 2 and 80),
  school_id            uuid not null,
  bus_id               uuid,
  default_driver_id    uuid references auth.users(id) on delete set null,
  default_attendant_id uuid references auth.users(id) on delete set null,
  is_active            boolean not null default true,
  created_at           timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, school_id) references public.schools(company_id, id),
  foreign key (company_id, bus_id)    references public.buses(company_id, id)
);

create table public.route_stops (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  route_id   uuid not null,
  seq        integer not null check (seq between 1 and 200),
  name       text not null check (char_length(name) between 1 and 80),
  lat        double precision check (lat between -90 and 90),
  lng        double precision check (lng between -180 and 180),
  unique (route_id, seq),
  unique (company_id, id),
  unique (route_id, id),
  foreign key (company_id, route_id) references public.routes(company_id, id) on delete cascade
);

create table public.route_students (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  route_id   uuid not null,
  student_id uuid not null,
  stop_id    uuid not null,
  direction  text not null default 'both' check (direction in ('both', 'to_school', 'to_home')),
  created_at timestamptz not null default now(),
  unique (route_id, student_id),
  foreign key (company_id, route_id)   references public.routes(company_id, id) on delete cascade,
  foreign key (company_id, student_id) references public.students(company_id, id) on delete cascade,
  foreign key (route_id, stop_id)      references public.route_stops(route_id, id)
);
create index route_students_student_idx on public.route_students(student_id);

create table public.holidays (
  id         uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  starts_on  date not null,
  ends_on    date not null,
  title      text not null check (char_length(title) between 1 and 80),
  created_at timestamptz not null default now(),
  check (ends_on >= starts_on)
);
create index holidays_company_idx on public.holidays(company_id, starts_on);

-- One trip = one route, one day, one direction.
-- planned -> in_progress -> completed. in_progress -> blocked when end was refused
-- because a child is still on board; blocked still counts as running.
create table public.trips (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null,
  route_id          uuid not null,
  bus_id            uuid,
  driver_user_id    uuid references auth.users(id) on delete set null,
  attendant_user_id uuid references auth.users(id) on delete set null,
  service_date      date not null,
  direction         text not null check (direction in ('to_school', 'to_home')),
  status            text not null default 'planned' check (status in ('planned', 'in_progress', 'blocked', 'completed')),
  started_at        timestamptz,
  ended_at          timestamptz,
  blocked_reason    text check (blocked_reason in ('child_onboard')),
  created_at        timestamptz not null default now(),
  unique (route_id, service_date, direction),
  unique (company_id, id),
  foreign key (company_id, route_id) references public.routes(company_id, id),
  foreign key (company_id, bus_id)   references public.buses(company_id, id)
);
create index trips_driver_day_idx    on public.trips(driver_user_id, service_date);
create index trips_attendant_day_idx on public.trips(attendant_user_id, service_date);
create index trips_company_day_idx   on public.trips(company_id, service_date);

-- Current state of each child on a trip. History of changes is in trip_events (append-only).
create table public.trip_students (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null,
  trip_id               uuid not null,
  student_id            uuid not null,
  stop_id               uuid,
  status                text not null default 'expected'
                        check (status in ('expected', 'boarded', 'dropped', 'no_show', 'absent')),
  boarded_at            timestamptz,
  boarded_by            uuid references auth.users(id) on delete set null,
  board_method          text check (board_method in ('code', 'manual')),
  dropped_at            timestamptz,
  dropped_by            uuid references auth.users(id) on delete set null,
  drop_method           text check (drop_method in ('code', 'manual')),
  -- way home: handed to a linked guardian («ولي الأمر بنفسه») OR an authorized receiver (exactly one)
  handed_to_guardian_id uuid,
  handed_to_receiver_id uuid,
  handed_to_name        text check (char_length(handed_to_name) <= 80),   -- snapshot of the name at handover
  handed_to_relation    text check (char_length(handed_to_relation) <= 30),
  handed_at             timestamptz,
  updated_at            timestamptz not null default now(),
  unique (trip_id, student_id),
  unique (company_id, id),
  foreign key (company_id, trip_id)    references public.trips(company_id, id) on delete cascade,
  foreign key (company_id, student_id) references public.students(company_id, id),
  foreign key (company_id, stop_id)    references public.route_stops(company_id, id),
  foreign key (company_id, handed_to_receiver_id) references public.authorized_receivers(company_id, id),
  foreign key (company_id, handed_to_guardian_id) references public.guardians(company_id, id),
  check (num_nulls(handed_to_guardian_id, handed_to_receiver_id) >= 1),
  check (status <> 'boarded' or boarded_at is not null),
  check (status <> 'dropped' or (boarded_at is not null and dropped_at is not null))
);
create index trip_students_student_idx on public.trip_students(student_id);

-- Append-only log of crew actions (online or synced from offline). client_event_id makes replay idempotent.
create table public.trip_events (
  id              bigint generated always as identity primary key,
  company_id      uuid not null,
  trip_id         uuid not null,
  client_event_id uuid,
  kind            text not null check (kind in ('start', 'board', 'drop', 'not_boarded', 'handover_problem', 'end', 'emergency')),
  student_id      uuid,
  payload         jsonb not null default '{}'::jsonb,
  client_ts       timestamptz,
  server_ts       timestamptz not null default now(),
  actor_user_id   uuid references auth.users(id) on delete set null,
  result          jsonb not null,
  foreign key (company_id, trip_id) references public.trips(company_id, id) on delete cascade
);
create unique index trip_events_client_event_uq on public.trip_events(company_id, client_event_id) where client_event_id is not null;
create index trip_events_trip_idx on public.trip_events(trip_id, server_ts);

-- Latest bus position per trip + a short trail (max 20 points). Parents never read this table;
-- they get only the latest point through public.track_child().
create table public.bus_positions (
  trip_id     uuid primary key,
  company_id  uuid not null,
  lat         double precision not null check (lat between -90 and 90),
  lng         double precision not null check (lng between -180 and 180),
  speed_kmh   real check (speed_kmh between 0 and 250),
  heading     real check (heading >= 0 and heading < 360),
  accuracy_m  real check (accuracy_m >= 0),
  recorded_at timestamptz not null,
  updated_at  timestamptz not null default now(),
  trail       jsonb not null default '[]'::jsonb,
  foreign key (company_id, trip_id) references public.trips(company_id, id) on delete cascade
);

create table public.absences (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null,
  student_id  uuid not null,
  day         date not null,
  direction   text not null default 'both' check (direction in ('both', 'to_school', 'to_home')),
  reason      text check (char_length(reason) <= 200),
  reported_by uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  unique (student_id, day, direction),
  foreign key (company_id, student_id) references public.students(company_id, id) on delete cascade
);
create index absences_company_day_idx on public.absences(company_id, day);
