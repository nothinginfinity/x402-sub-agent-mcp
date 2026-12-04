// Facilitator trust rules, the TESTNET_FACILITATOR binding, /facilitator-status, and the contract with our own
// facilitator (nothinginfinity/x402-mock-facilitator testnet-facilitator/): every answer shape it can give is
// classified by draft-outcome.js the way Slop Talk needs (nothing sent vs. read the chain).
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import worker from '../worker.js';
import { facilitatorPolicyDecision, canonicalFacilitatorUrl, TRUSTED_REAL_FACILITATORS, WORKERS_DEV_SERVICE_BINDINGS, TESTNET_FACILITATOR_URL, DEFAULT_FACILITATOR } from '../facilitators.js';
import { classifyTransferFailure } from '../draft-outcome.js';

globalThis.crypto ||= webcrypto;
const usdc = { paymentRequirements: { extra: { name: 'USDC' }, asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' } };
const mock = { paymentRequirements: { extra: { name: 'MOCKUSD' } } };

test('trust: x402.org and our testnet facilitator are trusted for real USDC; others are not', () => {
  assert.ok(TRUSTED_REAL_FACILITATORS.has('https://x402.org/facilitator'));
  assert.ok(TRUSTED_REAL_FACILITATORS.has(TESTNET_FACILITATOR_URL));
  assert.equal(facilitatorPolicyDecision({}, TESTNET_FACILITATOR_URL, usdc).mode, 'trusted_real');
  assert.equal(facilitatorPolicyDecision({}, TESTNET_FACILITATOR_URL + '/', usdc).url, TESTNET_FACILITATOR_URL, 'trailing slash canonicalised');
  assert.equal(facilitatorPolicyDecision({}, 'https://x402.org/facilitator', usdc).ok, true);
  for (const u of ['https://evil.example/facilitator', 'http://x402-testnet-facilitator.jaredtechfit.workers.dev', TESTNET_FACILITATOR_URL + '?x=1', 'https://user:pw@x402-testnet-facilitator.jaredtechfit.workers.dev'])
    assert.equal(facilitatorPolicyDecision({}, u, usdc).error, 'untrusted_facilitator', u);
  // The mock stays test-only.
  assert.equal(facilitatorPolicyDecision({}, 'https://x402-mock-facilitator.jaredtechfit.workers.dev', usdc).ok, false);
  assert.equal(facilitatorPolicyDecision({ X402_MOCK_ASSET_MODE: 'enabled' }, 'https://x402-mock-facilitator.jaredtechfit.workers.dev', mock).mode, 'test_mock');
});

test('default: X402_FACILITATOR_URL picks the facilitator; without it, x402.org', () => {
  assert.equal(facilitatorPolicyDecision({ X402_FACILITATOR_URL: TESTNET_FACILITATOR_URL }, '', usdc).url, TESTNET_FACILITATOR_URL);
  assert.equal(facilitatorPolicyDecision({}, '', usdc).url, DEFAULT_FACILITATOR);
  const wr = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(wr, /"X402_FACILITATOR_URL":\s*"https:\/\/x402-testnet-facilitator\.jaredtechfit\.workers\.dev"/, 'deployed default is ours');
  assert.match(wr, /"binding":\s*"TESTNET_FACILITATOR",\s*"service":\s*"x402-testnet-facilitator"/, 'service binding configured');
});

test('binding: the testnet facilitator is reached through TESTNET_FACILITATOR', () => {
  assert.equal(WORKERS_DEV_SERVICE_BINDINGS[new URL(TESTNET_FACILITATOR_URL).hostname], 'TESTNET_FACILITATOR');
  assert.equal(canonicalFacilitatorUrl('https://x402-testnet-facilitator.jaredtechfit.workers.dev/'), TESTNET_FACILITATOR_URL);
});

test('contract: every testnet-facilitator answer is classified as Slop Talk needs', () => {
  const r = (settle, http) => classifyTransferFailure({ ok: false, verify: { isValid: true }, settle, settle_http: http });
  // Refused before broadcast: 200, success:false, no transaction -> nothing sent (Slop Talk closes it as failed).
  for (const reason of ['facilitator_out_of_gas', 'simulation_reverted', 'facilitator_busy', 'send_rejected', 'pay_to_not_allowed', 'authorization_used', 'insufficient_funds', 'relayer_not_configured', 'rpc_unavailable'])
    assert.deepEqual(r({ success: false, errorReason: reason, transaction: '', network: 'base-sepolia' }, 200), { stage: 'settle_refused', nothing_sent: true, reason }, reason);
  // Broadcast (hash present) -> uncertain: the chain decides.
  for (const reason of ['receipt_timeout', 'transaction_reverted'])
    assert.equal(r({ success: false, errorReason: reason, transaction: '0x' + 'ab'.repeat(32), txHash: '0x' + 'ab'.repeat(32) }, 200).nothing_sent, false, reason);
  // Unknown send fate -> 502 -> uncertain.
  assert.equal(r({ success: false, errorReason: 'send_uncertain', transaction: '' }, 502).nothing_sent, false);
  // A crash in the facilitator (500) -> uncertain.
  assert.equal(r({ ok: false, error: 'internal_error' }, 500).nothing_sent, false);
});

// ---- /facilitator-status through the real worker ----
const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys=OFF');
for (const f of readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'));
const prepare = sql => { const bind = (...p) => { const st = db.prepare(sql); return { first: async () => st.get(...p) ?? null, all: async () => ({ results: st.all(...p) }), run: async () => ({ meta: { changes: st.run(...p).changes } }) }; }; return { bind, ...bind() }; };
const baseEnv = { DB: { prepare, batch: async qs => Promise.all(qs.map(q => q.run())) }, MCP_AUTH_TOKEN: 'static', WORKER_NAME: 'x402-sub-agent-mcp', X402_FACILITATOR_URL: TESTNET_FACILITATOR_URL };

test('/facilitator-status relays the facilitator status through the binding', async () => {
  const calls = [];
  const env = { ...baseEnv, TESTNET_FACILITATOR: { fetch: async (u) => { calls.push(String(u)); return new Response(JSON.stringify({ ok: true, relayer: '0xabc', low_balance: false, settles_left_estimate: '25000' })); } } };
  const r = await worker.fetch(new Request('https://x402.test/facilitator-status'), env);
  const d = await r.json();
  assert.equal(r.status, 200);assert.equal(d.relayer, '0xabc');assert.equal(d.via, 'service_binding');assert.equal(d.default_facilitator, TESTNET_FACILITATOR_URL);
  assert.deepEqual(calls, [TESTNET_FACILITATOR_URL + '/status']);
  const nb = await worker.fetch(new Request('https://x402.test/facilitator-status'), baseEnv);
  assert.equal(nb.status, 503);assert.equal((await nb.json()).error, 'testnet_facilitator_not_bound');
  const down = await worker.fetch(new Request('https://x402.test/facilitator-status'), { ...baseEnv, TESTNET_FACILITATOR: { fetch: async () => { throw new Error('boom'); } } });
  assert.equal(down.status, 502);
  const h = await (await worker.fetch(new Request('https://x402.test/health'), baseEnv)).json();
  assert.equal(h.version, '0.3.0');assert.equal(h.facilitator_default, TESTNET_FACILITATOR_URL);
});
