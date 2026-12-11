-- =====================================================================
-- 018 — Expense claims. An employee claims what a meeting or site visit
-- cost, with the bills. Their manager approves (all or part) or declines
-- on the description; finance or an admin marks it paid.
-- =====================================================================

CREATE TABLE expense_claims (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  spent_on        date NOT NULL,
  category        text NOT NULL CHECK (category IN
                    ('travel','fuel','food','client_meeting','parking_tolls','phone_internet','site_material','stay','other')),
  amount          numeric(12,2) NOT NULL CHECK (amount > 0 AND amount <= 1000000),
  description     text NOT NULL CHECK (length(description) BETWEEN 3 AND 1000),
  lead_id         uuid REFERENCES leads(id) ON DELETE SET NULL,     -- which client it was for, if any
  distance_km     numeric(7,1) CHECK (distance_km IS NULL OR distance_km BETWEEN 0 AND 5000),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','paid')),
  approved_amount numeric(12,2) CHECK (approved_amount IS NULL OR (approved_amount >= 0 AND approved_amount <= amount)),
  decided_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at      timestamptz,
  decision_note   text,
  paid_on         date,
  paid_via        text CHECK (paid_via IS NULL OR paid_via IN ('bank','upi','cash','salary','cheque','other')),
  paid_ref        text,
  paid_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (status NOT IN ('approved','paid') OR approved_amount IS NOT NULL),
  CHECK (status <> 'paid' OR paid_on IS NOT NULL)
);
CREATE INDEX ix_expense_user ON expense_claims (tenant_id, user_id, spent_on DESC);
CREATE INDEX ix_expense_status ON expense_claims (tenant_id, status, spent_on DESC);

CREATE TABLE expense_bills (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  claim_id   uuid NOT NULL REFERENCES expense_claims(id) ON DELETE CASCADE,
  file_key   text NOT NULL,
  mime       text NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
  size_bytes integer NOT NULL,
  name       text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_expense_bills ON expense_bills (claim_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['expense_claims','expense_bills'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON expense_claims, expense_bills TO hxg_app;
