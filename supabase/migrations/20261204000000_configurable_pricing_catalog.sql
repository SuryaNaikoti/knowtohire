-- ====================================================================
-- KNOWTOHIRE — MIGRATION: CONFIGURABLE PRICING CATALOG & AUDIT TRAIL
-- Migration: 20261204000000_configurable_pricing_catalog.sql
-- ====================================================================

-- 1. Create pricing_catalog table
CREATE TABLE IF NOT EXISTS public.pricing_catalog (
  item_id TEXT PRIMARY KEY,
  item_type TEXT NOT NULL CHECK (item_type IN ('employer_subscription', 'template', 'knowledge_resource')),
  title TEXT NOT NULL,
  price_inr NUMERIC(10, 2) NOT NULL CHECK (price_inr >= 0),
  is_free BOOLEAN NOT NULL DEFAULT false,
  is_active BOOLEAN NOT NULL DEFAULT true,
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Create pricing_audit_logs table
CREATE TABLE IF NOT EXISTS public.pricing_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id TEXT NOT NULL REFERENCES public.pricing_catalog(item_id) ON DELETE CASCADE,
  previous_price_inr NUMERIC(10, 2) NOT NULL,
  new_price_inr NUMERIC(10, 2) NOT NULL,
  previous_is_free BOOLEAN NOT NULL,
  new_is_free BOOLEAN NOT NULL,
  changed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pricing_catalog_type ON public.pricing_catalog(item_type);
CREATE INDEX IF NOT EXISTS idx_pricing_audit_logs_item_id ON public.pricing_audit_logs(item_id);
CREATE INDEX IF NOT EXISTS idx_pricing_audit_logs_created_at ON public.pricing_audit_logs(created_at DESC);

-- 3. Row Level Security
ALTER TABLE public.pricing_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pricing_audit_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read active pricing_catalog" ON public.pricing_catalog;
CREATE POLICY "Public read active pricing_catalog"
  ON public.pricing_catalog
  FOR SELECT
  TO anon, authenticated
  USING (is_active = true);

DROP POLICY IF EXISTS "Admins manage pricing_catalog" ON public.pricing_catalog;
CREATE POLICY "Admins manage pricing_catalog"
  ON public.pricing_catalog
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid()
        AND profiles.role = 'admin'
        AND profiles.status = 'active'
    )
  );

DROP POLICY IF EXISTS "Admins read pricing_audit_logs" ON public.pricing_audit_logs;
CREATE POLICY "Admins read pricing_audit_logs"
  ON public.pricing_audit_logs
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid()
        AND profiles.role = 'admin'
        AND profiles.status = 'active'
    )
  );

-- 4. Seed initial authoritative prices (idempotent)
-- Only approved monthly employer plans and Knowledge Hub items are active; unapproved annual plans are omitted so checkout fails closed.
INSERT INTO public.pricing_catalog (item_id, item_type, title, price_inr, is_free, is_active)
VALUES
  -- Employer Subscriptions (canonical PricingPage.tsx IDs)
  ('sub_starter_monthly', 'employer_subscription', 'Employer Basic Subscription (Monthly)', 199.00, false, true),
  ('sub_enterprise_monthly', 'employer_subscription', 'Employer Premium Subscription (Monthly)', 499.00, false, true),
  -- Templates (preserving existing free item tmpl-3, standard ₹199 for paid)
  ('tmpl-1', 'template', 'Executive ATS Resume Template — Sustainability & ESG', 199.00, false, true),
  ('tmpl-2', 'template', 'Environmental Impact Assessment (EIA) Consultancy Agreement', 199.00, false, true),
  ('tmpl-3', 'template', 'Corporate ESG Compliance Audit Checklist & Scoring Matrix', 0.00, true, true),
  ('tmpl-4', 'template', 'Independent Patent Research & Prior Art Search Contract', 199.00, false, true),
  -- Knowledge Hub Resources (preserving existing free resources)
  ('res-tech-1', 'knowledge_resource', 'Production Kubernetes Infrastructure Blueprint', 0.00, true, true),
  ('res-tech-2', 'knowledge_resource', 'Infrastructure as Code with Terraform & AWS', 0.00, true, true),
  ('res-tech-3', 'knowledge_resource', 'Enterprise System Architecture & Microservices Design', 0.00, true, true)
ON CONFLICT (item_id) DO NOTHING;

-- 5. Atomic Pricing Update + Audit Log RPC
CREATE OR REPLACE FUNCTION public.update_pricing_with_audit(
  p_item_id TEXT,
  p_price_inr NUMERIC(10, 2),
  p_is_free BOOLEAN,
  p_admin_id UUID,
  p_reason TEXT DEFAULT NULL
)
RETURNS TABLE (
  success BOOLEAN,
  item_id TEXT,
  price_inr NUMERIC(10, 2),
  is_free BOOLEAN,
  error_message TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin RECORD;
  v_existing RECORD;
  v_effective_price NUMERIC(10, 2);
BEGIN
  -- 1. Verify active admin identity in database
  SELECT p.id, p.role, p.status INTO v_admin
  FROM public.profiles p
  WHERE p.id = p_admin_id;

  IF NOT FOUND OR v_admin.role <> 'admin' OR v_admin.status <> 'active' THEN
    RETURN QUERY SELECT FALSE, p_item_id, 0::NUMERIC(10,2), FALSE, 'Forbidden: Caller is not an active administrator'::TEXT;
    RETURN;
  END IF;

  -- 2. Lock target pricing_catalog row
  SELECT pc.item_id, pc.price_inr, pc.is_free INTO v_existing
  FROM public.pricing_catalog pc
  WHERE pc.item_id = p_item_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, p_item_id, 0::NUMERIC(10,2), FALSE, ('Pricing item not found: ' || p_item_id)::TEXT;
    RETURN;
  END IF;

  v_effective_price := CASE WHEN p_is_free THEN 0.00 ELSE ROUND(p_price_inr, 2) END;

  -- 3. Update catalog and insert audit log in the same transaction
  UPDATE public.pricing_catalog pc
  SET price_inr = v_effective_price,
      is_free = p_is_free,
      updated_by = p_admin_id,
      updated_at = now()
  WHERE pc.item_id = p_item_id;

  INSERT INTO public.pricing_audit_logs (
    item_id,
    previous_price_inr,
    new_price_inr,
    previous_is_free,
    new_is_free,
    changed_by,
    reason,
    created_at
  ) VALUES (
    p_item_id,
    v_existing.price_inr,
    v_effective_price,
    v_existing.is_free,
    p_is_free,
    p_admin_id,
    p_reason,
    now()
  );

  RETURN QUERY SELECT TRUE, p_item_id, v_effective_price, p_is_free, NULL::TEXT;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.update_pricing_with_audit(TEXT, NUMERIC, BOOLEAN, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_pricing_with_audit(TEXT, NUMERIC, BOOLEAN, UUID, TEXT) TO service_role;
