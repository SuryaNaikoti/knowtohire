import {
  verifyWebhookSignature,
  recordFailedPayment,
  fulfillSuccessfulPayment,
  claimWebhookEvent,
  completeWebhookEvent,
  claimPaymentVerification,
  loadPersistentPaymentOrder,
  isProductionEnvironment,
} from './_serverPayment.js';

async function getRawBody(req: any): Promise<string> {
  if (typeof req.body === 'string') {
    return req.body;
  }
  if (req.body && Buffer.isBuffer(req.body)) {
    return req.body.toString('utf-8');
  }
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk: any) => {
      raw += chunk.toString('utf-8');
    });
    req.on('end', () => {
      resolve(raw);
    });
  });
}

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  // Enforce dedicated webhook secret in production; allow key_secret fallback only in non-production local development
  let webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

  if (!webhookSecret) {
    if (isProductionEnvironment()) {
      console.error('[ServerPaymentSecurity] CRITICAL: RAZORPAY_WEBHOOK_SECRET is missing in production environment. Webhook verification aborted.');
      return res.status(500).json({ error: 'Webhook configuration error: RAZORPAY_WEBHOOK_SECRET is required in production.' });
    }
    // Non-production / local test fallback
    webhookSecret = process.env.RAZORPAY_KEY_SECRET;
  }

  if (!webhookSecret) {
    return res.status(401).json({ error: 'Webhook secret not configured on server.' });
  }

  const signature = req.headers['x-razorpay-signature'] || req.headers['X-Razorpay-Signature'];
  if (!signature) {
    return res.status(400).json({ error: 'Missing x-razorpay-signature header' });
  }

  try {
    const rawBody = await getRawBody(req);

    // 1. Verify webhook HMAC signature first before claiming or touching DB
    const isValidSignature = verifyWebhookSignature(rawBody, signature, webhookSecret);
    if (!isValidSignature) {
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    const payload = JSON.parse(rawBody || '{}');
    const event = payload.event;
    const paymentEntity = payload.payload?.payment?.entity;
    const orderEntity = payload.payload?.order?.entity;
    const orderId = paymentEntity?.order_id || orderEntity?.id;
    const paymentId = paymentEntity?.id;

    const eventId = payload.event_id || `${event}_${payload.created_at}_${paymentId || orderId || ''}`;

    // 2. Atomic Persistent Event Claim
    const claimResult = await claimWebhookEvent(eventId, event, payload, 60);

    if (claimResult.status === 'error') {
      // FAIL CLOSED: Database error during claim must return retryable 5xx to trigger gateway retry
      return res.status(500).json({ error: claimResult.errorMessage || 'Database error during event claim' });
    }

    if (claimResult.status === 'already_processed') {
      return res.status(200).json({ status: 'ok', message: 'Webhook already processed (Idempotent)' });
    }

    if (claimResult.status === 'in_flight') {
      return res.status(429).json({ status: 'in_flight', message: 'Webhook event is currently being processed by another instance' });
    }

    // 3. Process Event Fulfillment
    try {
      if (event === 'order.paid' || event === 'payment.captured') {
        if (!orderId || !paymentId) {
          // Missing critical identifiers in payload: complete event and acknowledge
          console.warn(`[Webhook] Event ${event} missing orderId or paymentId: orderId=${orderId}, paymentId=${paymentId}`);
          await completeWebhookEvent(eventId, 'processed', claimResult.leaseToken, undefined, orderId);
          return res.status(200).json({ status: 'ok', handled: false, message: 'Missing orderId or paymentId in payload' });
        }

        // Authoritatively resolve order and amount
        const trustedOrder = await loadPersistentPaymentOrder(orderId, paymentId);
        const amountPaise = paymentEntity?.amount ?? orderEntity?.amount_paid ?? orderEntity?.amount;
        const eventAmountInr = amountPaise !== undefined ? Math.round(Number(amountPaise)) / 100 : undefined;
        const authoritativeAmountInr = eventAmountInr ?? trustedOrder?.amount_inr ?? 0;

        // Atomically claim payment verification in database before fulfillment
        const claim = await claimPaymentVerification({
          paymentId,
          orderId,
          amountInr: authoritativeAmountInr,
          userId: trustedOrder?.user_id,
          productType: trustedOrder?.item_type,
          productId: trustedOrder?.item_id,
          productTitle: trustedOrder?.product_title,
        });

        if (claim.status === 'error') {
          // Transient database error: throw to mark webhook event failed and trigger Razorpay retry
          throw new Error(claim.errorMessage || 'Database error occurred during payment verification claim.');
        }

        if ((claim.status as string) === 'conflict') {
          console.warn(`[Webhook] Payment ID / order conflict detected: paymentId=${paymentId}, orderId=${orderId}`);
          await completeWebhookEvent(eventId, 'processed', claimResult.leaseToken, claim.errorMessage, orderId);
          return res.status(200).json({ status: 'conflict', message: claim.errorMessage, event });
        }

        // status is 'claimed' or 'already_processed' -> Safely execute authoritative fulfillment
        await fulfillSuccessfulPayment({
          orderId,
          paymentId,
          userId: trustedOrder?.user_id,
          userEmail: trustedOrder?.customer_email,
          userName: trustedOrder?.customer_name,
          itemId: trustedOrder?.item_id,
          itemType: trustedOrder?.item_type,
          companyId: trustedOrder?.company_id,
        });

        await completeWebhookEvent(eventId, 'processed', claimResult.leaseToken, undefined, orderId);
        return res.status(200).json({ status: 'ok', handled: true, event });
      }

      if (event === 'payment.failed') {
        if (orderId) {
          await recordFailedPayment(
            orderId,
            paymentId,
            paymentEntity?.error_code,
            paymentEntity?.error_description
          );
        }
        await completeWebhookEvent(eventId, 'processed', claimResult.leaseToken, undefined, orderId);
        return res.status(200).json({ status: 'ok', handled: true, event });
      }

      if (event === 'refund.processed') {
        const refundEntity = payload.payload?.refund?.entity;
        const refundAmountPaise = refundEntity?.amount || 0;
        const refundAmountInr = refundAmountPaise / 100;
        const providerRefundId = refundEntity?.id;

        // Authoritatively update database state if Supabase service role is available
        if (process.env.SUPABASE_SERVICE_ROLE_KEY && (orderId || paymentId)) {
          const supabase = (await import('./_serverPayment.js')).getServerSupabaseClient();
          
          // Look up existing order
          const { data: dbOrder } = await supabase
            .from('payment_orders')
            .select('id, user_id, product_id, amount_inr')
            .or(`provider_order_id.eq.${orderId},id.eq.${orderId}`)
            .maybeSingle();

          if (dbOrder) {
            const isFullRefund = refundAmountInr >= dbOrder.amount_inr || !refundAmountInr;
            
            // If full refund, transition order status to 'refunded'
            if (isFullRefund) {
              await supabase
                .from('payment_orders')
                .update({
                  status: 'refunded',
                  updated_at: new Date().toISOString(),
                })
                .eq('id', dbOrder.id);

              // Invalidate purchase entitlement
              if (dbOrder.user_id && dbOrder.product_id) {
                await supabase
                  .from('user_purchases')
                  .update({
                    is_revoked: true,
                    revocation_reason: `Refund processed by gateway (${providerRefundId || 'Razorpay'})`,
                    revoked_at: new Date().toISOString(),
                  })
                  .eq('user_id', dbOrder.user_id)
                  .eq('product_id', dbOrder.product_id);
              }
            }

            // Record or update payment_refunds ledger
            try {
              await supabase.from('payment_refunds').insert({
                refund_number: `ref_wh_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
                order_id: dbOrder.id,
                provider_order_id: orderId || '',
                provider_payment_id: paymentId || '',
                provider_refund_id: providerRefundId || null,
                user_id: dbOrder.user_id,
                amount_inr: refundAmountInr || dbOrder.amount_inr,
                currency: 'INR',
                refund_type: isFullRefund ? 'full' : 'partial',
                status: 'processed',
                reason: 'Webhook refund.processed event',
                gateway_response: refundEntity || {},
                processed_at: new Date().toISOString(),
              });
            } catch (err) {
              // Ignore duplicate refund insert if already logged
            }
          }
        }

        await completeWebhookEvent(eventId, 'processed', claimResult.leaseToken, undefined, orderId);
        return res.status(200).json({ status: 'ok', handled: true, event, refundId: providerRefundId });
      }

      // Non-actionable or informational events (e.g. payment.authorized)
      // Acknowledge cleanly with 200 so Razorpay does not endlessly retry non-actionable webhooks
      await completeWebhookEvent(eventId, 'processed', claimResult.leaseToken, undefined, orderId);
      return res.status(200).json({ status: 'ok', handled: false, event, message: 'Event acknowledged' });
    } catch (fulfillmentErr: any) {
      // Mark event failed so subsequent delivery can safely retry, and return 500 so Razorpay retries
      await completeWebhookEvent(eventId, 'failed', claimResult.leaseToken, fulfillmentErr?.message || 'Fulfillment error');
      return res.status(500).json({ error: fulfillmentErr?.message || 'Transient fulfillment error' });
    }
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Webhook processing failed' });
  }
}
