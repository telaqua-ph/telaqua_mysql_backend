// Only these affiliate coupons require an online partial payment for COD.
export function requiresAffiliateCodAdvance(code) {
  return ['RUCHITHA50', 'SRUTHI50'].includes(String(code || '').trim().toUpperCase());
}
