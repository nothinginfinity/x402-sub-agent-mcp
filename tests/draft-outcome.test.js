// execute_action_draft failure classification: record the settle answer (not the verify result) and say whether
// anything can have been sent, on the first answer and on every replay. Real migrations on node:sqlite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import worker from '../worker.js';
import { classifyTransferFailure, failureDetail, outcomeFromDetail } from '../draft-outcome.js';

globalThis.crypto ||= webcrypto;

test('classification: only explicit refusals count as nothing sent', () => {
  // The shape of the Nov 25 Slop Talk board pass (verify passed; /settle said success:false, no transaction, HTTP 200).
  // Its real errorReason was never stored (the bug fixed here); this reason is an illustrative x402 code.
  const nov25 = { ok: false, verify: { isValid: true, payer: '0x5ea0' }, settle: { success: false, errorReason: 'invalid_exact_evm_payload_authorization_valid_before', transaction: '', network: 'base-sepolia' }, settle_http: 200 };
  assert.deepEqual(classifyTransferFailure(nov25), { stage: 'settle_refused', nothing_sent: true, reason: 'invalid_exact_evm_payload_authorization_valid_before' });
  // Refused before signing (preflight / context / wallet / budget): no verify, no settle.
  assert.equal(classifyTransferFailure({ ok: false, error: 'untrusted_facilitator' }).stage, 'refused_before_signing');
  assert.equal(classifyTransferFailure({ ok: false, error_code: 'budget_exceeded' }).nothing_sent, true);
  // Verify failed: settle is never called.
  assert.deepEqual(classifyTransferFailure({ ok: false, error: 'payment verification failed', verify: { isValid: false, invalidReason: 'insufficient_funds' } }), { stage: 'verify_refused', nothing_sent: true, reason: 'insufficient_funds' });
  // Uncertain: a transaction hash, a 5xx, a network failure, a non-JSON reply, nothing at all.
  for (const r of [
    { verify: { isValid: true }, settle: { success: false, transaction: '0x' + 'a'.repeat(64) }, settle_http: 200 },
    { verify: { isValid: true }, settle: { success: false }, settle_http: 502 },
    { verify: { isValid: true }, settle: { raw: 'fetch failed: timeout' }, settle_http: 0 },
    { verify: { isValid: true }, settle: { raw: '<html>' }, settle_http: 200 },
    { verify: { isValid: true }, settle: null, settle_http: 200 },
    null
  ]) assert.equal(classifyTransferFailure(r).nothing_sent, false, JSON.stringify(r));
});

test('stored detail: settle first, round-trips, legacy rows give no classification', () => {
  const r = { verify: { isValid: true }, settle: { success: false, errorReason: 'x' }, settle_http: 200 };
  const d = failureDetail(r, classifyTransferFailure(r));
  const o = JSON.parse(d);
  assert.equal(o.settle.errorReason, 'x', 'the settle answer is kept');assert.equal(o.stage, 'settle_refused');
  assert.deepEqual(outcomeFromDetail(d), { failure_stage: 'settle_refused', nothing_sent: true, reason: 'x' });
  assert.deepEqual(outcomeFromDetail('{"isValid":true,"payer":"0x5ea0"}'), {}, 'the pre-fix format stays unclassified');
  assert.deepEqual(outcomeFromDetail('boom'), {});
  const big = failureDetail({ settle: { success: false, blob: 'z'.repeat(5000) }, settle_http: 200 }, { stage: 'settle_refused', nothing_sent: true, reason: 'r' });
  assert.ok(big.length <= 1500);assert.equal(JSON.parse(big).truncated, true);
});

// ---- replays through the real worker (no transfer is attempted for an existing draft) ----
const db = new DatabaseSync(':memory:');
const migDir = new URL('../migrations/', import.meta.url);
db.exec('PRAGMA foreign_keys=OFF');
for (const f of readdirSync(migDir).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, migDir), 'utf8'));
db.exec('PRAGMA foreign_keys=ON');
const prepare = sql => {
  const bind = (...p) => {
    const st = db.prepare(sql);
    return { first: async () => st.get(...p) ?? null, all: async () => ({ results: st.all(...p) }), run: async () => { const m = st.run(...p); return { meta: { changes: m.changes } }; } };
  };
  return { bind, ...bind() };
};
const STATIC = 'static-admin-token';
const env = { DB: { prepare, batch: async qs => Promise.all(qs.map(q => q.run())) }, MCP_AUTH_TOKEN: STATIC, AFO_X402: 'circle-test-key', CIRCLE_ENTITY_SECRET: 'x', WORKER_NAME: 'x402-sub-agent-mcp' };
async function call(name, args) {
  const r = await worker.fetch(new Request('https://x402.test/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + STATIC }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), env);
  const body = await r.json();
  return body.result ? JSON.parse(body.result.content[0].text) : body;
}
const now = new Date().toISOString();
const row = (id, status, detail) => db.prepare(`INSERT INTO executed_drafts(draft_id,agent_id,status,network,asset,amount_atomic,destination_address,tx_hash,error_detail,created_at,updated_at) VALUES(?,?,?,'base-sepolia','USDC','20000',?,NULL,?,?,?)`).run(id, 'agent-x', status, '0x' + '4'.repeat(40), detail, now, now);
const draft = id => ({ draft: { draft_id: id, kind: 'send', destination_address: '0x' + '4'.repeat(40), amount_atomic: '20000', network: 'base-sepolia', asset: 'USDC' } });

test('replays carry the classification; old rows and exceptions stay uncertain', async () => {
  const refused = { verify: { isValid: true }, settle: { success: false, errorReason: 'nope' }, settle_http: 200 };
  row('d-new', 'failed', failureDetail(refused, classifyTransferFailure(refused)));
  row('d-old', 'failed', '{"isValid":true,"payer":"0x5ea0"}');
  row('d-exc', 'failed', JSON.stringify({ stage: 'exception', nothing_sent: false, reason: 'boom' }));
  let r = await call('execute_action_draft', draft('d-new'));
  assert.equal(r.replayed, true, JSON.stringify(r));assert.equal(r.lifecycle, 'failed');
  assert.equal(r.nothing_sent, true);assert.equal(r.failure_stage, 'settle_refused');assert.equal(r.reason, 'nope');
  r = await call('execute_action_draft', draft('d-old'));
  assert.equal(r.lifecycle, 'failed');assert.equal(r.nothing_sent, undefined, 'legacy rows are not classified');
  r = await call('execute_action_draft', draft('d-exc'));
  assert.equal(r.nothing_sent, false);assert.equal(r.failure_stage, 'exception');
});
