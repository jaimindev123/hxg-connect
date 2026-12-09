-- =====================================================================
-- 017 — Staying signed in, attendance (shifts, leave, holidays, custom
-- check-in types, pay) and one-click Facebook lead ads.
-- =====================================================================

-- ---------- Sessions ----------
-- Sign-ins on a phone, or with "Keep me signed in", last 30 days and renew
-- themselves while in use. Every sign-in carries this number; changing a
-- password bumps it, and every older sign-in stops working.
ALTER TABLE users ADD COLUMN session_version integer NOT NULL DEFAULT 0;

-- ---------- Attendance ----------
-- A shift is a working pattern: which weekdays, what hours. Every company
-- gets "General" by default; people can be put on a different one.
CREATE TABLE work_shifts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  is_default      boolean NOT NULL DEFAULT false,
  work_days       smallint[] NOT NULL DEFAULT '{1,2,3,4,5,6}',   -- ISO weekdays, 1 = Monday
  start_time      time NOT NULL DEFAULT '09:30',
  end_time        time NOT NULL DEFAULT '18:30',
  grace_min       smallint NOT NULL DEFAULT 15 CHECK (grace_min BETWEEN 0 AND 240),
  half_day_after_min smallint NOT NULL DEFAULT 120 CHECK (half_day_after_min BETWEEN 0 AND 720),  -- arriving this late = half day
  min_hours_full  numeric(4,2) NOT NULL DEFAULT 8 CHECK (min_hours_full BETWEEN 0 AND 24),
  min_hours_half  numeric(4,2) NOT NULL DEFAULT 4 CHECK (min_hours_half BETWEEN 0 AND 24),
  timezone        text NOT NULL DEFAULT 'Asia/Kolkata',
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_shift_default ON work_shifts (tenant_id) WHERE is_default;
CREATE UNIQUE INDEX ux_shift_name ON work_shifts (tenant_id, lower(name));

ALTER TABLE users
  ADD COLUMN shift_id  uuid REFERENCES work_shifts(id) ON DELETE SET NULL,   -- null = company default
  ADD COLUMN joined_on date;                                                 -- null = date the account was made

-- One row per company: how unmarked days count and how pay is worked out.
CREATE TABLE attendance_settings (
  tenant_id           uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  unmarked_day        text NOT NULL DEFAULT 'absent' CHECK (unmarked_day IN ('absent','paid_off','leave')),
  unmarked_leave_type uuid,                                  -- when unmarked_day = 'leave'
  late_marks_per_half_day smallint NOT NULL DEFAULT 3 CHECK (late_marks_per_half_day BETWEEN 0 AND 31),  -- 0 = lates never cost pay
  missing_day_end     text NOT NULL DEFAULT 'present' CHECK (missing_day_end IN ('present','half_day')),
  salary_basis        text NOT NULL DEFAULT 'calendar_days' CHECK (salary_basis IN ('calendar_days','working_days','fixed_30')),
  leave_year_start    smallint NOT NULL DEFAULT 1 CHECK (leave_year_start BETWEEN 1 AND 12),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE leave_types (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  paid         boolean NOT NULL DEFAULT true,
  quota_days   numeric(5,1) NOT NULL DEFAULT 0 CHECK (quota_days BETWEEN 0 AND 366),
  quota_period text NOT NULL DEFAULT 'year' CHECK (quota_period IN ('month','year','none')),   -- none = no limit
  active       boolean NOT NULL DEFAULT true,
  sort         smallint NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX ux_leave_type_name ON leave_types (tenant_id, lower(name));
ALTER TABLE attendance_settings ADD CONSTRAINT fk_unmarked_leave FOREIGN KEY (unmarked_leave_type) REFERENCES leave_types(id) ON DELETE SET NULL;

CREATE TABLE leave_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  leave_type_id uuid NOT NULL REFERENCES leave_types(id),
  from_date     date NOT NULL,
  to_date       date NOT NULL CHECK (to_date >= from_date AND to_date - from_date < 92),
  half_day      boolean NOT NULL DEFAULT false,
  reason        text,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  requested_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at    timestamptz,
  decision_note text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT half_day OR from_date = to_date)
);
CREATE INDEX ix_leave_user ON leave_requests (tenant_id, user_id, from_date);

CREATE TABLE holidays (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day       date NOT NULL,
  name      text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  UNIQUE (tenant_id, day)
);

-- Extra check-in types a company adds: "Commute to head office", "Bank", "Lunch".
CREATE TABLE checkin_kinds (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  note_hint  text,                                 -- what to write, shown as the note box's placeholder
  note_required boolean NOT NULL DEFAULT false,
  active     boolean NOT NULL DEFAULT true,
  sort       smallint NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX ux_kind_name ON checkin_kinds (tenant_id, lower(name)) WHERE active;

ALTER TABLE field_checkins DROP CONSTRAINT field_checkins_type_check;
ALTER TABLE field_checkins ADD CONSTRAINT field_checkins_type_check CHECK (type IN
  ('day_start','day_end','site_visit_in','site_visit_out','meeting','adhoc','custom'));
ALTER TABLE field_checkins
  ADD COLUMN kind_id   uuid REFERENCES checkin_kinds(id) ON DELETE SET NULL,
  ADD COLUMN kind_name text,                        -- kept even if the type is later removed
  ADD CONSTRAINT custom_has_kind CHECK (type <> 'custom' OR kind_name IS NOT NULL);

-- Pay is kept apart from users so lists of people never carry it.
CREATE TABLE staff_pay (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id        uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  monthly_salary numeric(12,2) NOT NULL CHECK (monthly_salary >= 0),
  updated_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------- Facebook lead ads, connected with one click ----------
-- A Page belongs to one workspace. Meta posts every lead for every Page to
-- one address; the Page id finds the workspace.
CREATE TABLE meta_pages (
  page_id      text PRIMARY KEY CHECK (page_id ~ '^\d{5,25}$'),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  page_name    text NOT NULL,
  token_enc    text NOT NULL,                       -- sealed Page token
  connected_by uuid REFERENCES users(id) ON DELETE SET NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  last_lead_at timestamptz,
  last_error   text
);
CREATE INDEX ix_meta_pages_tenant ON meta_pages (tenant_id);

-- The few minutes between "Continue with Facebook" and choosing Pages.
CREATE TABLE meta_connect (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_enc   text NOT NULL,                        -- sealed long-lived user token
  expires_at  timestamptz NOT NULL DEFAULT now() + interval '30 minutes'
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['work_shifts','attendance_settings','leave_types','leave_requests','holidays',
                           'checkin_kinds','staff_pay','meta_pages','meta_connect'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON work_shifts, attendance_settings, leave_types, leave_requests, holidays,
  checkin_kinds, staff_pay, meta_pages, meta_connect TO hxg_app;

-- Meta's webhook has no session: find the workspace (and token) by Page id.
CREATE FUNCTION meta_page_target(p_page text)
RETURNS TABLE (tenant_id uuid, token_enc text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT m.tenant_id, m.token_enc FROM meta_pages m WHERE m.page_id = p_page
$$;
-- Connecting a Page that another workspace already has must say so without
-- revealing which workspace.
CREATE FUNCTION meta_page_taken(p_page text, p_tenant uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM meta_pages WHERE page_id = p_page AND tenant_id <> p_tenant)
$$;
REVOKE ALL ON FUNCTION meta_page_target(text), meta_page_taken(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION meta_page_target(text), meta_page_taken(text, uuid) TO hxg_app;

-- Defaults (Mon-Sat 9:30-6:30, casual + sick + unpaid leave) are created by the
-- API the first time a workspace opens anything attendance-related.
