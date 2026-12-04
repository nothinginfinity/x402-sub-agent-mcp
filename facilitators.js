// Which x402 facilitators this Worker may settle real money through, and how to reach Workers on our own account.
// Kept in its own module so the trust rules are unit-tested (tests/facilitators.test.js).
//
// 2026-12-04: the public x402.org facilitator's relayer ran out of Base Sepolia ETH, so every settle reverted. We now
// run our own (nothinginfinity/x402-mock-facilitator, testnet-facilitator/), Base Sepolia USDC only, paying only the
// Slop Talk platform wallet. It is trusted here and reached through the TESTNET_FACILITATOR service binding (its
// workers.dev URL is off). x402.org stays trusted so X402_FACILITATOR_URL can switch back with a config change.

const clean = v => String(v == null ? '' : v).trim();

export const DEFAULT_FACILITATOR = 'https://x402.org/facilitator';
export const TESTNET_FACILITATOR_URL = 'https://x402-testnet-facilitator.jaredtechfit.workers.dev';
export const TRUSTED_REAL_FACILITATORS = new Set([
  'https://x402.org/facilitator',
  TESTNET_FACILITATOR_URL
]);
export const TEST_ONLY_MOCK_FACILITATORS = new Set([
  'https://x402-mock-facilitator.jaredtechfit.workers.dev'
]);
// workers.dev hostnames of Workers on this account: fetched through a service binding, not the public internet.
export const WORKERS_DEV_SERVICE_BINDINGS = {
  'x402-mock-facilitator.jaredtechfit.workers.dev': 'MOCK_FACILITATOR',
  'x402-testnet-facilitator.jaredtechfit.workers.dev': 'TESTNET_FACILITATOR'
};

export function canonicalFacilitatorUrl(value) {
  try {
    const parsed = new URL(clean(value));
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname);
  } catch {
    return null;
  }
}

export function paymentAssetSymbol(body) {
  const requirements = body && body.paymentRequirements;
  return clean(requirements && requirements.extra && requirements.extra.name || requirements && requirements.asset).toUpperCase();
}

export function facilitatorPolicyDecision(env, facilitatorUrl, body) {
  const resolved = clean(facilitatorUrl) || clean(env.X402_FACILITATOR_URL) || DEFAULT_FACILITATOR;
  const canonical = canonicalFacilitatorUrl(resolved);
  const asset = paymentAssetSymbol(body);
  const mockMode = clean(env.X402_MOCK_ASSET_MODE).toLowerCase() === 'enabled';
  if (canonical && TRUSTED_REAL_FACILITATORS.has(canonical)) return { ok: true, url: canonical, mode: 'trusted_real', asset };
  if (canonical && TEST_ONLY_MOCK_FACILITATORS.has(canonical) && mockMode && asset === 'MOCKUSD') {
    return { ok: true, url: canonical, mode: 'test_mock', asset };
  }
  return {
    ok: false,
    error: 'untrusted_facilitator',
    detail: 'facilitator is not approved for this settlement asset',
    facilitator_url: canonical || null,
    asset: asset || null
  };
}

