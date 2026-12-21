// admin_provision_agent_wallet (PROVISION_ADMIN_TOKEN): Slop Talk's moderator "Create wallet" button.
// Real migrations on node:sqlite; only Circle's HTTP API is mocked (wallet creation and wallet reads).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto, generateKeyPairSync, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import worker from '../worker.js';

globalThis.crypto ||= webcrypto;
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
const PROVISION = 'a-strong-provision-admin-token-0123456789';
const LIMITS = 'a-strong-limits-admin-token-0123456789';
const STATIC = 'static-admin-token';
const env = { DB: { prepare, batch: async qs => { for (const q of qs) await q.run(); } }, MCP_AUTH_TOKEN: STATIC, PROVISION_ADMIN_TOKEN: PROVISION, LIMITS_ADMIN_TOKEN: LIMITS,
  PROVISION_WALLET_SET_ID: 'set-slop', AFO_X402: 'circle-test-key', CIRCLE_ENTITY_SECRET: 'ab'.repeat(32), WORKER_NAME: 'x402-sub-agent-mcp' };

// ---- mock Circle: public key, wallet creation, wallet reads ----
const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ type: 'spki', format: 'pem' });
const wallets = {}; const created = []; let circleDown = false; let n = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (!u.startsWith('https://api.circle.com/')) return realFetch(url, opts);
  const path = u.replace('https://api.circle.com/v1/w3s', '');
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
  if (path === '/config/entity/publicKey') return json({ data: { publicKey: pem } });
  if (path === '/developer/wallets' && opts.method === 'POST') {
    if (circleDown) return json({ code: 5, message: 'down' }, 503);
    const b = JSON.parse(opts.body); created.push(b);
    const w = { id: randomUUID(), address: '0x' + (++n).toString(16).padStart(40, '0'), blockchain: b.blockchains[0], walletSetId: b.walletSetId };
    wallets[w.id] = w;
    return json({ data: { wallets: [w] } });
  }
  let m;
  if ((m = path.match(/^\/wallets\/([^/]+)$/))) return wallets[m[1]] ? json({ data: { wallet: wallets[m[1]] } }) : json({}, 404);
  return json({}, 404);
};
const sha = v => createHash('sha256').update(v).digest('hex');
async function call(token, name, args, path = '/mcp') {
  const body = path === '/mcp' ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } : { name, arguments: args };
  const r = await worker.fetch(new Request('https://x402.test' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) }), env);
  const j = await r.json();
  const data = path === '/mcp' ? (j.result ? JSON.parse(j.result.content[0].text) : null) : j;
  return { http: r.status, data, raw: JSON.stringify(j) };
}
const provision = args => call(PROVISION, 'admin_provision_agent_wallet', args);
const audit = () => db.prepare(`SELECT * FROM agent_context_audit WHERE capability = 'admin_provision_agent_wallet' ORDER BY created_at`).all();

test('provision: creates one Base Sepolia wallet for a NEW slop- agent with starter limits; the bearer works and is stored only as a hash', async () => {
  const r = await provision({ agent_id: 'slop-jared', display_name: 'Slop Talk jared (testnet)' });
  assert.equal(r.data.ok, true, r.raw);
  assert.equal(created.length, 1); assert.equal(created[0].walletSetId, 'set-slop'); assert.deepEqual(created[0].blockchains, ['BASE-SEPOLIA']); assert.equal(created[0].count, 1);
  assert.equal(r.data.transfer_max_atomic, '20000'); assert.equal(r.data.budget_atomic, '100000'); assert.equal(r.data.network, 'base-sepolia');
  assert.match(r.data.token, /^afo_x402_/); assert.equal(r.data.one_time_reveal, true);
  const cred = db.prepare(`SELECT * FROM agent_credentials WHERE agent_id = 'slop-jared'`).all();
  assert.equal(cred.length, 1); assert.equal(cred[0].credential_key, sha(r.data.token)); assert.ok(!JSON.stringify(cred).includes(r.data.token));
  const perm = db.prepare(`SELECT * FROM agent_permissions WHERE agent_id = 'slop-jared' AND capability = 'circle_gasless_transfer'`).get();
  assert.equal(perm.max_amount_atomic, '20000');
  const bud = db.prepare(`SELECT * FROM agent_budgets WHERE agent_id = 'slop-jared'`).get();
  assert.equal(bud.limit_atomic, '100000'); assert.equal(bud.spent_atomic, '0');
  // The new bearer resolves to its own wallet (the payment path Slop Talk uses).
  const ctx = await call(r.data.token, 'resolve_agent_context', { capability: 'circle_gasless_transfer', network: 'base-sepolia', asset: 'USDC' });
  assert.equal(ctx.data.ok, true, ctx.raw); assert.equal(ctx.data.agent_id, 'slop-jared'); assert.equal(ctx.data.wallet.wallet_address, r.data.wallet_address);
  const a = audit(); assert.equal(a.at(-1).outcome, 'allowed'); assert.ok(!JSON.stringify(a).includes(r.data.token) && !JSON.stringify(a).includes(PROVISION));
});

test('provision: refuses an existing agent (never re-keys or changes it), bad ids, and nothing is created', async () => {
  const before = created.length;
  const ts = new Date().toISOString();
  db.prepare(`INSERT INTO agents(agent_id,display_name,status,created_at,updated_at) VALUES('slop-claude-agent','x','active',?,?)`).run(ts, ts);
  assert.equal((await provision({ agent_id: 'slop-claude-agent' })).data.error_code, 'agent_exists');
  assert.equal((await provision({ agent_id: 'slop-jared' })).data.error_code, 'agent_exists', 'a second press for the same account is refused');
  for (const id of ['claude-pilot', 'slop-', 'slop-X', 'slop-a', 'slop-has space', 'slop-' + 'a'.repeat(70), '']) assert.equal((await provision({ agent_id: id })).data.error_code, 'invalid_agent_id', id);
  assert.equal(created.length, before, 'no wallet was created by a refused call');
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM agent_credentials WHERE agent_id = 'slop-claude-agent'`).get().c, 0);
  assert.ok(audit().some(r => r.outcome === 'denied' && r.error_code === 'agent_exists'));
});

test('provision: Circle failure and a missing wallet set are clean refusals', async () => {
  circleDown = true;
  const r = await provision({ agent_id: 'slop-down-test' });
  circleDown = false;
  assert.equal(r.data.error_code, 'circle_create_failed');
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM agents WHERE agent_id = 'slop-down-test'`).get().c, 0);
  const saved = env.PROVISION_WALLET_SET_ID; delete env.PROVISION_WALLET_SET_ID;
  assert.equal((await provision({ agent_id: 'slop-no-set' })).data.error_code, 'provision_not_configured');
  env.PROVISION_WALLET_SET_ID = saved;
});

test('provision: at most 10 new wallets per UTC day', async () => {
  const already = db.prepare(`SELECT COUNT(*) AS c FROM agent_context_audit WHERE capability = 'admin_provision_agent_wallet' AND outcome = 'allowed'`).get().c;
  for (let i = already; i < 10; i++) assert.equal((await provision({ agent_id: 'slop-day-' + i })).data.ok, true);
  const before = created.length;
  assert.equal((await provision({ agent_id: 'slop-day-over' })).data.error_code, 'daily_limit');
  assert.equal(created.length, before);
});

test('PROVISION_ADMIN_TOKEN can call only admin_provision_agent_wallet (on /mcp and /call); other credentials cannot call it', async () => {
  for (const name of ['admin_assign_agent_wallet', 'admin_set_agent_limits', 'admin_rotate_agent_bearer', 'admin_list_agent_credentials', 'circle_transfer', 'circle_gasless_transfer', 'circle_create_wallets', 'circle_list_wallets', 'resolve_agent_context']) {
    assert.equal((await call(PROVISION, name, { agent_id: 'slop-jared' })).http, 403, name);
    assert.equal((await call(PROVISION, name, { agent_id: 'slop-jared' }, '/call')).http, 403, '/call ' + name);
  }
  const before = created.length;
  assert.notEqual((await call(LIMITS, 'admin_provision_agent_wallet', { agent_id: 'slop-by-limits' })).data?.ok, true, 'the limits key cannot create wallets');
  const st = await call(STATIC, 'admin_provision_agent_wallet', { agent_id: 'slop-by-static' });
  assert.equal(st.data.error_code, 'permission_denied', 'the static token is not provision-admin');
  // An agent's own bearer cannot create wallets.
  const ts = new Date().toISOString();
  db.prepare(`INSERT INTO agent_credentials(id,agent_id,credential_type,credential_key,status,created_at,updated_at) VALUES('c-x','slop-claude-agent','bearer_token',?,'active',?,?)`).run(sha('afo_x402_agent_own_bearer_000001'), ts, ts);
  assert.equal((await call('afo_x402_agent_own_bearer_000001', 'admin_provision_agent_wallet', { agent_id: 'slop-by-agent' })).http, 403);
  assert.equal(created.length, before);
  const via = await call(PROVISION, 'admin_provision_agent_wallet', { agent_id: 'slop-via-call' }, '/call');
  assert.ok(via.http === 200 || via.data.error_code === 'daily_limit' || via.data?.result?.error_code === 'daily_limit', via.raw);
});

test('when PROVISION_ADMIN_TOKEN is not configured, no bearer value can satisfy the provision-admin mode', async () => {
  const saved = env.PROVISION_ADMIN_TOKEN; delete env.PROVISION_ADMIN_TOKEN;
  for (const attempt of ['', 'undefined', 'null', 'guess']) {
    assert.equal((await call(attempt, 'admin_provision_agent_wallet', { agent_id: 'slop-guess' })).http, 401, attempt);
  }
  env.PROVISION_ADMIN_TOKEN = saved;
});
