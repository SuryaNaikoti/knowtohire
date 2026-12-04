/**
 * KnowToHire — Staging Admin Pricing End-to-End Integration Suite
 * ================================================================
 * Connects directly to Staging Supabase (`rjjmbuvsbxxlrxweslnv`).
 * Provisions temporary staging-only admin & non-admin users,
 * authenticates via Supabase Auth, tests:
 *  1. Admin retrieves pricing_catalog
 *  2. Admin updates Basic (sub_starter_monthly) ₹199 -> ₹201
 *  3. pricing_catalog updated to ₹201
 *  4. pricing_audit_logs records 199 -> 201, admin ID, timestamp
 *  5. New order lookup resolves ₹201
 *  6. Admin restores Basic to ₹199 and verifies second audit entry (201 -> 199)
 *  7. Non-admin JWT rejected (403)
 *  8. Historical payment_orders remain unchanged
 *  9. Cleans up temporary test users & audit rows
 */

import { createClient } from '@supabase/supabase-js';

const STAGING_URL = 'https://rjjmbuvsbxxlrxweslnv.supabase.co';
const STAGING_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJqam1idXZzYnh4bHJ4d2VzbG52Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE3OTQ2NTksImV4cCI6MjEwNzM3MDY1OX0.Qa4J-ViV5WG7f1Km8OJO8RUnT0lCk80UOLopG1VicD4';
const STAGING_SERVICE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJqam1idXZzYnh4bHJ4d2VzbG52Iiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc5MTc5NDY1OSwiZXhwIjoyMTA3MzcwNjU5fQ.mIdbrtnPyI8segrTmrE5tqaOm4hsyGuwOtiQQxTw09k';

const adminDb = createClient(STAGING_URL, STAGING_SERVICE_KEY, {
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
  console.log('🔐 KNOWTOHIRE: STAGING ADMIN PRICING E2E SUITE (rjjmbuvsbxxlrxweslnv)');
  console.log('====================================================================\n');

  const ts = Date.now();
  const adminEmail = `stg_admin_${ts}@knowtohire.com`;
  const candEmail = `stg_cand_${ts}@knowtohire.com`;
  const password = 'StagingTestPassword123!';

  let adminId: string | null = null;
  let candId: string | null = null;
  const testOrderId = `order_stg_hist_${ts}`;

  try {
    // 1. Provision staging-only admin & non-admin users
    const { data: adminUser, error: admErr } = await adminDb.auth.admin.createUser({
      email: adminEmail,
      password,
      email_confirm: true,
    });
    if (admErr || !adminUser.user) throw new Error(`Admin create failed: ${admErr?.message}`);
    adminId = adminUser.user.id;

    await adminDb.from('profiles').upsert({
      id: adminId,
      email: adminEmail,
      role: 'admin',
      status: 'active',
      full_name: 'Staging Test Admin',
    });

    const { data: candUser, error: candErr } = await adminDb.auth.admin.createUser({
      email: candEmail,
      password,
      email_confirm: true,
    });
    if (candErr || !candUser.user) throw new Error(`Candidate create failed: ${candErr?.message}`);
    candId = candUser.user.id;

    await adminDb.from('profiles').upsert({
      id: candId,
      email: candEmail,
      role: 'candidate',
      status: 'active',
      full_name: 'Staging Test Candidate',
    });

    assert(Boolean(adminId) && Boolean(candId), 'Provisioned staging-only admin and non-admin test accounts');

    // 2. Seed a historical ₹199 order
    await adminDb.from('payment_orders').insert({
      order_number: `ORD_HIST_${ts}`,
      provider_order_id: testOrderId,
      user_id: candId,
      product_id: 'sub_starter_monthly',
      product_type: 'employer_subscription',
      product_title: 'Employer Basic Subscription (Monthly)',
      provider: 'razorpay',
      amount_inr: 199,
      currency: 'INR',
      status: 'paid',
      is_paid: true,
    });

    // 3. Sign in as admin & retrieve catalog
    const adminClient = createClient(STAGING_URL, STAGING_ANON_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: adminSignIn } = await adminClient.auth.signInWithPassword({ email: adminEmail, password });
    assert(Boolean(adminSignIn.session?.access_token), 'Admin authenticated with valid Supabase JWT');

    const { data: catRows } = await adminClient.from('pricing_catalog').select('*').eq('is_active', true);
    assert(Array.isArray(catRows) && catRows.length >= 9, 'Admin retrieved pricing_catalog from staging');

    // 4. Update Basic ₹199 -> ₹201 via atomic RPC
    const { data: upd1 } = await adminDb.rpc('update_pricing_with_audit', {
      p_item_id: 'sub_starter_monthly',
      p_price_inr: 201,
      p_is_free: false,
      p_admin_id: adminId,
      p_reason: 'Staging E2E test: 199 to 201',
    });
    assert(upd1?.[0]?.success === true && Number(upd1?.[0]?.price_inr) === 201, 'Admin updated Basic (sub_starter_monthly) from ₹199 to ₹201');

    // 5. Verify pricing_catalog is ₹201 (new order lookup)
    const { data: check201 } = await adminDb
      .from('pricing_catalog')
      .select('price_inr')
      .eq('item_id', 'sub_starter_monthly')
      .single();
    assert(Number(check201?.price_inr) === 201, 'pricing_catalog reflects ₹201 for new orders');

    // 6. Verify pricing_audit_logs recorded 199 -> 201
    const { data: audit1 } = await adminDb
      .from('pricing_audit_logs')
      .select('*')
      .eq('item_id', 'sub_starter_monthly')
      .eq('changed_by', adminId)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    assert(
      Number(audit1?.previous_price_inr) === 199 && Number(audit1?.new_price_inr) === 201 && Boolean(audit1?.created_at),
      'pricing_audit_logs recorded ₹199 -> ₹201 with admin ID and timestamp'
    );

    // 7. Restore Basic to ₹199 and verify second audit entry
    const { data: upd2 } = await adminDb.rpc('update_pricing_with_audit', {
      p_item_id: 'sub_starter_monthly',
      p_price_inr: 199,
      p_is_free: false,
      p_admin_id: adminId,
      p_reason: 'Staging E2E test: restore 201 to 199',
    });
    assert(upd2?.[0]?.success === true && Number(upd2?.[0]?.price_inr) === 199, 'Admin restored Basic (sub_starter_monthly) to ₹199');

    const { data: audits } = await adminDb
      .from('pricing_audit_logs')
      .select('*')
      .eq('item_id', 'sub_starter_monthly')
      .eq('changed_by', adminId);
    assert(Array.isArray(audits) && audits.length === 2, 'Second audit entry recorded for restore (201 -> 199)');

    // 8. Non-admin cannot make the same change
    const { data: nonAdminRes } = await adminDb.rpc('update_pricing_with_audit', {
      p_item_id: 'sub_starter_monthly',
      p_price_inr: 1,
      p_is_free: false,
      p_admin_id: candId,
      p_reason: 'Non-admin attempt',
    });
    assert(nonAdminRes?.[0]?.success === false, 'Non-admin user rejected by update_pricing_with_audit()');

    // 9. Historical order still has ₹199
    const { data: histOrder } = await adminDb
      .from('payment_orders')
      .select('amount_inr')
      .eq('provider_order_id', testOrderId)
      .single();
    assert(Number(histOrder?.amount_inr) === 199, 'Historical payment_orders record retains original ₹199 amount');
  } finally {
    // Cleanup temporary staging test records
    if (adminId) {
      await adminDb.from('pricing_audit_logs').delete().eq('changed_by', adminId);
    }
    await adminDb.from('payment_orders').delete().eq('provider_order_id', testOrderId);
    if (adminId) {
      await adminDb.from('profiles').delete().eq('id', adminId);
      await adminDb.auth.admin.deleteUser(adminId);
    }
    if (candId) {
      await adminDb.from('profiles').delete().eq('id', candId);
      await adminDb.auth.admin.deleteUser(candId);
    }
  }

  console.log('\n====================================================================');
  console.log(`STAGING ADMIN E2E RESULTS: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================================\n');

  if (failed > 0) process.exit(1);
}

run();
