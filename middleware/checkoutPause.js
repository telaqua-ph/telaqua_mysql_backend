// Blocks new order/payment initiation during a planned maintenance window.
// Payment verification and webhooks remain enabled for payments already made.
const PAUSED_POST_PATHS = new Set([
  '/orders', '/orders/website-cod', '/orders/checkout-lead',
  '/orders/website-cod/advance/create-order', '/orders/manual-cod',
  '/orders/manual-prepaid', '/orders/leads/confirm', '/payment/create-order',
  '/payment/create-test-order', '/test/razorpay/order',
]);

export function checkoutPause(req, res, next) {
  const enabled = String(process.env.CHECKOUT_PAUSED || '').trim().toLowerCase() === 'true';
  const path = String(req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
  const retriesOrder = /^\/orders\/cod-advance\/[^/]+\/retry$/.test(path);
  if (enabled && req.method === 'POST' && (PAUSED_POST_PATHS.has(path) || retriesOrder)) {
    return res.status(503).json({ success: false, code: 'CHECKOUT_PAUSED', message: 'Checkout is temporarily unavailable for maintenance. Please try again shortly.' });
  }
  return next();
}
