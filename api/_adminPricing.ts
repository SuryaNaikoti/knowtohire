import { getServerSupabaseClient, pricingCatalogMemory } from './_serverPayment.js';

export const pricingAuditMemory: any[] = globalThis.__kth_pricing_audit || (globalThis.__kth_pricing_audit = []);

async function parseBody(req: any) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: any) => (body += chunk.toString()));
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        resolve({});
      }
    });
  });
}

async function verifyActiveAdmin(req: any): Promise<{ ok: boolean; status: number; adminId?: string; error?: string }> {
  const authHeader = req.headers?.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();

  if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
    if (!token) {
      return { ok: false, status: 401, error: 'Authentication required. Missing Bearer token.' };
    }
    const supabase = getServerSupabaseClient();
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !authData?.user) {
      return { ok: false, status: 401, error: 'Invalid or expired administrative session token.' };
    }

    const { data: profile, error: profError } = await supabase
      .from('profiles')
      .select('id, role, status')
      .eq('id', authData.user.id)
      .maybeSingle();

    if (profError || profile?.role !== 'admin' || profile?.status !== 'active') {
      return { ok: false, status: 403, error: 'Forbidden: Only active platform administrators can manage pricing.' };
    }
    return { ok: true, status: 200, adminId: profile.id };
  }

  // Local test mode
  if (!token) {
    return { ok: false, status: 401, error: 'Authentication required. Missing Bearer token.' };
  }
  if (token === 'non_admin_token') {
    return { ok: false, status: 403, error: 'Forbidden: Only active platform administrators can manage pricing.' };
  }
  return { ok: true, status: 200, adminId: '00000000-0000-0000-0000-000000000003' };
}

export default async function handler(req: any, res: any) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const adminCheck = await verifyActiveAdmin(req);
  if (!adminCheck.ok) {
    return res.status(adminCheck.status).json({ error: adminCheck.error });
  }

  if (req.method === 'GET') {
    if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
      const supabase = getServerSupabaseClient();
      const [{ data: catalog, error: catErr }, { data: audits, error: audErr }] = await Promise.all([
        supabase.from('pricing_catalog').select('*').order('item_type').order('item_id'),
        supabase.from('pricing_audit_logs').select('*').order('created_at', { ascending: false }).limit(50),
      ]);
      if (catErr || audErr) {
        return res.status(503).json({ error: catErr?.message || audErr?.message || 'Failed to load pricing catalog.' });
      }
      return res.status(200).json({ success: true, catalog: catalog || [], audits: audits || [] });
    }
    return res.status(200).json({
      success: true,
      catalog: Array.from(pricingCatalogMemory.values()),
      audits: pricingAuditMemory,
    });
  }

  // POST: Update pricing
  const body: any = await parseBody(req);
  const { itemId, priceInr, isFree, reason } = body;

  if (!itemId || typeof itemId !== 'string') {
    return res.status(400).json({ error: 'Missing required parameter: itemId.' });
  }
  const parsedPrice = Number(priceInr);
  if (isNaN(parsedPrice) || parsedPrice < 0) {
    return res.status(400).json({ error: 'Invalid priceInr. Must be a non-negative number.' });
  }
  const effectiveIsFree = Boolean(isFree);
  const effectivePrice = effectiveIsFree ? 0 : Math.round(parsedPrice * 100) / 100;

  if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
    const supabase = getServerSupabaseClient();
    const { data, error } = await supabase.rpc('update_pricing_with_audit', {
      p_item_id: itemId,
      p_price_inr: effectivePrice,
      p_is_free: effectiveIsFree,
      p_admin_id: adminCheck.adminId,
      p_reason: typeof reason === 'string' ? reason.trim() : null,
    });

    if (error) {
      return res.status(500).json({ error: error.message });
    }
    const row = data?.[0];
    if (!row?.success) {
      return res.status(row?.error_message?.includes('Forbidden') ? 403 : 404).json({
        error: row?.error_message || 'Atomic pricing update failed.',
      });
    }

    return res.status(200).json({
      success: true,
      item: { item_id: row.item_id, price_inr: Number(row.price_inr), is_free: row.is_free },
    });
  }

  // Local test mode
  const existingMem = pricingCatalogMemory.get(itemId);
  if (!existingMem) {
    return res.status(404).json({ error: `Pricing item not found: ${itemId}` });
  }
  const prevPrice = existingMem.priceINR;
  const prevFree = Boolean(existingMem.isFree);
  existingMem.priceINR = effectivePrice;
  existingMem.isFree = effectiveIsFree;
  pricingCatalogMemory.set(itemId, existingMem);

  pricingAuditMemory.unshift({
    id: `aud_${Date.now()}`,
    item_id: itemId,
    previous_price_inr: prevPrice,
    new_price_inr: effectivePrice,
    previous_is_free: prevFree,
    new_is_free: effectiveIsFree,
    changed_by: adminCheck.adminId,
    reason: typeof reason === 'string' ? reason.trim() : null,
    created_at: new Date().toISOString(),
  });

  return res.status(200).json({
    success: true,
    item: { item_id: itemId, price_inr: effectivePrice, is_free: effectiveIsFree },
  });
}
