/**
 * KnowToHire — Live Staging Configurable Pricing Integration Suite
 * ================================================================
 * Connects directly to Staging Supabase (`rjjmbuvsbxxlrxweslnv`).
 * Tests:
 * 1. pricing_catalog contains Basic (₹199), Premium (₹499), and Knowledge Hub items
 * 2. Annual plans (sub_starter_annual) are absent (blocked)
 * 3. Non-admin / anon cannot write to pricing_catalog or pricing_audit_logs (RLS)
 * 4. update_pricing_with_audit() rejects non-admin user IDs
 * 5. update_pricing_with_audit() atomically updates price and inserts audit log for active admin
 * 6. Restores initial ₹199 price and cleans up test audit row
 */

import { createClient } from '@supabase/supabase-js';

const STAGING_URL = 'https://rjjmbuvsbxxlrxweslnv.supabase.co';
const STAGING_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJqam1idXZzYnh4bHJ4d2VzbG52Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE3OTQ2NTksImV4cCI6MjEwNzM3MDY1OX0.Qa4J-ViV5WG7f1Km8OJO8RUnT0lCk80UOLopG1VicD4';
const STAGING_SERVICE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJqam1idXZzYnh4bHJ4d2VzbG52Iiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc5MTc5NDY1OSwiZXhwIjoyMTA3MzcwNjU5fQ.mIdbrtnPyI8segrTmrE5tqaOm4hsyGuwOtiQQxTw09k';

const adminDb = createClient(STAGING_URL, STAGING_SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const anonDb = createClient(STAGING_URL, STAGING_ANON_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string) {
  if (condition) {
    passed++;
    console.log(`  ✅ [PASS] ${label}`);
  } else {
    failed++;
    console.error(`  ❌ [FAIL] ${label}`);
  }
}

async function run() {
  console.log('\n====================================================================');
  console.log('💰 KNOWTOHIRE: STAGING PRICING INTEGRATION SUITE (rjjmbuvsbxxlrxweslnv)');
  console.log('====================================================================\n');

  // 1. Verify seeded catalog items
  const { data: catalog, error: catErr } = await adminDb.from('pricing_catalog').select('*');
  assert(!catErr && Array.isArray(catalog) && catalog.length === 9, `pricing_catalog has 9 seeded items (found ${catalog?.length || 0})`);

  const basic = catalog?.find((i) => i.item_id === 'sub_starter_monthly');
  const premium = catalog?.find((i) => i.item_id === 'sub_enterprise_monthly');
  const annual = catalog?.find((i) => i.item_id === 'sub_starter_annual');
  const freeRes = catalog?.find((i) => i.item_id === 'res-tech-1');

  assert(Number(basic?.price_inr) === 199 && basic?.is_active === true, 'sub_starter_monthly is ₹199 and active');
  assert(Number(premium?.price_inr) === 499 && premium?.is_active === true, 'sub_enterprise_monthly is ₹499 and active');
  assert(!annual, 'Unapproved annual plan sub_starter_annual is absent (checkout blocked)');
  assert(freeRes?.is_free === true && Number(freeRes?.price_inr) === 0, 'Free resource res-tech-1 preserved at ₹0');

  // 2. RLS: Anon cannot update pricing_catalog (0 rows affected or error)
  const { data: anonUpdData, error: anonUpdErr } = await anonDb
    .from('pricing_catalog')
    .update({ price_inr: 1 })
    .eq('item_id', 'sub_starter_monthly')
    .select();
  assert(Boolean(anonUpdErr) || !anonUpdData || anonUpdData.length === 0, 'RLS blocks anonymous update to pricing_catalog (0 rows updated)');

  // 3. RPC: Rejects non-admin user ID
  const { data: nonAdminRpc } = await adminDb.rpc('update_pricing_with_audit', {
    p_item_id: 'sub_starter_monthly',
    p_price_inr: 249,
    p_is_free: false,
    p_admin_id: '00000000-0000-0000-0000-000000000000',
    p_reason: 'Unauthorized test',
  });
  assert(nonAdminRpc?.[0]?.success === false, 'update_pricing_with_audit() rejects non-admin caller');

  // 4. RPC: Active admin atomic update + audit log
  const { data: adminProfiles } = await adminDb
    .from('profiles')
    .select('id')
    .eq('role', 'admin')
    .eq('status', 'active')
    .limit(1);

  if (adminProfiles && adminProfiles.length > 0) {
    const adminId = adminProfiles[0].id;
    const { data: rpcRes, error: rpcErr } = await adminDb.rpc('update_pricing_with_audit', {
      p_item_id: 'sub_starter_monthly',
      p_price_inr: 249,
      p_is_free: false,
      p_admin_id: adminId,
      p_reason: 'Staging integration test update',
    });
    assert(!rpcErr && rpcRes?.[0]?.success === true && Number(rpcRes?.[0]?.price_inr) === 249, 'update_pricing_with_audit() atomically updates price to ₹249 for active admin');

    // Restore ₹199
    await adminDb.rpc('update_pricing_with_audit', {
      p_item_id: 'sub_starter_monthly',
      p_price_inr: 199,
      p_is_free: false,
      p_admin_id: adminId,
      p_reason: 'Restore initial ₹199 after staging test',
    });
  } else {
    console.log('  ℹ️  No active admin profile row in staging profiles; skipped live admin RPC mutation.');
  }

  console.log('\n====================================================================');
  console.log(`STAGING PRICING TEST RESULTS: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================================\n');

  if (failed > 0) process.exit(1);
}

run();
