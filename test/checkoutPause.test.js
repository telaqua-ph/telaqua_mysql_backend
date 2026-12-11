import test from 'node:test';
import assert from 'node:assert/strict';
import { checkoutPause } from '../middleware/checkoutPause.js';

function invoke(method, path) {
  let status = 0, body, passed = false;
  const res = { status(value) { status = value; return this; }, json(value) { body = value; return this; } };
  checkoutPause({ method, path }, res, () => { passed = true; });
  return { status, body, passed };
}

test('pause blocks new checkout and admin order initiation but permits payment completion', () => {
  const previous = process.env.CHECKOUT_PAUSED;
  process.env.CHECKOUT_PAUSED = 'true';
  try {
    for (const path of ['/orders', '/orders/website-cod', '/orders/checkout-lead', '/orders/website-cod/advance/create-order', '/orders/manual-cod', '/orders/manual-prepaid', '/orders/leads/confirm', '/orders/cod-advance/example/retry', '/payment/create-order', '/payment/create-test-order', '/test/razorpay/order']) {
      const result = invoke('POST', path);
      assert.equal(result.status, 503, path);
      assert.equal(result.body.code, 'CHECKOUT_PAUSED');
    }
    for (const path of ['/payment/verify-payment', '/orders/website-cod/advance/verify', '/webhooks/razorpay']) {
      assert.equal(invoke('POST', path).passed, true, path);
    }
    assert.equal(invoke('GET', '/orders').passed, true);
    process.env.CHECKOUT_PAUSED = 'false';
    assert.equal(invoke('POST', '/orders/website-cod').passed, true);
  } finally {
    if (previous === undefined) delete process.env.CHECKOUT_PAUSED;
    else process.env.CHECKOUT_PAUSED = previous;
  }
});
