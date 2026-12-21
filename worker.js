import { classifyTransferFailure, failureDetail, outcomeFromDetail } from './draft-outcome.js';
import { DEFAULT_FACILITATOR, TRUSTED_REAL_FACILITATORS, TEST_ONLY_MOCK_FACILITATORS, WORKERS_DEV_SERVICE_BINDINGS, TESTNET_FACILITATOR_URL, canonicalFacilitatorUrl, facilitatorPolicyDecision } from './facilitators.js';
// x402-sub-agent-mcp
// MCP tool server that manages x402 payment policy (coupons, enterprise
// tiers, internal tokens, protected-route rules) for other AFO Workers,
// and evaluates individual requests against that policy.
//
// This worker does NOT hold private keys and never touches raw payment
// signatures beyond forwarding them to a facilitator's /verify and
// /settle endpoints. It is a policy + bookkeeping layer, not a wallet.
//
// Protocol notes (x402, mid-2026):
//   - 402 response body: { x402Version, error, accepts: PaymentRequirements[] }
//   - Client resend header: X-PAYMENT  (base64 JSON PaymentPayload)
//   - Server success header: X-PAYMENT-RESPONSE (base64 JSON settlement)
//   - Facilitator: POST /verify, POST /settle, GET /supported
// Always re-check https://github.com/x402-foundation/x402 before relying
// on this for real mainnet money movement — the protocol is still young
// and facilitator wire formats vary slightly between providers.

const VERSION = '0.3.0';
const WORKER = 'x402-sub-agent-mcp';
const X402_VERSION = 1;

// Known ERC-20 addresses for convenience auto-fill. Always verify against
// https://developers.circle.com/stablecoins/usdc-contract-addresses before
// trusting these for mainnet traffic — one wrong character loses funds.
const KNOWN_ASSETS = {
  'base:USDC': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  'base-sepolia:USDC': '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
};

// Public RPC endpoints used only for the optional balance pre-check in
// evaluateRequest() below. Best-effort and read-only — never used for
// anything that requires trust (verification/settlement always goes
// through the facilitator). A network with no entry here just skips the
// pre-check and relies on the facilitator's /verify as V1 always did.
const KNOWN_RPCS = {
  'base': 'https://mainnet.base.org',
  'base-sepolia': 'https://sepolia.base.org'
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id'
};

function j(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...CORS, 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store' }
  });
}

async function readJson(req) {
  try { return await req.json(); } catch { return {}; }
}

function clean(v) { return String(v == null ? '' : v).trim(); }
function bool01(v) { return v ? 1 : 0; }
function nowIso() { return new Date().toISOString(); }
function uid(prefix) { return (prefix ? prefix + '_' : '') + crypto.randomUUID().replace(/-/g, '').slice(0, 20); }
function limitNum(v, dflt, min, max) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : dflt;
}

function randomCode(prefix) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 8; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return (prefix || 'CPN') + '-' + out;
}

// ---- route pattern matching ------------------------------------------
// Supports exact paths and trailing/embedded `*` glob wildcards, e.g.
// "/api/premium/*" or "/datasets/*/download".
function matchPattern(pattern, path) {
  if (!pattern) return false;
  if (pattern === '*') return true;
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$').test(path);
}

// ---- money helpers ------------------------------------------------------
// USD-decimal convenience -> smallest-unit atomic string (default 6dp, USDC).
function toAtomic(usd, decimals) {
  const d = Number.isFinite(decimals) ? decimals : 6;
  const n = Number(usd);
  if (!Number.isFinite(n) || n < 0) throw new Error('price_usd must be a non-negative number');
  return BigInt(Math.round(n * Math.pow(10, d))).toString();
}

// ---- strict USDC decimal -> atomic (Phase 3; money-safe, integer math only) ----
// The legacy toAtomic() above uses Number()/Math.round and is fine for server-set
// prices, but the budget comes from a human text field so it is parsed strictly
// with integer math (no float). Accepts "5", "5.0", "0.50", up to 6 dp. Rejects
// empty, signs, exponents, >6 dp, zero, and non-numeric. Returns a decimal atomic
// STRING; throws on invalid so callers can re-render consent with an error.
function parseUsdcToAtomicStrict(input) {
  const s = clean(input);
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error('budget must be a decimal USDC amount with up to 6 decimal places');
  const [whole, frac = ''] = s.split('.');
  const fracPadded = (frac + '000000').slice(0, 6);
  const atomic = BigInt(whole) * 1000000n + BigInt(fracPadded || '0');
  if (atomic <= 0n) throw new Error('budget must be greater than zero');
  return atomic.toString();
}

// ---- Phase 3 budget constants (testnet pilot; named + server-side) ----
// Lifetime budget = cumulative authority (total exposure). Per-transfer cap =
// instantaneous authority (max single circle_gasless_transfer). Atomic strings.
const BUDGET_DEFAULT_LIFETIME_ATOMIC = '5000000';   // 5.00 USDC default lifetime
const BUDGET_MAX_LIFETIME_ATOMIC     = '50000000';  // 50.00 USDC hard ceiling
const BUDGET_DEFAULT_TRANSFER_ATOMIC = '500000';    // 0.50 USDC default per-transfer
const LIMITS_MAX_TRANSFER_ATOMIC     = '5000000';   // 5.00 USDC hard ceiling for admin_set_agent_limits
// Per-transfer authority is DERIVED (min(default, lifetime)), never a second
// consent input, and never raised implicitly on re-consent.

// ---- trusted client-family identity (Phase 3) ----
// Family derives from the REGISTERED redirect_uri host (exact-matched and
// delivered-to during the OAuth flow), NEVER the self-reported client_name.
// Keyed on registrable domain: host === domain OR host endsWith "." + domain,
// so vendor subdomains (Perplexity's www./enterprise./staging.) resolve while
// lookalikes (evilperplexity.com, perplexity.com.evil.com) do NOT. Unknown or
// mixed hosts -> null -> client is isolated per client_id and cannot collide
// with a trusted family bucket.
const CLIENT_FAMILY_BY_DOMAIN = {
  'claude.ai':      'claude',
  'chatgpt.com':    'chatgpt',
  'perplexity.ai':  'perplexity',
  'perplexity.com': 'perplexity',
};
function familyForHost(host) {
  const h = String(host || '').toLowerCase();
  for (const dom in CLIENT_FAMILY_BY_DOMAIN) {
    if (h === dom || h.endsWith('.' + dom)) return CLIENT_FAMILY_BY_DOMAIN[dom];
  }
  return null;
}
function clientRedirectHosts(client) {
  let uris = [];
  try { uris = JSON.parse((client && client.redirect_uris) || '[]'); } catch (_) { uris = []; }
  const hosts = [];
  for (const u of uris) { try { hosts.push(new URL(u).host.toLowerCase()); } catch (_) {} }
  return hosts;
}
// Unanimous, known, non-null family only. One foreign/unknown host -> null.
function resolveClientFamily(client) {
  const hosts = clientRedirectHosts(client);
  if (!hosts.length) return null;
  const fams = new Set(hosts.map(familyForHost));
  if (fams.size !== 1) return null;
  return [...fams][0] || null;
}
// The ONE identity helper used by BOTH the read side (authCredentialEvidence)
// and the write side (/token binding), so they cannot drift. Discriminator is
// namespaced ('fam:'/'cid:') so a client_id string can never collide with a
// family bucket. legacy_key is the pre-Phase-3 subject-only shape, returned
// only to support dual-read during rollout.
async function oauthIdentityKeys(subject, client) {
  const subj = clean(subject);
  const family = resolveClientFamily(client);
  const discriminator = family ? ('fam:' + family) : ('cid:' + clean(client && client.client_id));
  const credential_key = await sha256Hex(subj + ':' + discriminator);
  const legacy_key = await sha256Hex(subj);
  return { family, discriminator, credential_key, legacy_key };
}

// ---- Phase 3: non-escalation budget policy (OAuth re-consent) ----
// OAuth re-consent may REDUCE authority but never INCREASE it; increases require
// an admin operation. Given the identity's current active lifetime budget (row
// or null) and the operator's requested atomic budget, decide what to write:
//   * no existing binding -> use requested
//   * requested == current -> idempotent allow
//   * requested <  current -> allow, but never below spent; clamp per-transfer
//   * requested >  current -> refuse: budget_escalation_requires_admin
// Never resets/decreases spent. Never raises per-transfer implicitly.
function resolveBudgetForBinding(requestedAtomicStr, currentBudget) {
  const req = BigInt(requestedAtomicStr);
  const deriveTransfer = (lifetime) => {
    let t = BigInt(BUDGET_DEFAULT_TRANSFER_ATOMIC);
    if (t > lifetime) t = lifetime;
    if (t > BigInt(BUDGET_MAX_LIFETIME_ATOMIC)) t = BigInt(BUDGET_MAX_LIFETIME_ATOMIC);
    return t.toString();
  };
  if (!currentBudget) return { ok: true, budget_atomic: req.toString(), transfer_max_atomic: deriveTransfer(req) };
  const cur = BigInt(currentBudget.limit_atomic);
  const spent = BigInt(currentBudget.spent_atomic || '0');
  if (req === cur) return { ok: true, budget_atomic: cur.toString(), transfer_max_atomic: deriveTransfer(cur) };
  if (req > cur) return { ok: false, error: 'budget_escalation_requires_admin', detail: 'the requested lifetime budget exceeds the current authorization; an administrator must approve a higher allowance' };
  if (req < spent) return { ok: false, error: 'budget_below_spent', detail: 'the requested lifetime budget is below the amount already spent on this binding' };
  return { ok: true, budget_atomic: req.toString(), transfer_max_atomic: deriveTransfer(req) };
}

// ---- Phase 3: statement builders (compose into ONE db.batch) ----
// Split out of upsertAgentWallet so its context writes and the credential write
// compose into a single atomic batch on the OAuth path. NO budget-escalation
// policy here -- callers enforce that upstream via resolveBudgetForBinding.
function buildAgentWalletStatements(db, p, ts) {
  return [
    db.prepare(`INSERT INTO agents (agent_id, display_name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET display_name = excluded.display_name, status = 'active', updated_at = excluded.updated_at`).bind(p.agent_id, p.display_name, ts, ts),
    db.prepare(`INSERT INTO agent_wallets (id, agent_id, wallet_id, wallet_address, network, asset, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
      ON CONFLICT(wallet_id, network, asset) WHERE status = 'active' DO UPDATE SET wallet_address = excluded.wallet_address, updated_at = excluded.updated_at
      WHERE agent_wallets.agent_id = excluded.agent_id`).bind(uid('awlt'), p.agent_id, p.wallet_id, p.wallet_address, p.network, p.asset, ts, ts),
    db.prepare(`INSERT INTO agent_permissions (id, agent_id, capability, effect, network, asset, max_amount_atomic, created_at, updated_at) VALUES (?, ?, 'resolve_agent_context', 'allow', ?, ?, '0', ?, ?)
      ON CONFLICT(agent_id, capability, effect, COALESCE(network, ''), COALESCE(asset, '')) DO UPDATE SET max_amount_atomic = excluded.max_amount_atomic, updated_at = excluded.updated_at`).bind(uid('aperm'), p.agent_id, p.network, p.asset, ts, ts),
    db.prepare(`INSERT INTO agent_permissions (id, agent_id, capability, effect, network, asset, max_amount_atomic, created_at, updated_at) VALUES (?, ?, 'circle_gasless_transfer', 'allow', ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, capability, effect, COALESCE(network, ''), COALESCE(asset, '')) DO UPDATE SET max_amount_atomic = excluded.max_amount_atomic, updated_at = excluded.updated_at`).bind(uid('aperm'), p.agent_id, p.network, p.asset, p.transfer_max_atomic, ts, ts),
    db.prepare(`INSERT INTO agent_budgets (id, agent_id, network, asset, period, limit_atomic, spent_atomic, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'lifetime', ?, '0', 'active', ?, ?)
      ON CONFLICT(agent_id, network, asset, period) WHERE status = 'active' DO UPDATE SET limit_atomic = excluded.limit_atomic, updated_at = excluded.updated_at`).bind(uid('abud'), p.agent_id, p.network, p.asset, p.budget_atomic, ts, ts),
  ];
}
function buildCredentialStatements(db, p, ts) {
  return [
    db.prepare(`INSERT INTO agent_credentials (id, agent_id, credential_type, credential_key, status, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
      ON CONFLICT(credential_type, credential_key) DO UPDATE SET status = 'active', metadata_json = excluded.metadata_json, updated_at = excluded.updated_at
      WHERE agent_credentials.agent_id = excluded.agent_id`).bind(uid('acred'), p.agent_id, p.credential_type, p.credential_key, p.metadata_json, ts, ts),
  ];
}

function assetAddress(network, asset, override) {
  if (override) return override;
  return KNOWN_ASSETS[network + ':' + asset] || null;
}

// ---- address validation --------------------------------------------
// Strict hex-format check only: 0x + exactly 40 hex chars, and not the
// null address. This is NOT full EIP-55 checksum verification — that
// needs Keccak-256, which isn't in Workers' Web Crypto and would mean
// pulling in a crypto library, breaking this worker's intentional
// zero-dependency, single-file design. Format validation still catches
// the realistic failure modes: wrong length, missing 0x, stray
// whitespace, non-hex characters, pasting the wrong kind of string
// entirely. It will NOT catch a single transposed character that keeps
// valid hex shape and case — only a real checksum library catches that.
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const NULL_ADDRESS = '0x0000000000000000000000000000000000000000';

function assertValidAddress(value, label) {
  const v = clean(value);
  if (!ADDRESS_RE.test(v)) {
    throw new Error(`${label} must be a 0x-prefixed 40-hex-character address (got: ${v || '(empty)'})`);
  }
  if (v.toLowerCase() === NULL_ADDRESS) {
    throw new Error(`${label} cannot be the null address (0x000...000) — this is almost always a mistake`);
  }
  return v;
}

function assertValidAddressIfPresent(value, label) {
  const v = clean(value);
  return v ? assertValidAddress(v, label) : null;
}

// ---- D1 helpers -----------------------------------------------------
function requireDb(env) {
  if (!env.DB) throw new Error('D1 binding DB is not configured on this Worker');
  return env.DB;
}
async function dbAll(env, sql, params = []) {
  const res = await requireDb(env).prepare(sql).bind(...params).all();
  return res.results || [];
}
async function dbFirst(env, sql, params = []) {
  return await requireDb(env).prepare(sql).bind(...params).first();
}
async function dbRun(env, sql, params = []) {
  return await requireDb(env).prepare(sql).bind(...params).run();
}

// =======================================================================
// Agent Context Phase 1
// =======================================================================
function agentContextError(code, detail, extra) {
  return { ok: false, error: code, error_code: code, detail: detail || code, ...(extra || {}) };
}

async function writeAgentContextAudit(env, context, outcome, errorCode, fields) {
  const f = fields || {};
  const credential = context && context.credential;
  const agent = context && context.agent;
  const wallet = context && context.wallet;
  try {
    await dbRun(env, `INSERT INTO agent_context_audit
      (id, agent_id, credential_type, credential_key, capability, outcome, error_code,
       wallet_address, network, asset, amount_atomic, detail, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      uid('acx'), agent && agent.agent_id || null,
      credential && credential.type || f.credential_type || null,
      credential && credential.key || f.credential_key || null,
      context && context.capability || f.capability || null,
      outcome, errorCode || null,
      wallet && wallet.wallet_address || f.wallet_address || null,
      context && context.network || f.network || null,
      context && context.asset || f.asset || null,
      context && context.amount_atomic || f.amount_atomic || null,
      f.detail || null, nowIso()
    ]);
  } catch (e) { /* audit must not replace the primary result */ }
}

async function authCredentialEvidence(authContext, env) {
  if (!authContext || !authContext.ok) return null;
  if (authContext.mode === 'oauth' && authContext.subject) {
    // Phase 3 dual-read: primary key = sha256(subject:discriminator) where the
    // discriminator is the trusted client-family (or client_id fallback);
    // legacy_key = pre-Phase-3 subject-only sha256(subject), still accepted so
    // bindings written before the family scheme keep resolving during rollout.
    // env may be absent for very early callers -> degrade to legacy-only (safe).
    let clientRow = null;
    if (env && authContext.client_id) {
      try { clientRow = await dbFirst(env, 'SELECT * FROM oauth_clients WHERE client_id = ?', [authContext.client_id]); } catch (_) { clientRow = null; }
    }
    if (env) {
      const keys = await oauthIdentityKeys(authContext.subject, clientRow || { client_id: authContext.client_id, redirect_uris: '[]' });
      return { type: 'oauth_subject_sha256', key: keys.credential_key, legacy_key: keys.legacy_key, caller_id: (authContext.driver || 'oauth') + ':' + keys.credential_key.slice(0, 16) };
    }
    const digest = await sha256Hex(clean(authContext.subject));
    return { type: 'oauth_subject_sha256', key: digest, legacy_key: digest, caller_id: (authContext.driver || 'oauth') + ':' + digest.slice(0, 16) };
  }
  if ((authContext.mode === 'static' || authContext.mode === 'agent') && authContext.raw_token) {
    const digest = await sha256Hex(authContext.raw_token);
    const driver = authContext.driver || (authContext.mode === 'agent' ? 'agent' : 'claude');
    return { type: 'bearer_token', key: digest, caller_id: driver + ':' + digest.slice(0, 16) };
  }
  return null;
}

function randomBearerToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return 'afo_x402_' + encoded;
}

async function upsertAgentWallet(env, input) {
  const a = input || {};
  const agentId = clean(a.agent_id);
  const displayName = clean(a.display_name) || agentId;
  const walletId = clean(a.wallet_id);
  const network = (clean(a.network) || DEFAULT_CIRCLE_BLOCKCHAIN).toLowerCase();
  const asset = (clean(a.asset) || 'USDC').toUpperCase();
  const budgetAtomic = clean(a.budget_atomic);
  const transferMaxAtomic = clean(a.transfer_max_atomic) || budgetAtomic;
  if (!agentId) throw new Error('agent_id is required');
  if (!walletId) throw new Error('wallet_id is required');
  if (!/^[0-9a-fA-F-]{36}$/.test(walletId)) throw new Error('wallet_id must be a Circle UUID');
  if (!/^\d+$/.test(budgetAtomic) || BigInt(budgetAtomic) <= 0n) throw new Error('budget_atomic must be a positive atomic-unit integer string');
  if (!/^\d+$/.test(transferMaxAtomic) || BigInt(transferMaxAtomic) <= 0n || BigInt(transferMaxAtomic) > BigInt(budgetAtomic)) throw new Error('transfer_max_atomic must be positive and no greater than budget_atomic');
  const walletRecord = await circleGetWallet(env, walletId);
  const walletAddress = assertValidAddress(walletRecord.address, 'wallet address');
  if (clean(walletRecord.blockchain).toLowerCase() !== network) throw new Error('wallet network does not match requested network');
  const walletConflict = await dbFirst(env, `SELECT agent_id FROM agent_wallets WHERE status = 'active' AND network = ? AND asset = ? AND (wallet_id = ? OR lower(wallet_address) = lower(?))`, [network, asset, walletId, walletAddress]);
  if (walletConflict && walletConflict.agent_id !== agentId) {
    const failure = agentContextError('wallet_conflict', 'wallet is already assigned to another active agent', { agent_id: walletConflict.agent_id });
    await writeAgentContextAudit(env, { agent: { agent_id: agentId }, wallet: { wallet_address: walletAddress }, capability: 'admin_assign_agent_wallet', network, asset }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  const ts = nowIso();
  const db = requireDb(env);
  await db.batch([
    db.prepare(`INSERT INTO agents (agent_id, display_name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET display_name = excluded.display_name, status = 'active', updated_at = excluded.updated_at`).bind(agentId, displayName, ts, ts),
    db.prepare(`INSERT INTO agent_wallets (id, agent_id, wallet_id, wallet_address, network, asset, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
      ON CONFLICT(wallet_id, network, asset) WHERE status = 'active' DO UPDATE SET wallet_address = excluded.wallet_address, updated_at = excluded.updated_at
      WHERE agent_wallets.agent_id = excluded.agent_id`).bind(uid('awlt'), agentId, walletId, walletAddress, network, asset, ts, ts),
    db.prepare(`INSERT INTO agent_permissions (id, agent_id, capability, effect, network, asset, max_amount_atomic, created_at, updated_at) VALUES (?, ?, 'resolve_agent_context', 'allow', ?, ?, '0', ?, ?)
      ON CONFLICT(agent_id, capability, effect, COALESCE(network, ''), COALESCE(asset, '')) DO UPDATE SET max_amount_atomic = excluded.max_amount_atomic, updated_at = excluded.updated_at`).bind(uid('aperm'), agentId, network, asset, ts, ts),
    db.prepare(`INSERT INTO agent_permissions (id, agent_id, capability, effect, network, asset, max_amount_atomic, created_at, updated_at) VALUES (?, ?, 'circle_gasless_transfer', 'allow', ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, capability, effect, COALESCE(network, ''), COALESCE(asset, '')) DO UPDATE SET max_amount_atomic = excluded.max_amount_atomic, updated_at = excluded.updated_at`).bind(uid('aperm'), agentId, network, asset, transferMaxAtomic, ts, ts),
    db.prepare(`INSERT INTO agent_budgets (id, agent_id, network, asset, period, limit_atomic, spent_atomic, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'lifetime', ?, '0', 'active', ?, ?)
      ON CONFLICT(agent_id, network, asset, period) WHERE status = 'active' DO UPDATE SET limit_atomic = excluded.limit_atomic, updated_at = excluded.updated_at`).bind(uid('abud'), agentId, network, asset, budgetAtomic, ts, ts)
  ]);
  const result = { ok: true, agent_id: agentId, wallet_id: walletId, wallet_address: walletAddress, network, asset, budget_atomic: budgetAtomic, transfer_max_atomic: transferMaxAtomic };
  await writeAgentContextAudit(env, { agent: { agent_id: agentId }, wallet: { wallet_address: walletAddress }, capability: 'admin_assign_agent_wallet', network, asset }, 'allowed', null, { detail: 'agent wallet assigned idempotently' });
  return result;
}

async function attachAgentCredential(env, input) {
  const a = input || {};
  const agentId = clean(a.agent_id);
  const credentialType = clean(a.credential_type) || 'bearer_token';
  const credentialKey = clean(a.credential_key);
  if (!agentId) throw new Error('agent_id is required');
  if (!credentialKey) throw new Error('credential_key is required');
  const agent = await dbFirst(env, `SELECT * FROM agents WHERE agent_id = ? AND status = 'active'`, [agentId]);
  if (!agent) {
    const failure = agentContextError('unknown_agent', 'active agent does not exist', { agent_id: agentId });
    await writeAgentContextAudit(env, { agent: { agent_id: agentId }, credential: { type: credentialType, key: credentialKey }, capability: 'attach_agent_credential' }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  const existing = await dbFirst(env, `SELECT * FROM agent_credentials WHERE credential_type = ? AND credential_key = ?`, [credentialType, credentialKey]);
  if (existing && existing.agent_id !== agentId) {
    const failure = agentContextError('ambiguous_identity', 'credential is already attached to another agent', { agent_id: existing.agent_id });
    await writeAgentContextAudit(env, { agent, credential: { type: credentialType, key: credentialKey }, capability: 'attach_agent_credential' }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  const ts = nowIso();
  await dbRun(env, `INSERT INTO agent_credentials (id, agent_id, credential_type, credential_key, status, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
    ON CONFLICT(credential_type, credential_key) DO UPDATE SET status = 'active', metadata_json = excluded.metadata_json, updated_at = excluded.updated_at
    WHERE agent_credentials.agent_id = excluded.agent_id`, [uid('acred'), agentId, credentialType, credentialKey, JSON.stringify(a.metadata || { source: 'admin_assign_agent_wallet', fingerprint: 'sha256' }), ts, ts]);
  await writeAgentContextAudit(env, { agent, credential: { type: credentialType, key: credentialKey }, capability: 'attach_agent_credential' }, 'allowed', null, { detail: 'agent credential attached idempotently' });
  return { ok: true, agent_id: agentId, credential_type: credentialType, credential_fingerprint: credentialKey };
}

async function adminAssignAgentWallet(env, a, authContext) {
  if (!authContext || !authContext.ok || authContext.mode !== 'oauth' || !(authContext.scope || []).includes(OAUTH_ADMIN_SCOPE)) {
    return agentContextError('permission_denied', 'OAuth mcp:admin authentication is required');
  }
  const assigned = await upsertAgentWallet(env, a);
  if (!assigned.ok) return assigned;
  const rawToken = randomBearerToken();
  const fingerprint = await sha256Hex(rawToken);
  const attached = await attachAgentCredential(env, { agent_id: assigned.agent_id, credential_type: 'bearer_token', credential_key: fingerprint, metadata: { source: 'admin_assign_agent_wallet', fingerprint: 'sha256' } });
  if (!attached.ok) return attached;
  return { ...assigned, credential_type: attached.credential_type, credential_fingerprint: fingerprint, token: rawToken, one_time_reveal: true };
}

// Credential-only recovery/rotation path. Unlike admin_assign_agent_wallet this MUST NOT
// rewrite wallet assignment, permissions, budgets, spent amounts, or OAuth bindings. The raw
// token is returned once; only its SHA-256 fingerprint is persisted. Rotation is atomic so
// callers never observe a state with both the old and new bearer active.
// Narrowly extends authority beyond OAUTH_ADMIN_SCOPE to the separate CONSOLE_ADMIN_PASSWORD
// secret (mode 'console_credential_admin'), used ONLY by these two credential-hygiene tools --
// never by admin_assign_agent_wallet/admin_bind_caller/admin_bind_oauth_identity, which remain
// OAuth mcp:admin-only.
function isCredentialAdminAuthorized(authContext) {
  return !!(authContext && authContext.ok && (
    (authContext.mode === 'oauth' && (authContext.scope || []).includes(OAUTH_ADMIN_SCOPE)) ||
    authContext.mode === 'console_credential_admin'
  ));
}

// ---- admin_set_agent_limits: change an existing agent's cap and/or budget (testnet only) ----
// Updates only agent_permissions.max_amount_atomic (circle_gasless_transfer, allow) and the
// active lifetime agent_budgets.limit_atomic. Never creates wallets or permissions, never
// changes spent_atomic, credentials or bindings. Hard ceilings: budget <= BUDGET_MAX_LIFETIME_ATOMIC,
// cap <= LIMITS_MAX_TRANSFER_ATOMIC and <= budget; budget >= spent. Every attempt is audited.
function isLimitsAdminAuthorized(authContext) {
  return !!(authContext && authContext.ok && (
    (authContext.mode === 'oauth' && (authContext.scope || []).includes(OAUTH_ADMIN_SCOPE)) ||
    authContext.mode === 'limits_admin'
  ));
}
async function adminSetAgentLimits(env, a, authContext) {
  if (!isLimitsAdminAuthorized(authContext)) {
    return agentContextError('permission_denied', 'OAuth mcp:admin or limits-admin authentication is required');
  }
  const agentId = clean(a && a.agent_id);
  const network = clean(a && a.network) || 'base-sepolia';
  const asset = clean(a && a.asset) || 'USDC';
  const via = authContext.mode === 'limits_admin' ? 'limits_admin' : 'oauth_admin';
  const deny = async (code, detail, extra) => {
    await writeAgentContextAudit(env, { agent: { agent_id: agentId || null }, capability: 'admin_set_agent_limits', network, asset }, 'denied', code, { detail: detail + ' (via=' + via + ')' });
    return agentContextError(code, detail, extra);
  };
  if (!agentId) return deny('invalid_request', 'agent_id is required');
  if (network !== 'base-sepolia' || asset !== 'USDC') return deny('testnet_only', 'limits can only be changed for USDC on base-sepolia');
  const isAtomic = v => typeof v === 'string' && /^[0-9]{1,18}$/.test(v) && BigInt(v) > 0n;
  const wantTransfer = a && a.transfer_max_atomic != null && a.transfer_max_atomic !== '' ? String(a.transfer_max_atomic) : null;
  const wantBudget = a && a.budget_atomic != null && a.budget_atomic !== '' ? String(a.budget_atomic) : null;
  if (!wantTransfer && !wantBudget) return deny('invalid_request', 'transfer_max_atomic or budget_atomic is required');
  if ((wantTransfer && !isAtomic(wantTransfer)) || (wantBudget && !isAtomic(wantBudget))) return deny('invalid_amount', 'amounts are positive integers in atomic units (6 decimals)');
  const agent = await dbFirst(env, `SELECT * FROM agents WHERE agent_id = ? AND status = 'active'`, [agentId]);
  if (!agent) return deny('unknown_agent', 'active agent does not exist', { agent_id: agentId });
  const perm = await dbFirst(env, `SELECT * FROM agent_permissions WHERE agent_id = ? AND capability = 'circle_gasless_transfer' AND effect = 'allow' AND network = ? AND asset = ?`, [agentId, network, asset]);
  const budget = await dbFirst(env, `SELECT * FROM agent_budgets WHERE agent_id = ? AND network = ? AND asset = ? AND period = 'lifetime' AND status = 'active'`, [agentId, network, asset]);
  if (!perm || !budget) return deny('no_wallet_limits', 'this agent has no transfer permission and active budget to change; assign a wallet first', { agent_id: agentId });
  const before = { transfer_max_atomic: String(perm.max_amount_atomic ?? '0'), budget_atomic: String(budget.limit_atomic), spent_atomic: String(budget.spent_atomic || '0') };
  const nextBudget = BigInt(wantBudget || before.budget_atomic);
  const nextTransfer = BigInt(wantTransfer || before.transfer_max_atomic);
  if (nextBudget > BigInt(BUDGET_MAX_LIFETIME_ATOMIC)) return deny('budget_above_ceiling', 'budget may be at most ' + BUDGET_MAX_LIFETIME_ATOMIC + ' atomic', { max_budget_atomic: BUDGET_MAX_LIFETIME_ATOMIC });
  if (nextBudget < BigInt(before.spent_atomic)) return deny('budget_below_spent', 'budget can\'t be lower than what is already spent', { spent_atomic: before.spent_atomic });
  if (nextTransfer > BigInt(LIMITS_MAX_TRANSFER_ATOMIC)) return deny('transfer_above_ceiling', 'per-transfer cap may be at most ' + LIMITS_MAX_TRANSFER_ATOMIC + ' atomic', { max_transfer_atomic: LIMITS_MAX_TRANSFER_ATOMIC });
  if (nextTransfer > nextBudget) return deny('transfer_above_budget', 'the per-transfer cap can\'t be higher than the budget');
  const ts = nowIso();
  await env.DB.batch([
    env.DB.prepare(`UPDATE agent_permissions SET max_amount_atomic = ?, updated_at = ? WHERE id = ?`).bind(nextTransfer.toString(), ts, perm.id),
    env.DB.prepare(`UPDATE agent_budgets SET limit_atomic = ?, updated_at = ? WHERE id = ?`).bind(nextBudget.toString(), ts, budget.id)
  ]);
  const after = { transfer_max_atomic: nextTransfer.toString(), budget_atomic: nextBudget.toString(), spent_atomic: before.spent_atomic };
  await writeAgentContextAudit(env, { agent, capability: 'admin_set_agent_limits', network, asset }, 'allowed', null, {
    detail: 'limits changed (via=' + via + ') transfer ' + before.transfer_max_atomic + '->' + after.transfer_max_atomic + ', budget ' + before.budget_atomic + '->' + after.budget_atomic
  });
  return { ok: true, agent_id: agentId, network, asset, before, after };
}

// ---- admin_provision_agent_wallet: create ONE new testnet wallet for a NEW Slop Talk account ----
// Slop Talk's moderator "Create wallet" button (2026-12-21, Jared: "Build the button"). Creates one Circle wallet on
// Base Sepolia in the configured wallet set (var PROVISION_WALLET_SET_ID), assigns it to a NEW agent_id with the fixed
// starter limits (0.02 USDC per transfer, 0.10 USDC lifetime budget; raise them later with admin_set_agent_limits),
// and returns a fresh bearer ONCE (only its SHA-256 is stored). It never re-keys or changes an existing agent, never
// moves money and never funds a wallet. Authority: OAuth mcp:admin, or the separate PROVISION_ADMIN_TOKEN secret
// (mode 'provision_admin'), which is allow-listed to this one tool and limited to agent ids that start with "slop-",
// to PROVISION_DAILY_MAX wallets per UTC day. Every attempt is audited without the token.
const PROVISION_TRANSFER_ATOMIC = '20000';   // 0.02 USDC starter per-transfer cap
const PROVISION_BUDGET_ATOMIC   = '100000';  // 0.10 USDC starter lifetime budget
const PROVISION_DAILY_MAX       = 10;
const PROVISION_AGENT_ID        = /^slop-[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/;
function isProvisionAdminAuthorized(authContext) {
  return !!(authContext && authContext.ok && (
    (authContext.mode === 'oauth' && (authContext.scope || []).includes(OAUTH_ADMIN_SCOPE)) ||
    authContext.mode === 'provision_admin'
  ));
}
async function adminProvisionAgentWallet(env, a, authContext) {
  if (!isProvisionAdminAuthorized(authContext)) {
    return agentContextError('permission_denied', 'OAuth mcp:admin or provision-admin authentication is required');
  }
  const agentId = clean(a && a.agent_id).toLowerCase();
  const displayName = clean(a && a.display_name).slice(0, 80) || agentId;
  const via = authContext.mode === 'provision_admin' ? 'provision_admin' : 'oauth_admin';
  const network = 'base-sepolia', asset = 'USDC';
  const deny = async (code, detail, extra) => {
    await writeAgentContextAudit(env, { agent: { agent_id: agentId || null }, capability: 'admin_provision_agent_wallet', network, asset }, 'denied', code, { detail: detail + ' (via=' + via + ')' });
    return agentContextError(code, detail, extra);
  };
  if (!PROVISION_AGENT_ID.test(agentId)) return deny('invalid_agent_id', 'agent_id must be "slop-" plus 3-60 lowercase letters, digits or hyphens');
  const walletSetId = clean(env.PROVISION_WALLET_SET_ID);
  if (!walletSetId) return deny('provision_not_configured', 'PROVISION_WALLET_SET_ID is not set on this Worker');
  // A new account only: never touch an agent that exists, active or not.
  const existing = await dbFirst(env, `SELECT agent_id, status FROM agents WHERE agent_id = ?`, [agentId]);
  if (existing) return deny('agent_exists', 'this agent_id already exists; change its limits with admin_set_agent_limits or its key with admin_rotate_agent_bearer', { agent_id: agentId });
  const since = new Date(); since.setUTCHours(0, 0, 0, 0);
  const today = await dbFirst(env, `SELECT COUNT(*) AS n FROM agent_context_audit WHERE capability = 'admin_provision_agent_wallet' AND outcome = 'allowed' AND created_at >= ?`, [since.toISOString()]);
  if (Number(today && today.n || 0) >= PROVISION_DAILY_MAX) return deny('daily_limit', 'at most ' + PROVISION_DAILY_MAX + ' wallets can be created per UTC day');
  // 1. One new Circle wallet on Base Sepolia.
  let walletId = null;
  try {
    const created = await circleCreateWallets(env, { wallet_set_id: walletSetId, blockchain: DEFAULT_CIRCLE_BLOCKCHAIN, count: 1 });
    const w = created && created.result && created.result.data && created.result.data.wallets && created.result.data.wallets[0];
    walletId = w && clean(w.id);
    if (!created.ok || !walletId) return deny('circle_create_failed', 'Circle did not create a wallet (HTTP ' + (created && created.http_status) + ')');
  } catch (e) {
    return deny('circle_create_failed', 'Circle did not create a wallet: ' + String(e && e.message || e).slice(0, 160));
  }
  // 2. Assign it with the starter limits (re-reads the wallet from Circle and checks its network).
  let assigned;
  try {
    assigned = await upsertAgentWallet(env, { agent_id: agentId, display_name: displayName, wallet_id: walletId, network, asset, budget_atomic: PROVISION_BUDGET_ATOMIC, transfer_max_atomic: PROVISION_TRANSFER_ATOMIC });
  } catch (e) {
    return deny('assign_failed', 'wallet ' + walletId + ' was created but not assigned: ' + String(e && e.message || e).slice(0, 160), { wallet_id: walletId });
  }
  if (!assigned.ok) return deny(assigned.error_code || 'assign_failed', assigned.detail || 'wallet not assigned', { wallet_id: walletId });
  // 3. A fresh bearer, shown once; only its fingerprint is kept.
  const rawToken = randomBearerToken();
  const fingerprint = await sha256Hex(rawToken);
  const attached = await attachAgentCredential(env, { agent_id: agentId, credential_type: 'bearer_token', credential_key: fingerprint, metadata: { source: 'admin_provision_agent_wallet', via, fingerprint: 'sha256' } });
  if (!attached.ok) return deny(attached.error_code || 'credential_failed', attached.detail || 'bearer not attached', { wallet_id: walletId });
  await writeAgentContextAudit(env, { agent: { agent_id: agentId }, wallet: { wallet_address: assigned.wallet_address }, capability: 'admin_provision_agent_wallet', network, asset }, 'allowed', null, {
    detail: 'wallet created and assigned (via=' + via + ') wallet ' + walletId + ', cap ' + PROVISION_TRANSFER_ATOMIC + ', budget ' + PROVISION_BUDGET_ATOMIC
  });
  return { ok: true, agent_id: agentId, wallet_id: walletId, wallet_address: assigned.wallet_address, network, asset,
    budget_atomic: PROVISION_BUDGET_ATOMIC, transfer_max_atomic: PROVISION_TRANSFER_ATOMIC, credential_fingerprint: fingerprint, token: rawToken, one_time_reveal: true };
}

async function adminRotateAgentBearer(env, a, authContext) {
  if (!isCredentialAdminAuthorized(authContext)) {
    return agentContextError('permission_denied', 'OAuth mcp:admin or console credential-admin authentication is required');
  }
  const agentId = clean(a && a.agent_id);
  if (!agentId) return agentContextError('invalid_request', 'agent_id is required');
  const agent = await dbFirst(env, `SELECT * FROM agents WHERE agent_id = ? AND status = 'active'`, [agentId]);
  if (!agent) return agentContextError('unknown_agent', 'active agent does not exist', { agent_id: agentId });

  const rawToken = randomBearerToken();
  const fingerprint = await sha256Hex(rawToken);
  const ts = nowIso();
  const db = requireDb(env);
  const results = await db.batch([
    db.prepare(`UPDATE agent_credentials SET status = 'revoked', updated_at = ? WHERE agent_id = ? AND credential_type = 'bearer_token' AND status = 'active'`).bind(ts, agentId),
    db.prepare(`INSERT INTO agent_credentials (id, agent_id, credential_type, credential_key, status, metadata_json, created_at, updated_at) VALUES (?, ?, 'bearer_token', ?, 'active', ?, ?, ?)`).bind(
      uid('acred'), agentId, fingerprint, JSON.stringify({ source: 'admin_rotate_agent_bearer', fingerprint: 'sha256' }), ts, ts
    )
  ]);
  const revokedPriorBearerCount = Number(results && results[0] && results[0].meta && results[0].meta.changes || 0);
  await writeAgentContextAudit(env, { agent, credential: { type: 'bearer_token', key: fingerprint }, capability: 'admin_rotate_agent_bearer' }, 'allowed', null, {
    detail: 'agent bearer rotated; prior active bearer credentials revoked=' + revokedPriorBearerCount
  });
  return {
    ok: true,
    agent_id: agentId,
    credential_type: 'bearer_token',
    credential_fingerprint: fingerprint,
    revoked_prior_bearer_count: revokedPriorBearerCount,
    token: rawToken,
    one_time_reveal: true
  };
}

// Read-only credential inventory for the Console's Credentials panel. Never returns a raw
// token (none are stored server-side); fingerprint_prefix is the first 12 chars of the stored
// SHA-256 hash, useful only for a human to visually distinguish rows, never to reconstruct a
// credential. Omit agent_id to list credentials across all agents (bounded to 200 rows).
async function adminListAgentCredentials(env, a, authContext) {
  if (!isCredentialAdminAuthorized(authContext)) {
    return agentContextError('permission_denied', 'OAuth mcp:admin or console credential-admin authentication is required');
  }
  const agentId = clean(a && a.agent_id);
  const rows = agentId
    ? await dbAll(env, `SELECT ac.agent_id, ag.display_name, ac.credential_type, ac.status, ac.created_at, ac.updated_at, ac.credential_key FROM agent_credentials ac JOIN agents ag ON ag.agent_id = ac.agent_id WHERE ac.agent_id = ? ORDER BY ac.created_at DESC`, [agentId])
    : await dbAll(env, `SELECT ac.agent_id, ag.display_name, ac.credential_type, ac.status, ac.created_at, ac.updated_at, ac.credential_key FROM agent_credentials ac JOIN agents ag ON ag.agent_id = ac.agent_id ORDER BY ag.display_name ASC, ac.created_at DESC LIMIT 200`, []);
  const credentials = rows.map(r => ({
    agent_id: r.agent_id,
    display_name: r.display_name,
    credential_type: r.credential_type,
    status: r.status,
    created_at: r.created_at,
    updated_at: r.updated_at,
    fingerprint_prefix: r.credential_key ? String(r.credential_key).slice(0, 12) : null
  }));
  return { ok: true, credentials, count: credentials.length };
}

// V1.5.6: OAuth-family binding as a first-class admin tool (capture-on-first-connect arm).
// Admin-gated. Arms a PENDING binding of a trusted client family -> an explicit active agent.
// The next OAuth session for that family that hits resolveAgentContext's no-credential branch
// atomically consumes the arm and writes the family credential (see captureOnFirstConnect). This
// tool ONLY writes the arm row; it never writes a credential itself and never derives a subject.
// family MUST be one of the trusted CLIENT_FAMILY_BY_DOMAIN values (claude|chatgpt|perplexity) --
// the 'cid:' isolation fallback is intentionally NOT armable. Idempotent: re-arming the same
// family->same agent refreshes the existing armed row; arming a family already armed to a
// DIFFERENT active agent, or already captured (an active oauth_subject_sha256 credential) to a
// different agent, is refused (family_arm_conflict). Every arm writes an agent_context_audit row.
async function adminBindOauthIdentity(env, a, authContext) {
  if (!authContext || !authContext.ok || authContext.mode !== 'oauth' || !(authContext.scope || []).includes(OAUTH_ADMIN_SCOPE)) {
    return agentContextError('permission_denied', 'OAuth mcp:admin authentication is required');
  }
  const agentId = clean(a.agent_id);
  const family = clean(a.family).toLowerCase();
  if (!agentId) return agentContextError('invalid_request', 'agent_id is required');
  const knownFamilies = new Set(Object.values(CLIENT_FAMILY_BY_DOMAIN));
  if (!family || !knownFamilies.has(family)) {
    return agentContextError('invalid_request', 'family must be one of the trusted client families: ' + [...knownFamilies].sort().join(', '));
  }
  const agent = await dbFirst(env, `SELECT * FROM agents WHERE agent_id = ? AND status = 'active'`, [agentId]);
  if (!agent) {
    const failure = agentContextError('unknown_agent', 'active agent does not exist', { agent_id: agentId });
    await writeAgentContextAudit(env, { agent: { agent_id: agentId }, capability: 'admin_bind_oauth_identity' }, 'denied', failure.error_code, { detail: failure.detail + ' (family=' + family + ')' });
    return failure;
  }
  // Refuse if this family is already ARMED toward a different active agent.
  const armedElsewhere = await dbFirst(env, `SELECT agent_id FROM oauth_capture_arms WHERE family = ? AND status = 'armed'`, [family]);
  if (armedElsewhere && armedElsewhere.agent_id !== agentId) {
    const failure = agentContextError('family_arm_conflict', 'this client family is already armed toward another active agent; cancel that arm first', { agent_id: armedElsewhere.agent_id, family });
    await writeAgentContextAudit(env, { agent, capability: 'admin_bind_oauth_identity' }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  // Refuse if this family already resolves (via an existing active oauth_subject_sha256
  // credential whose metadata.family matches) to a DIFFERENT active agent. Capturing again would
  // create an ambiguous_identity at resolve time; the operator must unbind the prior agent first.
  const capturedRows = await dbAll(env, `SELECT ac.agent_id AS agent_id FROM agent_credentials ac
    JOIN agents ag ON ag.agent_id = ac.agent_id AND ag.status = 'active'
    WHERE ac.credential_type = 'oauth_subject_sha256' AND ac.status = 'active'
      AND json_extract(ac.metadata_json, '$.family') = ?`, [family]);
  const capturedElsewhere = capturedRows.find(r => r.agent_id !== agentId);
  if (capturedElsewhere) {
    const failure = agentContextError('family_arm_conflict', 'this client family is already bound to another active agent via an existing credential; unbind it before re-arming', { agent_id: capturedElsewhere.agent_id, family });
    await writeAgentContextAudit(env, { agent, capability: 'admin_bind_oauth_identity' }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  const ts = nowIso();
  const armedBy = (authContext.driver || 'oauth') + ':' + clean(authContext.subject).slice(0, 16);
  // Idempotent upsert keyed on the partial-unique (family) WHERE status='armed' index: re-arming
  // the same family->same agent refreshes updated_at; the WHERE guard keeps a stray cross-agent
  // conflict a no-op rather than a hijack (already ruled out above, defense in depth).
  await dbRun(env, `INSERT INTO oauth_capture_arms (id, family, agent_id, status, armed_by, created_at, updated_at)
    VALUES (?, ?, ?, 'armed', ?, ?, ?)
    ON CONFLICT(family) WHERE status = 'armed' DO UPDATE SET agent_id = excluded.agent_id, armed_by = excluded.armed_by, updated_at = excluded.updated_at
    WHERE oauth_capture_arms.agent_id = excluded.agent_id`, [uid('ocarm'), family, agentId, armedBy, ts, ts]);
  await writeAgentContextAudit(env, { agent, capability: 'admin_bind_oauth_identity' }, 'allowed', null, { detail: 'oauth-family capture armed idempotently (family=' + family + ')' });
  return { ok: true, agent_id: agentId, family, status: 'armed', detail: 'The next ' + family + ' OAuth session that resolves with no existing credential will be bound to this agent.' };
}

// DEPRECATED 2026-07-29 (Option A: unregister + stub). This tool derived agent identity
// from the CALLER's OAuth subject digest, so with Claude+ChatGPT sharing one OAuth subject it
// could not create distinct agents and twice hijacked an existing wallet. Onboarding now goes
// through admin_assign_agent_wallet (explicit agent_id). Unregistered from tools/list and the
// dispatch case returns a 'deprecated' error; this body is retained ONLY as a blueprint for a
// future per-OAuth-subject self-provision (when distinct subjects exist, this becomes
// admin_assign_agent_wallet's logic + one line deriving agent_id from the caller's subject).
async function provisionAgentContextSelf(env, a, authContext) {
  return agentContextError('deprecated', 'provision_agent_context_self is deprecated; use admin_assign_agent_wallet for onboarding');
}
/* DEPRECATED-BLUEPRINT (original body, unreachable):
async function provisionAgentContextSelf_ORIGINAL(env, a, authContext) {
  if (!authContext || !authContext.ok || authContext.mode !== 'oauth' || !(authContext.scope || []).includes(OAUTH_ADMIN_SCOPE)) {
    return agentContextError('permission_denied', 'OAuth mcp:admin authentication is required');
  }
  const evidence = await authCredentialEvidence(authContext);
  if (!evidence || evidence.type !== 'oauth_subject_sha256') return agentContextError('unknown_agent', 'OAuth subject evidence is unavailable');
  const agentId = 'oauth-' + evidence.key.slice(0, 24);
  const displayName = clean(a.display_name) || 'ChatGPT';
  const walletId = clean(a.wallet_id);
  const network = (clean(a.network) || DEFAULT_CIRCLE_BLOCKCHAIN).toLowerCase();
  const asset = (clean(a.asset) || 'USDC').toUpperCase();
  const budgetAtomic = clean(a.budget_atomic);
  const transferMaxAtomic = clean(a.transfer_max_atomic) || budgetAtomic;
  if (!walletId) throw new Error('wallet_id is required');
  if (!/^\d+$/.test(budgetAtomic) || BigInt(budgetAtomic) <= 0n) throw new Error('budget_atomic must be a positive atomic-unit integer string');
  if (!/^\d+$/.test(transferMaxAtomic) || BigInt(transferMaxAtomic) <= 0n || BigInt(transferMaxAtomic) > BigInt(budgetAtomic)) throw new Error('transfer_max_atomic must be positive and no greater than budget_atomic');
  const walletRecord = await circleGetWallet(env, walletId);
  const walletAddress = assertValidAddress(walletRecord.address, 'wallet address');
  if (clean(walletRecord.blockchain).toLowerCase() !== network) throw new Error('wallet network does not match requested network');
  const existingCredential = await dbFirst(env, `SELECT agent_id FROM agent_credentials WHERE credential_type = ? AND credential_key = ?`, [evidence.type, evidence.key]);
  if (existingCredential && existingCredential.agent_id !== agentId) {
    const failure = agentContextError('ambiguous_identity', 'authenticated OAuth identity is already assigned to another agent');
    await writeAgentContextAudit(env, { credential: evidence, capability: 'provision_agent_context_self', network, asset }, 'denied', failure.error_code, { wallet_address: walletAddress, detail: failure.detail });
    return failure;
  }
  const walletConflict = await dbFirst(env, `SELECT agent_id FROM agent_wallets WHERE status = 'active' AND network = ? AND asset = ? AND (wallet_id = ? OR lower(wallet_address) = lower(?))`, [network, asset, walletId, walletAddress]);
  if (walletConflict && walletConflict.agent_id !== agentId) {
    const failure = agentContextError('wallet_conflict', 'wallet is already assigned to another active agent');
    await writeAgentContextAudit(env, { credential: evidence, capability: 'provision_agent_context_self', network, asset }, 'denied', failure.error_code, { wallet_address: walletAddress, detail: failure.detail });
    return failure;
  }
  const ts = nowIso();
  const db = requireDb(env);
  await db.batch([
    db.prepare(`INSERT INTO agents (agent_id, display_name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET display_name = excluded.display_name, status = 'active', updated_at = excluded.updated_at`).bind(agentId, displayName, ts, ts),
    db.prepare(`INSERT INTO agent_credentials (id, agent_id, credential_type, credential_key, status, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
      ON CONFLICT(credential_type, credential_key) DO UPDATE SET status = 'active', metadata_json = excluded.metadata_json, updated_at = excluded.updated_at
      WHERE agent_credentials.agent_id = excluded.agent_id`).bind(uid('acred'), agentId, evidence.type, evidence.key, JSON.stringify({ driver: authContext.driver || 'chatgpt', subject_digest: 'sha256' }), ts, ts),
    db.prepare(`INSERT INTO agent_wallets (id, agent_id, wallet_id, wallet_address, network, asset, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
      ON CONFLICT(wallet_id, network, asset) WHERE status = 'active' DO UPDATE SET wallet_address = excluded.wallet_address, updated_at = excluded.updated_at
      WHERE agent_wallets.agent_id = excluded.agent_id`).bind(uid('awlt'), agentId, walletId, walletAddress, network, asset, ts, ts),
    db.prepare(`INSERT INTO agent_permissions (id, agent_id, capability, effect, network, asset, max_amount_atomic, created_at, updated_at) VALUES (?, ?, 'resolve_agent_context', 'allow', ?, ?, '0', ?, ?)
      ON CONFLICT(agent_id, capability, effect, COALESCE(network, ''), COALESCE(asset, '')) DO UPDATE SET max_amount_atomic = excluded.max_amount_atomic, updated_at = excluded.updated_at`).bind(uid('aperm'), agentId, network, asset, ts, ts),
    db.prepare(`INSERT INTO agent_permissions (id, agent_id, capability, effect, network, asset, max_amount_atomic, created_at, updated_at) VALUES (?, ?, 'circle_gasless_transfer', 'allow', ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, capability, effect, COALESCE(network, ''), COALESCE(asset, '')) DO UPDATE SET max_amount_atomic = excluded.max_amount_atomic, updated_at = excluded.updated_at`).bind(uid('aperm'), agentId, network, asset, transferMaxAtomic, ts, ts),
    db.prepare(`INSERT INTO agent_budgets (id, agent_id, network, asset, period, limit_atomic, spent_atomic, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'lifetime', ?, '0', 'active', ?, ?)
      ON CONFLICT(agent_id, network, asset, period) WHERE status = 'active' DO UPDATE SET limit_atomic = excluded.limit_atomic, updated_at = excluded.updated_at`).bind(uid('abud'), agentId, network, asset, budgetAtomic, ts, ts)
  ]);
  const result = { ok: true, agent_id: agentId, credential_type: evidence.type, credential_fingerprint: evidence.key.slice(0, 16), wallet_id: walletId, wallet_address: walletAddress, network, asset, budget_atomic: budgetAtomic, transfer_max_atomic: transferMaxAtomic };
  await writeAgentContextAudit(env, { credential: evidence, agent: { agent_id: agentId }, wallet: { wallet_address: walletAddress }, capability: 'provision_agent_context_self', network, asset }, 'allowed', null, { detail: 'agent context provisioned idempotently' });
  return result;
}
*/

function permissionMatches(row, capability, network, asset) {
  if (row.capability !== capability && row.capability !== '*') return false;
  if (row.network && clean(row.network).toLowerCase() !== clean(network).toLowerCase()) return false;
  if (row.asset && clean(row.asset).toUpperCase() !== clean(asset).toUpperCase()) return false;
  return true;
}

// V1.5.6 passive capture-on-first-connect. Called ONLY from resolveAgentContext's
// no-credential branch for an OAuth identity. If the caller's trusted family has an ARMED
// oauth_capture_arms row toward a still-active agent, atomically consume it (single guarded
// UPDATE ... WHERE status='armed', so concurrent first-connects capture exactly once) and write
// the family's oauth_subject_sha256 credential via attachAgentCredential, tagging metadata.family
// so the arm-conflict check and this capture agree on family. Returns the bound agent_id on a
// successful capture, else null (caller then returns its normal unknown_agent failure). Never
// throws into the resolve path: any failure degrades to null (no capture) so resolve stays safe.
async function captureOnFirstConnect(env, authContext, evidence) {
  try {
    if (!evidence || evidence.type !== 'oauth_subject_sha256') return null;
    if (!authContext || authContext.mode !== 'oauth' || !authContext.subject) return null;
    let clientRow = null;
    if (authContext.client_id) {
      try { clientRow = await dbFirst(env, 'SELECT * FROM oauth_clients WHERE client_id = ?', [authContext.client_id]); } catch (_) { clientRow = null; }
    }
    const keys = await oauthIdentityKeys(authContext.subject, clientRow || { client_id: authContext.client_id, redirect_uris: '[]' });
    const family = keys.family;
    // Only real, unanimous, known families are capturable -- never a 'cid:' isolation bucket.
    if (!family) return null;
    // The credential we would write MUST equal the steady-state read key, or the very next resolve
    // would miss it. oauthIdentityKeys() is the single source both sides use, so this holds.
    if (keys.credential_key !== evidence.key) return null;
    const arm = await dbFirst(env, `SELECT * FROM oauth_capture_arms WHERE family = ? AND status = 'armed'`, [family]);
    if (!arm) return null;
    const agent = await dbFirst(env, `SELECT * FROM agents WHERE agent_id = ? AND status = 'active'`, [arm.agent_id]);
    if (!agent) return null; // armed toward a since-disabled/deleted agent -> do not capture
    const ts = nowIso();
    // Atomic single-winner consume. If a concurrent resolve already consumed this arm, changes=0
    // and we skip the write (the credential already exists; caller's re-query will find it).
    const consume = await dbRun(env, `UPDATE oauth_capture_arms SET status = 'consumed', consumed_by = ?, consumed_at = ?, updated_at = ? WHERE family = ? AND status = 'armed'`, [keys.credential_key, ts, ts, family]);
    const changed = consume && consume.meta && consume.meta.changes ? consume.meta.changes : (consume && consume.changes) || 0;
    if (!changed) return null;
    const attached = await attachAgentCredential(env, { agent_id: arm.agent_id, credential_type: 'oauth_subject_sha256', credential_key: keys.credential_key, metadata: { source: 'admin_bind_oauth_identity', family, captured_at: ts } });
    if (!attached.ok) return null; // e.g. ambiguous_identity (raced onto another agent) -> no capture
    await writeAgentContextAudit(env, { agent, credential: { type: 'oauth_subject_sha256', key: keys.credential_key }, capability: 'oauth_capture_on_first_connect' }, 'allowed', null, { detail: 'captured oauth-family binding on first connect (family=' + family + ')' });
    return arm.agent_id;
  } catch (_) {
    return null; // capture is best-effort; never break resolve
  }
}

// ---- shared active-wallet selection (used by resolveAgentContext AND the internal
// cross-service resolver below) -- ONE implementation so wallet-selection logic cannot
// drift between the two callers, which is exactly the kind of duplication that produced
// the identity-table-divergence bug class (see x402-cairnstone chain, 2026-08-11/12).
async function selectActiveWallet(env, agentId, network, asset, requestedWalletAddress) {
  const wallets = await dbAll(env, `SELECT * FROM agent_wallets
    WHERE agent_id = ? AND network = ? AND asset = ? AND status = 'active'`, [agentId, network, asset]);
  let wallet = null;
  const requested = clean(requestedWalletAddress);
  if (requested) wallet = wallets.find(row => clean(row.wallet_address).toLowerCase() === requested.toLowerCase()) || null;
  else if (wallets.length === 1) wallet = wallets[0];
  else if (wallets.length > 1) return { ok: false, reason: 'ambiguous', wallets };
  if (!wallet) return { ok: false, reason: requested ? 'mismatch' : 'not_assigned', wallets };
  return { ok: true, wallet };
}

// ---- agent_caller_bindings: authoritative caller_id -> agent_id mapping for external
// services (migration 0015). Lets a service resolve "the CURRENT active wallet for this
// caller" at call time instead of caching a wallet_id/address locally, which is what went
// stale in x402-cairnstone (ROADMAP Finding #3, recurred 2026-08-11).
async function resolveAgentWalletInternal(env, a, authContext) {
  const isStaticService = authContext && authContext.ok && authContext.mode === 'static';
  const isOauthAdmin = authContext && authContext.ok && authContext.mode === 'oauth' && (authContext.scope || []).includes(OAUTH_ADMIN_SCOPE);
  if (!isStaticService && !isOauthAdmin) {
    return agentContextError('permission_denied', 'static service token or OAuth mcp:admin authentication is required');
  }
  const source = clean(a.source);
  const callerId = clean(a.caller_id);
  const network = (clean(a.network) || DEFAULT_CIRCLE_BLOCKCHAIN).toLowerCase();
  const asset = (clean(a.asset) || 'USDC').toUpperCase();
  if (!source) return agentContextError('invalid_request', 'source is required');
  if (!callerId) return agentContextError('invalid_request', 'caller_id is required');

  const binding = await dbFirst(env, `SELECT * FROM agent_caller_bindings WHERE source = ? AND caller_id = ? AND status = 'active'`, [source, callerId]);
  if (!binding) {
    const failure = agentContextError('no_binding', 'no active caller binding exists for this source/caller_id', { source, caller_id: callerId });
    await writeAgentContextAudit(env, { capability: 'internal_get_agent_wallet', network, asset }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  const agent = await dbFirst(env, `SELECT * FROM agents WHERE agent_id = ?`, [binding.agent_id]);
  if (!agent || agent.status !== 'active') {
    const failure = agentContextError('agent_disabled', 'the agent bound to this caller is missing or not active', { agent_id: binding.agent_id });
    await writeAgentContextAudit(env, { agent: { agent_id: binding.agent_id }, capability: 'internal_get_agent_wallet', network, asset }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  const selection = await selectActiveWallet(env, agent.agent_id, network, asset, null);
  if (!selection.ok) {
    const code = selection.reason === 'ambiguous' ? 'ambiguous_wallet' : 'no_active_wallet';
    const detail = selection.reason === 'ambiguous' ? 'multiple active wallets match; resolution is ambiguous' : 'no active wallet is assigned to this agent';
    const failure = agentContextError(code, detail, { agent_id: agent.agent_id });
    await writeAgentContextAudit(env, { agent, capability: 'internal_get_agent_wallet', network, asset }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  const result = { ok: true, agent_id: agent.agent_id, wallet_id: selection.wallet.wallet_id, wallet_address: selection.wallet.wallet_address, network, asset, status: 'active' };
  await writeAgentContextAudit(env, { agent, wallet: selection.wallet, capability: 'internal_get_agent_wallet', network, asset }, 'allowed', null, { detail: 'internal agent wallet resolved for ' + source + ':' + callerId });
  return result;
}

// ---- U1 shared authoritative fleet projection ---------------------------------
// Internal/service-scoped and secret-free. This is a read projection over Agent Context
// authority, not a new wallet authority. It deliberately never reads agent_credentials.
async function internalGetAgentFleet(env, a, authContext) {
  const isStaticService = authContext && authContext.ok && authContext.mode === 'static';
  const isOauthAdmin = authContext && authContext.ok && authContext.mode === 'oauth' && (authContext.scope || []).includes(OAUTH_ADMIN_SCOPE);
  if (!isStaticService && !isOauthAdmin) {
    return agentContextError('permission_denied', 'static service token or OAuth mcp:admin authentication is required');
  }
  const network = (clean(a.network) || DEFAULT_CIRCLE_BLOCKCHAIN).toLowerCase();
  const asset = (clean(a.asset) || 'USDC').toUpperCase();
  const includeArchived = a.include_archived !== false;
  const generatedAt = nowIso();

  const agents = await dbAll(env, 'SELECT * FROM agents');
  const walletRows = await dbAll(env, 'SELECT * FROM agent_wallets WHERE network = ? AND asset = ?', [network, asset]);
  const permissionRows = await dbAll(env, 'SELECT * FROM agent_permissions WHERE network = ? AND asset = ?', [network, asset]);
  const budgetRows = await dbAll(env, 'SELECT * FROM agent_budgets WHERE network = ? AND asset = ?', [network, asset]);
  const callerBindings = await dbAll(env, "SELECT * FROM agent_caller_bindings WHERE status = 'active'");
  let workspaceWalletRows = [];
  try { workspaceWalletRows = await dbAll(env, 'SELECT * FROM workspace_wallets WHERE network = ?', [network]); } catch (_) { workspaceWalletRows = []; }
  const workspaceByWalletId = new Map(workspaceWalletRows.map(row => [clean(row.circle_wallet_id), row]));

  const wallets = walletRows
    .filter(row => includeArchived || row.status === 'active')
    .map(row => {
      const workspace = workspaceByWalletId.get(clean(row.wallet_id)) || null;
      return {
        wallet_id: row.wallet_id,
        address: row.wallet_address,
        network: row.network,
        asset: row.asset,
        provider: 'circle',
        lifecycle_status: row.status === 'active' ? 'current' : 'archived',
        assignment_status: row.status,
        assigned_agent_id: row.agent_id,
        alias: workspace && clean(workspace.display_name) || null,
        role: workspace && clean(workspace.allocation_status) || null,
        created_at: row.created_at || null,
        updated_at: row.updated_at || null,
        freshness: { state: 'verified', observed_at: generatedAt, source: 'x402-sub-agent-mcp:agent_wallets' },
        evidence: { source: 'agent_context', source_record_id: row.id || row.wallet_id, authoritative: true }
      };
    });

  const agentViews = agents.map(agent => {
    const all = walletRows.filter(row => row.agent_id === agent.agent_id);
    const active = all.filter(row => row.status === 'active');
    const archived = all.filter(row => row.status !== 'active');
    const selection = active.length === 1 ? active[0] : null;
    const relationshipState = agent.status !== 'active' ? 'unavailable' : (active.length === 1 ? 'verified' : (active.length > 1 ? 'conflicting' : 'unavailable'));
    const budgets = budgetRows.filter(row => row.agent_id === agent.agent_id && row.status === 'active').map(row => {
      const limit = BigInt(row.limit_atomic || '0');
      const spent = BigInt(row.spent_atomic || '0');
      const remaining = limit > spent ? limit - spent : 0n;
      return {
        budget_id: row.id,
        period: row.period,
        lifetime_limit_atomic: limit.toString(),
        spent_atomic: spent.toString(),
        remaining_atomic: remaining.toString(),
        reserved_atomic: row.reserved_atomic == null ? null : String(row.reserved_atomic),
        status: row.status,
        updated_at: row.updated_at || null
      };
    });
    const transferPermissions = permissionRows.filter(row => row.agent_id === agent.agent_id && row.capability === 'circle_gasless_transfer');
    const explicitDeny = transferPermissions.find(row => row.effect === 'deny');
    const allow = transferPermissions.find(row => row.effect === 'allow');
    const bindings = callerBindings.filter(row => row.agent_id === agent.agent_id).map(row => ({ source: row.source, caller_id: row.caller_id, status: row.status, updated_at: row.updated_at || null }));
    const providers = [...new Set(bindings.map(row => row.caller_id.split(':')[0]).filter(Boolean))];
    return {
      agent_id: agent.agent_id,
      display_name: agent.display_name || agent.agent_id,
      status: agent.status,
      runtime_provider: providers.length === 1 ? providers[0] : (providers.length > 1 ? 'multiple' : 'unknown'),
      caller_bindings: bindings,
      current_wallet_id: selection && selection.wallet_id || null,
      current_wallet_address: selection && selection.wallet_address || null,
      current_wallet_relationship_state: relationshipState,
      active_wallet_count: active.length,
      archived_wallet_count: archived.length,
      budgets,
      transfer_capability: {
        state: explicitDeny ? 'denied' : (allow ? 'allowed' : 'unavailable'),
        transfer_max_atomic: allow && allow.max_amount_atomic != null ? String(allow.max_amount_atomic) : null
      },
      created_at: agent.created_at || null,
      updated_at: agent.updated_at || null,
      freshness: { state: relationshipState, observed_at: generatedAt, source: 'x402-sub-agent-mcp' },
      evidence: { source: 'agent_context', source_record_id: agent.agent_id, authoritative: true }
    };
  });

  return {
    ok: true,
    schema_version: 'x402-read-model-v1',
    generated_at: generatedAt,
    environment: clean(env.X402_ENVIRONMENT) || 'testnet',
    network,
    asset,
    agents: agentViews,
    wallets,
    totals: {
      agents: agentViews.length,
      wallets: wallets.length,
      current_wallets: wallets.filter(wallet => wallet.lifecycle_status === 'current').length,
      archived_wallets: wallets.filter(wallet => wallet.lifecycle_status === 'archived').length
    },
    freshness: { state: 'verified', observed_at: generatedAt, source: 'x402-sub-agent-mcp' }
  };
}

// Admin-gated bind/rebind of an external caller_id to an agent_id. Supported mutation path
// for agent_caller_bindings -- do not rely on raw seed SQL for future bindings/rebindings.
async function adminBindCaller(env, a, authContext) {
  if (!authContext || !authContext.ok || authContext.mode !== 'oauth' || !(authContext.scope || []).includes(OAUTH_ADMIN_SCOPE)) {
    return agentContextError('permission_denied', 'OAuth mcp:admin authentication is required');
  }
  const source = clean(a.source);
  const callerId = clean(a.caller_id);
  const agentId = clean(a.agent_id);
  if (!source) return agentContextError('invalid_request', 'source is required');
  if (!callerId) return agentContextError('invalid_request', 'caller_id is required');
  if (!agentId) return agentContextError('invalid_request', 'agent_id is required');
  const agent = await dbFirst(env, `SELECT * FROM agents WHERE agent_id = ? AND status = 'active'`, [agentId]);
  if (!agent) {
    const failure = agentContextError('unknown_agent', 'active agent does not exist', { agent_id: agentId });
    await writeAgentContextAudit(env, { agent: { agent_id: agentId }, capability: 'admin_bind_caller' }, 'denied', failure.error_code, { detail: failure.detail + ' (source=' + source + ' caller_id=' + callerId + ')' });
    return failure;
  }
  const ts = nowIso();
  await dbRun(env, `INSERT INTO agent_caller_bindings (id, source, caller_id, agent_id, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'active', ?, ?)
    ON CONFLICT(source, caller_id) DO UPDATE SET agent_id = excluded.agent_id, status = 'active', updated_at = excluded.updated_at`,
    [uid('acb'), source, callerId, agentId, ts, ts]);
  await writeAgentContextAudit(env, { agent, capability: 'admin_bind_caller' }, 'allowed', null, { detail: 'caller binding upserted (source=' + source + ' caller_id=' + callerId + ')' });
  return { ok: true, source, caller_id: callerId, agent_id: agentId };
}

async function resolveAgentContext(env, authContext, request) {
  const r = request || {};
  const capability = clean(r.capability) || 'resolve_agent_context';
  const network = (clean(r.network) || DEFAULT_CIRCLE_BLOCKCHAIN).toLowerCase();
  const asset = (clean(r.asset) || 'USDC').toUpperCase();
  const amountAtomic = clean(r.amount_atomic) || '0';
  const evidence = await authCredentialEvidence(authContext, env);
  if (!evidence) {
    const failure = agentContextError('unknown_agent', 'authenticated credential evidence is unavailable');
    await writeAgentContextAudit(env, { capability, network, asset, amount_atomic: amountAtomic }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }

  let credentials = await dbAll(env, `SELECT * FROM agent_credentials
    WHERE credential_type = ? AND status = 'active' AND credential_key IN (?, ?)`, [evidence.type, evidence.key, evidence.legacy_key || evidence.key]);
  if (!credentials.length) {
    // V1.5.6: passive capture-on-first-connect. If this OAuth family was armed by an admin, bind
    // it now and re-query; otherwise fall through to the normal unknown_agent failure below.
    const capturedAgentId = await captureOnFirstConnect(env, authContext, evidence);
    if (capturedAgentId) {
      credentials = await dbAll(env, `SELECT * FROM agent_credentials
        WHERE credential_type = ? AND status = 'active' AND credential_key IN (?, ?)`, [evidence.type, evidence.key, evidence.legacy_key || evidence.key]);
    }
  }
  if (!credentials.length) {
    const failure = agentContextError('unknown_agent', 'no active agent credential matches the authenticated identity');
    await writeAgentContextAudit(env, { credential: evidence, capability, network, asset, amount_atomic: amountAtomic }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  const agentIds = [...new Set(credentials.map(row => row.agent_id))];
  if (agentIds.length !== 1) {
    const failure = agentContextError('ambiguous_identity', 'authenticated credential resolves to more than one agent');
    await writeAgentContextAudit(env, { credential: evidence, capability, network, asset, amount_atomic: amountAtomic }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }

  const agent = await dbFirst(env, 'SELECT * FROM agents WHERE agent_id = ?', [agentIds[0]]);
  const baseContext = { credential: evidence, agent, capability, network, asset, amount_atomic: amountAtomic, caller_id: evidence.caller_id };
  if (!agent) {
    const failure = agentContextError('unknown_agent', 'credential points to an agent record that does not exist');
    await writeAgentContextAudit(env, baseContext, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  if (agent.status !== 'active') {
    const failure = agentContextError('disabled_agent', 'resolved agent is not active', { agent_id: agent.agent_id });
    await writeAgentContextAudit(env, baseContext, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  if (clean(r.agent_id) && clean(r.agent_id) !== agent.agent_id) {
    const failure = agentContextError('identity_mismatch', 'request agent_id does not match the authenticated agent', { agent_id: agent.agent_id });
    await writeAgentContextAudit(env, baseContext, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }

  const requestedWallet = clean(r.wallet_address);
  const selection = await selectActiveWallet(env, agent.agent_id, network, asset, requestedWallet);
  if (!selection.ok) {
    const code = selection.reason === 'ambiguous' ? 'ambiguous_identity' : (selection.reason === 'mismatch' ? 'wallet_mismatch' : 'wallet_not_assigned');
    const detail = selection.reason === 'ambiguous' ? 'multiple wallets are assigned; a confirming wallet is required' : (selection.reason === 'mismatch' ? 'request wallet does not match an assigned wallet' : 'no active wallet is assigned');
    const failure = agentContextError(code, detail, { agent_id: agent.agent_id });
    await writeAgentContextAudit(env, baseContext, 'denied', failure.error_code, { wallet_address: requestedWallet || null, detail: failure.detail });
    return failure;
  }
  const wallet = selection.wallet;

  const permissions = await dbAll(env, 'SELECT * FROM agent_permissions WHERE agent_id = ?', [agent.agent_id]);
  const matchingPermissions = permissions.filter(row => permissionMatches(row, capability, network, asset));
  const denied = matchingPermissions.find(row => row.effect === 'deny');
  const allowed = matchingPermissions.find(row => row.effect === 'allow');
  if (denied || !allowed) {
    const failure = agentContextError('permission_denied', denied ? 'an explicit deny permission matched' : 'no allow permission matched', { agent_id: agent.agent_id });
    await writeAgentContextAudit(env, { ...baseContext, wallet }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }
  if (allowed.max_amount_atomic != null && BigInt(amountAtomic) > BigInt(allowed.max_amount_atomic)) {
    const failure = agentContextError('permission_denied', 'requested amount exceeds the permission maximum', { agent_id: agent.agent_id });
    await writeAgentContextAudit(env, { ...baseContext, wallet }, 'denied', failure.error_code, { detail: failure.detail });
    return failure;
  }

  const budgets = await dbAll(env, `SELECT * FROM agent_budgets
    WHERE agent_id = ? AND network = ? AND asset = ? AND status = 'active'`, [agent.agent_id, network, asset]);
  for (const budget of budgets) {
    if (BigInt(budget.spent_atomic || '0') + BigInt(amountAtomic) > BigInt(budget.limit_atomic)) {
      const failure = agentContextError('budget_exhausted', 'agent budget would be exceeded', { agent_id: agent.agent_id, budget_id: budget.id });
      await writeAgentContextAudit(env, { ...baseContext, wallet }, 'denied', failure.error_code, { detail: failure.detail });
      return failure;
    }
  }

  const context = { ok: true, ...baseContext, wallet, permission: allowed, budgets };
  await writeAgentContextAudit(env, context, 'allowed', null, { detail: 'agent context resolved' });
  return context;
}

async function reserveAgentBudget(env, context, amountAtomic) {
  const amount = BigInt(amountAtomic || '0');
  const reserved = [];
  for (const budget of context.budgets || []) {
    const before = BigInt(budget.spent_atomic || '0');
    const after = before + amount;
    if (after > BigInt(budget.limit_atomic)) {
      await releaseAgentBudget(env, reserved, amountAtomic);
      return agentContextError('budget_exhausted', 'agent budget would be exceeded', { agent_id: context.agent.agent_id, budget_id: budget.id });
    }
    const result = await dbRun(env, `UPDATE agent_budgets
      SET spent_atomic = ?, updated_at = ?
      WHERE id = ? AND status = 'active' AND spent_atomic = ?`, [after.toString(), nowIso(), budget.id, before.toString()]);
    if (!result.meta || result.meta.changes !== 1) {
      await releaseAgentBudget(env, reserved, amountAtomic);
      return agentContextError('budget_exhausted', 'agent budget changed concurrently; reservation denied', { agent_id: context.agent.agent_id, budget_id: budget.id });
    }
    reserved.push({ id: budget.id, before: before.toString(), after: after.toString() });
  }
  return { ok: true, reserved };
}

async function releaseAgentBudget(env, reserved, amountAtomic) {
  const amount = BigInt(amountAtomic || '0');
  for (const item of [...(reserved || [])].reverse()) {
    const current = BigInt(item.after);
    const restored = current - amount;
    await dbRun(env, `UPDATE agent_budgets
      SET spent_atomic = ?, updated_at = ?
      WHERE id = ? AND status = 'active' AND spent_atomic = ?`, [restored.toString(), nowIso(), item.id, current.toString()]);
  }
}

async function resolveAgentContextTool(env, a, authContext) {
  const context = await resolveAgentContext(env, authContext, {
    capability: clean(a.capability) || 'resolve_agent_context',
    agent_id: a.agent_id,
    wallet_address: a.wallet_address,
    network: a.network,
    asset: a.asset,
    amount_atomic: a.amount_atomic
  });
  if (!context.ok) return context;
  return {
    ok: true,
    agent_id: context.agent.agent_id,
    display_name: context.agent.display_name || null,
    caller_id: context.caller_id,
    credential_type: context.credential.type,
    wallet: context.wallet,
    permission: context.permission,
    budgets: context.budgets
  };
}

// =======================================================================
// Payment rules
// =======================================================================
async function createPaymentRule(env, a) {
  const pattern = clean(a.pattern);
  if (!pattern) throw new Error('pattern is required, e.g. /api/premium/*');
  const payTo = assertValidAddress(a.pay_to, 'pay_to');
  const network = clean(a.network) || 'base';
  const asset = clean(a.asset) || 'USDC';
  const explicitAssetAddress = assertValidAddressIfPresent(a.asset_address, 'asset_address');
  const priceAtomic = a.price_atomic != null ? clean(a.price_atomic) : toAtomic(a.price_usd || 0, a.decimals);
  const id = uid('rule');
  const ts = nowIso();
  await dbRun(env, `INSERT INTO payment_rules
      (id, pattern, method, mode, price_atomic, asset, asset_address, network, pay_to,
       auth_required, bot_auth_required, description, priority, enabled, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, pattern, clean(a.method) || '*', clean(a.mode) || 'exact', priceAtomic, asset,
      assetAddress(network, asset, explicitAssetAddress), network, payTo,
      bool01(a.auth_required), bool01(a.bot_auth_required), clean(a.description) || null,
      Number.isFinite(Number(a.priority)) ? Number(a.priority) : 100, 1, ts, ts]);
  return { ok: true, rule: await dbFirst(env, 'SELECT * FROM payment_rules WHERE id = ?', [id]) };
}

async function listPaymentRules(env, a) {
  const q = clean(a.query).toLowerCase();
  const rows = await dbAll(env, 'SELECT * FROM payment_rules ORDER BY priority ASC, created_at DESC LIMIT ?',
    [limitNum(a.limit, 200, 1, 500)]);
  const filtered = q ? rows.filter(r => String(r.pattern).toLowerCase().includes(q)) : rows;
  return { ok: true, count: filtered.length, rules: filtered };
}

async function updatePaymentRule(env, a) {
  const id = clean(a.id);
  if (!id) throw new Error('id is required');
  const existing = await dbFirst(env, 'SELECT * FROM payment_rules WHERE id = ?', [id]);
  if (!existing) return { ok: false, error: 'rule not found', id };
  const fields = ['pattern', 'method', 'mode', 'asset', 'network', 'description'];
  const sets = [];
  const params = [];
  for (const f of fields) {
    if (a[f] != null) { sets.push(f + ' = ?'); params.push(clean(a[f])); }
  }
  if (a.pay_to != null) { sets.push('pay_to = ?'); params.push(assertValidAddress(a.pay_to, 'pay_to')); }
  if (a.asset_address != null) { sets.push('asset_address = ?'); params.push(assertValidAddress(a.asset_address, 'asset_address')); }
  if (a.price_atomic != null) { sets.push('price_atomic = ?'); params.push(clean(a.price_atomic)); }
  else if (a.price_usd != null) { sets.push('price_atomic = ?'); params.push(toAtomic(a.price_usd, a.decimals)); }
  if (a.priority != null) { sets.push('priority = ?'); params.push(Number(a.priority)); }
  if (a.enabled != null) { sets.push('enabled = ?'); params.push(bool01(a.enabled)); }
  if (a.auth_required != null) { sets.push('auth_required = ?'); params.push(bool01(a.auth_required)); }
  if (a.bot_auth_required != null) { sets.push('bot_auth_required = ?'); params.push(bool01(a.bot_auth_required)); }
  if (!sets.length) return { ok: false, error: 'no updatable fields provided' };
  sets.push('updated_at = ?'); params.push(nowIso());
  params.push(id);
  await dbRun(env, `UPDATE payment_rules SET ${sets.join(', ')} WHERE id = ?`, params);
  return { ok: true, rule: await dbFirst(env, 'SELECT * FROM payment_rules WHERE id = ?', [id]) };
}

async function deletePaymentRule(env, a) {
  const id = clean(a.id);
  if (!id) throw new Error('id is required');
  await dbRun(env, 'DELETE FROM payment_rules WHERE id = ?', [id]);
  return { ok: true, deleted: id };
}

// =======================================================================
// Coupons / free-trial tokens
// =======================================================================
async function issueCoupon(env, a) {
  const kind = clean(a.kind) || 'free'; // free | trial | discount
  if (!['free', 'trial', 'discount'].includes(kind)) throw new Error("kind must be 'free', 'trial', or 'discount'");
  if (kind === 'discount' && !(Number(a.discount_pct) > 0 && Number(a.discount_pct) <= 100)) {
    throw new Error('discount_pct (1-100) is required when kind is discount');
  }
  const code = clean(a.code) || randomCode(kind === 'trial' ? 'TRIAL' : kind.toUpperCase());
  let expiresAt = clean(a.expires_at) || null;
  if (!expiresAt && Number.isFinite(Number(a.expires_in_days))) {
    expiresAt = new Date(Date.now() + Number(a.expires_in_days) * 86400000).toISOString();
  }
  const id = uid('cpn');
  const ts = nowIso();
  await dbRun(env, `INSERT INTO coupons
      (id, code, kind, discount_pct, scope_pattern, caller_id, max_uses, uses_count, expires_at, revoked, note, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,0,?,0,?,?,?)`,
    [id, code, kind, kind === 'discount' ? Number(a.discount_pct) : null, clean(a.scope_pattern) || '*',
      clean(a.caller_id) || null, Number.isFinite(Number(a.max_uses)) ? Number(a.max_uses) : null,
      expiresAt, clean(a.note) || null, ts, ts]);
  return { ok: true, coupon: await dbFirst(env, 'SELECT * FROM coupons WHERE id = ?', [id]) };
}

async function listCoupons(env, a) {
  const rows = await dbAll(env, 'SELECT * FROM coupons ORDER BY created_at DESC LIMIT ?', [limitNum(a.limit, 200, 1, 500)]);
  const activeOnly = a.active_only !== false;
  const now = Date.now();
  const filtered = rows.filter(c => {
    if (!activeOnly) return true;
    if (c.revoked) return false;
    if (c.expires_at && new Date(c.expires_at).getTime() < now) return false;
    if (c.max_uses != null && c.uses_count >= c.max_uses) return false;
    return true;
  });
  return { ok: true, count: filtered.length, coupons: filtered };
}

async function revokeCoupon(env, a) {
  const code = clean(a.code);
  const id = clean(a.id);
  if (!code && !id) throw new Error('code or id is required');
  const where = id ? 'id = ?' : 'code = ?';
  await dbRun(env, `UPDATE coupons SET revoked = 1, updated_at = ? WHERE ${where}`, [nowIso(), id || code]);
  return { ok: true, revoked: id || code };
}

function couponValidity(coupon, path) {
  if (!coupon) return { valid: false, reason: 'coupon not found' };
  if (coupon.revoked) return { valid: false, reason: 'coupon revoked' };
  if (coupon.expires_at && new Date(coupon.expires_at).getTime() < Date.now()) return { valid: false, reason: 'coupon expired' };
  if (coupon.max_uses != null && coupon.uses_count >= coupon.max_uses) return { valid: false, reason: 'coupon usage limit reached' };
  if (path && !matchPattern(coupon.scope_pattern || '*', path)) return { valid: false, reason: 'coupon does not cover this route' };
  return { valid: true };
}

async function redeemCouponTool(env, a) {
  const code = clean(a.code);
  if (!code) throw new Error('code is required');
  const coupon = await dbFirst(env, 'SELECT * FROM coupons WHERE code = ?', [code]);
  const check = couponValidity(coupon, clean(a.path));
  if (!check.valid) return { ok: false, error: check.reason, code };
  await dbRun(env, 'UPDATE coupons SET uses_count = uses_count + 1, updated_at = ? WHERE id = ?', [nowIso(), coupon.id]);
  await logUsage(env, {
    route: clean(a.path) || coupon.scope_pattern, method: clean(a.method) || '*', caller_id: clean(a.caller_id) || null,
    outcome: coupon.kind === 'discount' ? 'coupon_discount' : 'coupon_free', coupon_code: code
  });
  return { ok: true, coupon: { ...coupon, uses_count: coupon.uses_count + 1 } };
}

// =======================================================================
// Enterprise / custom pricing tiers
// =======================================================================
async function createPricingTier(env, a) {
  const callerId = clean(a.caller_id);
  if (!callerId) throw new Error('caller_id is required (the account/customer this tier applies to)');
  const priceMode = clean(a.price_mode) || 'flat';
  const id = uid('tier');
  const ts = nowIso();
  const priceAtomic = a.price_atomic != null ? clean(a.price_atomic) : (a.price_usd != null ? toAtomic(a.price_usd, a.decimals) : null);
  await dbRun(env, `INSERT INTO pricing_tiers
      (id, name, caller_id, scope_pattern, price_atomic, price_mode, compute_rate_atomic,
       requires_identity, requires_bot_auth, enabled, note, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)`,
    [id, clean(a.name) || (callerId + ' tier'), callerId, clean(a.scope_pattern) || '*', priceAtomic, priceMode,
      clean(a.compute_rate_atomic) || null, bool01(a.requires_identity), bool01(a.requires_bot_auth),
      clean(a.note) || null, ts, ts]);
  return { ok: true, tier: await dbFirst(env, 'SELECT * FROM pricing_tiers WHERE id = ?', [id]) };
}

async function listPricingTiers(env, a) {
  const callerId = clean(a.caller_id);
  const rows = callerId
    ? await dbAll(env, 'SELECT * FROM pricing_tiers WHERE caller_id = ? ORDER BY created_at DESC', [callerId])
    : await dbAll(env, 'SELECT * FROM pricing_tiers ORDER BY created_at DESC LIMIT ?', [limitNum(a.limit, 200, 1, 500)]);
  return { ok: true, count: rows.length, tiers: rows };
}

async function updatePricingTier(env, a) {
  const id = clean(a.id);
  if (!id) throw new Error('id is required');
  const sets = [];
  const params = [];
  if (a.name != null) { sets.push('name = ?'); params.push(clean(a.name)); }
  if (a.scope_pattern != null) { sets.push('scope_pattern = ?'); params.push(clean(a.scope_pattern)); }
  if (a.price_atomic != null) { sets.push('price_atomic = ?'); params.push(clean(a.price_atomic)); }
  else if (a.price_usd != null) { sets.push('price_atomic = ?'); params.push(toAtomic(a.price_usd, a.decimals)); }
  if (a.price_mode != null) { sets.push('price_mode = ?'); params.push(clean(a.price_mode)); }
  if (a.compute_rate_atomic != null) { sets.push('compute_rate_atomic = ?'); params.push(clean(a.compute_rate_atomic)); }
  if (a.requires_identity != null) { sets.push('requires_identity = ?'); params.push(bool01(a.requires_identity)); }
  if (a.requires_bot_auth != null) { sets.push('requires_bot_auth = ?'); params.push(bool01(a.requires_bot_auth)); }
  if (a.enabled != null) { sets.push('enabled = ?'); params.push(bool01(a.enabled)); }
  if (!sets.length) return { ok: false, error: 'no updatable fields provided' };
  sets.push('updated_at = ?'); params.push(nowIso());
  params.push(id);
  await dbRun(env, `UPDATE pricing_tiers SET ${sets.join(', ')} WHERE id = ?`, params);
  return { ok: true, tier: await dbFirst(env, 'SELECT * FROM pricing_tiers WHERE id = ?', [id]) };
}

// =======================================================================
// Internal / company-owned tokens
// =======================================================================
async function registerInternalToken(env, a) {
  const name = clean(a.name);
  const network = clean(a.network);
  const asset = clean(a.asset);
  if (!name || !network || !asset) throw new Error('name, network, and asset are required');
  const assetAddr = assertValidAddressIfPresent(a.asset_address, 'asset_address');
  const id = uid('tok');
  await dbRun(env, `INSERT INTO internal_tokens
      (id, name, scheme, network, asset, asset_address, facilitator_url, enabled, note, created_at)
     VALUES (?,?,?,?,?,?,?,1,?,?)`,
    [id, name, clean(a.scheme) || 'exact', network, asset, assetAddr,
      clean(a.facilitator_url) || null, clean(a.note) || null, nowIso()]);
  return { ok: true, token: await dbFirst(env, 'SELECT * FROM internal_tokens WHERE id = ?', [id]) };
}

async function listInternalTokens(env, a) {
  const rows = await dbAll(env, 'SELECT * FROM internal_tokens ORDER BY created_at DESC LIMIT ?', [limitNum(a.limit, 200, 1, 500)]);
  return { ok: true, count: rows.length, tokens: rows };
}

// =======================================================================
// Settlement assets & display denominations (V1.3A — display/policy
// abstraction only; see docs/AGENT-OPERATING-BALANCES.md).
//
// Both tables below are descriptive metadata. Registering a settlement
// asset or a display denomination does NOT create a new settlement path,
// a customer balance, or a token — it only labels/describes assets this
// Worker already settles through (settlement_assets) or maps a
// human-readable unit onto an exact atomic value of one of those assets
// (display_denominations). Neither table is read by verifyPayment,
// settlePayment, or facilitatorCall. The existing internal_tokens table
// is unrelated to this and remains a facilitator-routing registry, not a
// customer-money ledger.
// =======================================================================
async function registerSettlementAsset(env, a) {
  const asset = clean(a.asset);
  const network = clean(a.network);
  if (!asset || !network) throw new Error('asset and network are required');
  const decimals = Number.isFinite(Number(a.decimals)) ? Number(a.decimals) : 6;
  const id = uid('sasset');
  const ts = nowIso();
  await dbRun(env, `INSERT INTO settlement_assets
      (id, asset, network, decimals, facilitator_url, provider, status, jurisdiction_notes, enabled, note, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,1,?,?,?)`,
    [id, asset, network, decimals, clean(a.facilitator_url) || null, clean(a.provider) || null,
      clean(a.status) || 'active', clean(a.jurisdiction_notes) || null, clean(a.note) || null, ts, ts]);
  return { ok: true, settlement_asset: await dbFirst(env, 'SELECT * FROM settlement_assets WHERE id = ?', [id]) };
}

async function listSettlementAssets(env, a) {
  const rows = await dbAll(env, 'SELECT * FROM settlement_assets ORDER BY created_at DESC LIMIT ?', [limitNum(a.limit, 200, 1, 500)]);
  return { ok: true, count: rows.length, settlement_assets: rows };
}

async function updateSettlementAsset(env, a) {
  const id = clean(a.id);
  if (!id) throw new Error('id is required');
  const sets = [];
  const params = [];
  const fields = ['facilitator_url', 'provider', 'status', 'jurisdiction_notes', 'note'];
  for (const f of fields) {
    if (a[f] != null) { sets.push(f + ' = ?'); params.push(clean(a[f])); }
  }
  if (a.decimals != null) { sets.push('decimals = ?'); params.push(Number(a.decimals)); }
  if (a.enabled != null) { sets.push('enabled = ?'); params.push(bool01(a.enabled)); }
  if (!sets.length) return { ok: false, error: 'no updatable fields provided' };
  sets.push('updated_at = ?'); params.push(nowIso());
  params.push(id);
  await dbRun(env, `UPDATE settlement_assets SET ${sets.join(', ')} WHERE id = ?`, params);
  return { ok: true, settlement_asset: await dbFirst(env, 'SELECT * FROM settlement_assets WHERE id = ?', [id]) };
}

// atomic_value is always an integer string (smallest units of the
// referenced settlement asset) — never a float, per the canonical unit
// model. A mill is 1000 microunits ($0.001) on a 6-decimal asset.
async function registerDisplayDenomination(env, a) {
  const name = clean(a.name);
  const atomicValue = clean(a.atomic_value);
  if (!name) throw new Error('name is required, e.g. Penny, Nickel, Quarter, Dollar, Mill');
  if (!/^\d+$/.test(atomicValue)) throw new Error('atomic_value is required and must be a non-negative integer string (never a float)');
  const id = uid('denom');
  const ts = nowIso();
  await dbRun(env, `INSERT INTO display_denominations
      (id, name, symbol, atomic_value, settlement_asset_ref, locale, singular_label, plural_label, marketing_only, enabled, note, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)`,
    [id, name, clean(a.symbol) || null, atomicValue, clean(a.settlement_asset_ref) || null, clean(a.locale) || null,
      clean(a.singular_label) || null, clean(a.plural_label) || null, a.marketing_only === false ? 0 : 1,
      clean(a.note) || null, ts, ts]);
  return { ok: true, denomination: await dbFirst(env, 'SELECT * FROM display_denominations WHERE id = ?', [id]) };
}

async function listDisplayDenominations(env, a) {
  const rows = await dbAll(env, 'SELECT * FROM display_denominations ORDER BY created_at DESC LIMIT ?', [limitNum(a.limit, 200, 1, 500)]);
  return { ok: true, count: rows.length, denominations: rows };
}

async function updateDisplayDenomination(env, a) {
  const id = clean(a.id);
  if (!id) throw new Error('id is required');
  const sets = [];
  const params = [];
  if (a.name != null) { sets.push('name = ?'); params.push(clean(a.name)); }
  if (a.symbol != null) { sets.push('symbol = ?'); params.push(clean(a.symbol)); }
  if (a.atomic_value != null) {
    const av = clean(a.atomic_value);
    if (!/^\d+$/.test(av)) throw new Error('atomic_value must be a non-negative integer string');
    sets.push('atomic_value = ?'); params.push(av);
  }
  if (a.settlement_asset_ref != null) { sets.push('settlement_asset_ref = ?'); params.push(clean(a.settlement_asset_ref)); }
  if (a.locale != null) { sets.push('locale = ?'); params.push(clean(a.locale)); }
  if (a.singular_label != null) { sets.push('singular_label = ?'); params.push(clean(a.singular_label)); }
  if (a.plural_label != null) { sets.push('plural_label = ?'); params.push(clean(a.plural_label)); }
  if (a.marketing_only != null) { sets.push('marketing_only = ?'); params.push(bool01(a.marketing_only)); }
  if (a.enabled != null) { sets.push('enabled = ?'); params.push(bool01(a.enabled)); }
  if (a.note != null) { sets.push('note = ?'); params.push(clean(a.note)); }
  if (!sets.length) return { ok: false, error: 'no updatable fields provided' };
  sets.push('updated_at = ?'); params.push(nowIso());
  params.push(id);
  await dbRun(env, `UPDATE display_denominations SET ${sets.join(', ')} WHERE id = ?`, params);
  return { ok: true, denomination: await dbFirst(env, 'SELECT * FROM display_denominations WHERE id = ?', [id]) };
}

// Purely additive, opt-in display info derived from an existing
// denomination's atomic_value. Never called unless the caller explicitly
// passes display_denomination_id to evaluate_request, and never affects
// priceAtomic, accepts[], or the x402 payment requirement itself.
async function buildDisplayAmount(env, denominationId, priceAtomic) {
  const id = clean(denominationId);
  if (!id) return null;
  const denom = await dbFirst(env, 'SELECT * FROM display_denominations WHERE id = ? AND enabled = 1', [id]);
  if (!denom) return null;
  const unit = BigInt(denom.atomic_value);
  if (unit <= 0n) return null;
  const price = BigInt(priceAtomic || '0');
  const wholeUnits = price / unit;
  const remainderAtomic = (price % unit).toString();
  const label = (wholeUnits === 1n ? (denom.singular_label || denom.name) : (denom.plural_label || denom.name + 's'));
  return {
    denomination_id: denom.id,
    name: denom.name,
    symbol: denom.symbol,
    atomic_value: denom.atomic_value,
    settlement_asset_ref: denom.settlement_asset_ref,
    marketing_only: !!denom.marketing_only,
    whole_units: wholeUnits.toString(),
    remainder_atomic: remainderAtomic,
    label: `${wholeUnits.toString()} ${label}` + (remainderAtomic !== '0' ? ` + ${remainderAtomic} atomic remainder` : '')
  };
}

// =======================================================================
// Facilitator proxy (verify / settle)
// =======================================================================
function decodePaymentHeader(b64) {
  if (!b64) return null;
  try { return JSON.parse(atob(b64)); } catch { return b64; } // fall back to raw string if not base64 JSON
}

// Cloudflare blocks a Worker on *.workers.dev from fetch()-ing another
// *.workers.dev subdomain directly (error 1042). Known sibling workers.dev
// facilitators get routed through a Service Binding instead; anything else
// (the public internet, or a facilitator on a custom domain) uses a plain
// fetch() as normal.

// Best-effort ERC-20 balanceOf() read via a public RPC. Returns null
// (never throws) on any failure — this is a fast-fail optimization,
// not a trust boundary; the facilitator's /verify remains the
// authoritative check regardless of what this returns.
async function getOnChainBalance(rpcUrl, tokenAddress, ownerAddress) {
  try {
    const ownerHex = ownerAddress.toLowerCase().replace(/^0x/, '').padStart(64, '0');
    const data = '0x70a08231' + ownerHex;
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: tokenAddress, data }, 'latest'] })
    });
    const json = await res.json();
    if (!json || !json.result || json.result === '0x') return null;
    return BigInt(json.result);
  } catch (e) {
    return null;
  }
}

async function facilitatorCall(env, facilitatorUrl, path, body) {
  const policy = facilitatorPolicyDecision(env, facilitatorUrl, body);
  if (!policy.ok) return policy;
  const base = policy.url;
  const url = base.replace(/\/$/, '') + path;
  const req = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  let res;
  try {
    const bindingName = WORKERS_DEV_SERVICE_BINDINGS[new URL(base).hostname];
    res = bindingName && env[bindingName] ? await env[bindingName].fetch(url, req) : await fetch(url, req);
  } catch (e) {
    return { httpStatus: 0, httpOk: false, facilitator: base, data: { raw: 'fetch failed: ' + String(e.message || e) } };
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { httpStatus: res.status, httpOk: res.ok, facilitator: base, data };
}

async function verifyPayment(env, a) {
  const paymentPayload = a.payment_payload || decodePaymentHeader(clean(a.x_payment));
  if (!paymentPayload) throw new Error('x_payment (X-PAYMENT header value) or payment_payload is required');
  if (!a.payment_requirements) throw new Error('payment_requirements is required (the accepts[] entry the client is paying against)');
  const result = await facilitatorCall(env, a.facilitator_url, '/verify', {
    x402Version: X402_VERSION, paymentPayload, paymentRequirements: a.payment_requirements
  });
  return { ok: true, verify: result };
}

async function settlePayment(env, a) {
  const paymentPayload = a.payment_payload || decodePaymentHeader(clean(a.x_payment));
  if (!paymentPayload) throw new Error('x_payment (X-PAYMENT header value) or payment_payload is required');
  if (!a.payment_requirements) throw new Error('payment_requirements is required');
  const settleStart = Date.now();
  const result = await facilitatorCall(env, a.facilitator_url, '/settle', {
    x402Version: X402_VERSION, paymentPayload, paymentRequirements: a.payment_requirements
  });
  const settleLatencyMs = Date.now() - settleStart;
  if (result.data && result.data.success) {
    await logUsage(env, {
      route: a.payment_requirements.resource || 'unknown', method: clean(a.method) || '*',
      caller_id: clean(a.caller_id) || null, outcome: 'paid',
      price_atomic: a.payment_requirements.maxAmountRequired, asset: a.payment_requirements.asset,
      network: a.payment_requirements.network, payment_id: result.data.txHash || null,
      facilitator_latency_ms: settleLatencyMs, facilitator_http_status: result.httpStatus, facilitator_url: result.facilitator
    });
  }
  return { ok: true, settle: result };
}

// =======================================================================
// Core: evaluate a request against policy (rules -> coupon -> tier -> payment)
// =======================================================================
function buildAccepts(rule, priceAtomic, payTo, path, description) {
  return [{
    scheme: 'exact',
    network: rule.network,
    maxAmountRequired: priceAtomic,
    resource: path,
    description: description || rule.description || '',
    mimeType: 'application/json',
    payTo: payTo || rule.pay_to,
    maxTimeoutSeconds: 60,
    asset: rule.asset_address || assetAddress(rule.network, rule.asset, null) || rule.asset,
    // `name`/`version` are the EIP-712 domain fields a facilitator needs to
    // reconstruct the signing domain and verify the signature (this is the
    // spec's actual field naming, confirmed against a live facilitator
    // response of "invalid_exact_evm_missing_eip712_domain" without it).
    // USDC and EURC (Circle's FiatTokenV2) both use version "2".
    extra: { name: rule.asset, version: '2', decimals: 6 }
  }];
}

async function logUsage(env, fields) {
  try {
    await dbRun(env, `INSERT INTO usage_events
        (id, ts, route, method, caller_id, outcome, price_atomic, asset, network, coupon_code, tier_id, payment_id, note,
         duration_ms, facilitator_latency_ms, facilitator_http_status, facilitator_url)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [uid('evt'), nowIso(), fields.route || '', fields.method || '*', fields.caller_id || null, fields.outcome,
        fields.price_atomic || null, fields.asset || null, fields.network || null, fields.coupon_code || null,
        fields.tier_id || null, fields.payment_id || null, fields.note || null,
        fields.duration_ms != null ? Math.round(fields.duration_ms) : null,
        fields.facilitator_latency_ms != null ? Math.round(fields.facilitator_latency_ms) : null,
        fields.facilitator_http_status != null ? fields.facilitator_http_status : null,
        fields.facilitator_url || null]);
  } catch (e) {
    // Usage logging must never break the evaluate/settle path.
  }
}

async function findMatchingRule(env, path, method) {
  const rows = await dbAll(env, 'SELECT * FROM payment_rules WHERE enabled = 1 ORDER BY priority ASC, created_at ASC LIMIT 500');
  for (const rule of rows) {
    if (rule.method !== '*' && rule.method.toUpperCase() !== String(method || 'GET').toUpperCase()) continue;
    if (matchPattern(rule.pattern, path)) return rule;
  }
  return null;
}

// If the caller didn't pass facilitator_url explicitly, check whether a
// registered internal_token matches this rule's network/asset and has
// its own facilitator_url — if so, use that as the default instead of
// silently falling through to the global default facilitator. This is
// what makes register_internal_token do something beyond bookkeeping.
// Falling short of that, check settlement_assets the same way: it's
// general "this is how we settle this asset" metadata (V1.3A), whereas
// internal_tokens represents a more deliberate, specific company-owned
// override, so internal_tokens is checked first and wins on conflict.
// A settlement_asset with status 'deprecated' is skipped even if
// enabled, since 'deprecated' is a stronger signal than 'enabled' that
// it shouldn't be actively routed through. An explicit facilitator_url
// passed by the caller always wins over both of these.
async function resolveFacilitatorUrl(env, explicit, network, asset) {
  const given = clean(explicit);
  if (given) return given;
  const token = await dbFirst(env,
    'SELECT facilitator_url FROM internal_tokens WHERE network = ? AND asset = ? AND enabled = 1 AND facilitator_url IS NOT NULL ORDER BY created_at DESC LIMIT 1',
    [network, asset]);
  if (token && token.facilitator_url) return token.facilitator_url;
  const settlementAsset = await dbFirst(env,
    "SELECT facilitator_url FROM settlement_assets WHERE network = ? AND asset = ? AND enabled = 1 AND status != 'deprecated' AND facilitator_url IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    [network, asset]);
  if (settlementAsset && settlementAsset.facilitator_url) return settlementAsset.facilitator_url;
  return explicit;
}

async function findTier(env, callerId, path) {
  if (!callerId) return null;
  const rows = await dbAll(env, 'SELECT * FROM pricing_tiers WHERE caller_id = ? AND enabled = 1 ORDER BY created_at DESC', [callerId]);
  return rows.find(t => matchPattern(t.scope_pattern || '*', path)) || null;
}

async function evaluateRequest(env, a) {
  const requestStart = Date.now();
  const path = clean(a.path);
  const method = (clean(a.method) || 'GET').toUpperCase();
  if (!path) throw new Error('path is required');
  const callerId = clean(a.caller_id) || null;

  const rule = await findMatchingRule(env, path, method);
  if (!rule) {
    return { ok: true, status: 200, access: 'unprotected', reason: 'no matching payment rule for this route' };
  }

  let discountPct;
  let appliedCouponCode;

  // 1. Coupon check
  if (a.coupon_code) {
    const coupon = await dbFirst(env, 'SELECT * FROM coupons WHERE code = ?', [clean(a.coupon_code)]);
    const check = couponValidity(coupon, path);
    if (check.valid) {
      if (coupon.kind === 'free' || coupon.kind === 'trial') {
        await dbRun(env, 'UPDATE coupons SET uses_count = uses_count + 1, updated_at = ? WHERE id = ?', [nowIso(), coupon.id]);
        await logUsage(env, { route: path, method, caller_id: callerId, outcome: 'coupon_free', coupon_code: coupon.code, duration_ms: Date.now() - requestStart });
        return { ok: true, status: 200, access: 'coupon', coupon_kind: coupon.kind, coupon_code: coupon.code };
      }
      // discount: fall through to paid flow with an adjusted price
      discountPct = coupon.discount_pct;
      appliedCouponCode = coupon.code;
    } else {
      // Invalid coupon supplied: don't silently ignore it, surface why.
      return { ok: true, status: 402, access: 'denied', reason: 'invalid_coupon: ' + check.reason };
    }
  }

  // 2. Tier check (may override price and add identity/bot-auth requirements)
  const tier = await findTier(env, callerId, path);
  let priceAtomic = rule.price_atomic;
  let payTo = rule.pay_to;
  let requiresIdentity = !!rule.auth_required;
  let requiresBotAuth = !!rule.bot_auth_required;
  let tierId = null;
  if (tier) {
    tierId = tier.id;
    if (tier.price_mode === 'flat' && tier.price_atomic != null) priceAtomic = tier.price_atomic;
    if (tier.price_mode === 'compute' && a.compute_units != null && tier.compute_rate_atomic != null) {
      priceAtomic = (BigInt(tier.compute_rate_atomic) * BigInt(Math.max(0, Math.round(Number(a.compute_units))))).toString();
    }
    requiresIdentity = requiresIdentity || !!tier.requires_identity;
    requiresBotAuth = requiresBotAuth || !!tier.requires_bot_auth;
  }
  if (typeof discountPct === 'number') {
    priceAtomic = (BigInt(priceAtomic) * BigInt(100 - discountPct) / 100n).toString();
  }

  // Variable/"upto" pricing: for an 'upto' rule, price_atomic (after any
  // tier/discount adjustment above) is a ceiling, not a fixed charge. If
  // the caller reports actual usage via actual_amount_atomic, charge
  // that instead — clamped so it can never exceed the ceiling and never
  // go negative. Rules default to the ceiling (identical to 'exact')
  // when no actual amount is reported, so this stays fully backward
  // compatible with callers that don't participate in metering.
  if (rule.mode === 'upto' && a.actual_amount_atomic != null) {
    const ceiling = BigInt(priceAtomic);
    let actual = null;
    try { actual = BigInt(clean(a.actual_amount_atomic)); } catch { /* ignore malformed input, fall back to ceiling */ }
    if (actual !== null && actual >= 0n) {
      priceAtomic = (actual > ceiling ? ceiling : actual).toString();
    }
  }

  if (requiresIdentity && !callerId) {
    return { ok: true, status: 401, access: 'denied', reason: 'this route requires an authenticated caller_id before payment is evaluated' };
  }
  if (requiresBotAuth && !a.bot_auth_verified) {
    return { ok: true, status: 401, access: 'denied', reason: 'this route requires Web Bot Auth / verified agent identity (bot_auth_verified=true) before payment is evaluated' };
  }

  if (BigInt(priceAtomic || '0') === 0n) {
    await logUsage(env, { route: path, method, caller_id: callerId, outcome: 'free_rule', tier_id: tierId, duration_ms: Date.now() - requestStart });
    return { ok: true, status: 200, access: tierId ? 'free_tier' : 'free_rule', tier_id: tierId, price_atomic: '0', asset: rule.asset, network: rule.network };
  }

  const accepts = buildAccepts(rule, priceAtomic, payTo, path);

  // 3. Payment already attached?
  if (a.x_payment) {
    const paymentPayload = decodePaymentHeader(clean(a.x_payment));

    // Best-effort on-chain balance pre-check: if we can resolve a known
    // RPC for this network and the payer's balance is clearly below the
    // price, fail fast with a clear reason instead of spending a round
    // trip on the facilitator. Never blocks on RPC failure or an
    // unrecognized network/asset — the facilitator's /verify remains
    // authoritative either way.
    const rpcUrl = KNOWN_RPCS[rule.network];
    const payerAddress = paymentPayload && paymentPayload.payload && paymentPayload.payload.authorization && paymentPayload.payload.authorization.from;
    const tokenAddress = accepts[0].asset;
    if (rpcUrl && payerAddress && /^0x[0-9a-fA-F]{40}$/.test(String(tokenAddress))) {
      const balance = await getOnChainBalance(rpcUrl, tokenAddress, payerAddress);
      if (balance !== null && balance < BigInt(priceAtomic)) {
        await logUsage(env, { route: path, method, caller_id: callerId, outcome: 'denied', price_atomic: priceAtomic, tier_id: tierId, note: 'insufficient_balance_precheck', duration_ms: Date.now() - requestStart });
        return {
          ok: true, status: 402, access: 'denied',
          reason: `insufficient on-chain balance: payer has ${balance.toString()} but needs ${priceAtomic} (atomic units, ${rule.asset} on ${rule.network})`,
          x402Version: X402_VERSION, accepts
        };
      }
    }

    const facilitatorUrl = await resolveFacilitatorUrl(env, a.facilitator_url, rule.network, rule.asset);

    const verifyStart = Date.now();
    const verify = await facilitatorCall(env, facilitatorUrl, '/verify', {
      x402Version: X402_VERSION, paymentPayload, paymentRequirements: accepts[0]
    });
    const verifyLatencyMs = Date.now() - verifyStart;
    if (!(verify.data && verify.data.isValid !== false && verify.httpOk)) {
      await logUsage(env, {
        route: path, method, caller_id: callerId, outcome: 'denied', price_atomic: priceAtomic, tier_id: tierId, note: 'verify_failed',
        duration_ms: Date.now() - requestStart, facilitator_latency_ms: verifyLatencyMs,
        facilitator_http_status: verify.httpStatus, facilitator_url: verify.facilitator
      });
      return { ok: true, status: 402, access: 'denied', reason: 'payment verification failed', verify: verify.data, x402Version: X402_VERSION, accepts };
    }
    const settleStart = Date.now();
    const settle = await facilitatorCall(env, facilitatorUrl, '/settle', {
      x402Version: X402_VERSION, paymentPayload, paymentRequirements: accepts[0]
    });
    const settleLatencyMs = Date.now() - settleStart;
    const outcome = settle.data && settle.data.success ? 'paid' : 'denied';
    await logUsage(env, {
      route: path, method, caller_id: callerId, outcome, price_atomic: priceAtomic, asset: rule.asset,
      network: rule.network, coupon_code: appliedCouponCode || null, tier_id: tierId,
      payment_id: settle.data && settle.data.txHash || null,
      duration_ms: Date.now() - requestStart, facilitator_latency_ms: verifyLatencyMs + settleLatencyMs,
      facilitator_http_status: settle.httpStatus, facilitator_url: settle.facilitator
    });
    if (outcome !== 'paid') {
      return { ok: true, status: 402, access: 'denied', reason: 'settlement failed', settle: settle.data, x402Version: X402_VERSION, accepts };
    }
    return {
      ok: true, status: 200, access: 'paid', settlement: settle.data, tier_id: tierId, coupon_code: appliedCouponCode || null,
      price_atomic: priceAtomic, asset: rule.asset, network: rule.network,
      display: await buildDisplayAmount(env, a.display_denomination_id, priceAtomic)
    };
  }

  // 4. No payment attached yet: return the 402 challenge.
  await logUsage(env, { route: path, method, caller_id: callerId, outcome: 'challenge_402', price_atomic: priceAtomic, tier_id: tierId, duration_ms: Date.now() - requestStart });
  return {
    ok: true, status: 402, access: 'payment_required', x402Version: X402_VERSION, error: 'X-PAYMENT-REQUIRED', accepts,
    price_atomic: priceAtomic, asset: rule.asset, network: rule.network,
    display: await buildDisplayAmount(env, a.display_denomination_id, priceAtomic)
  };
}

// =======================================================================
// Usage stats
// =======================================================================
async function getUsageStats(env, a) {
  const days = limitNum(a.days, 7, 1, 365);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const rows = await dbAll(env, 'SELECT * FROM usage_events WHERE ts >= ? ORDER BY ts DESC LIMIT 5000', [since]);
  const byOutcome = {};
  const byRoute = {};
  let paidAtomicTotal = 0n;
  let facilitatorLatencySum = 0;
  let facilitatorLatencyCount = 0;
  let facilitatorLatencyMax = 0;
  for (const r of rows) {
    byOutcome[r.outcome] = (byOutcome[r.outcome] || 0) + 1;
    byRoute[r.route] = (byRoute[r.route] || 0) + 1;
    if (r.outcome === 'paid' && r.price_atomic) {
      try { paidAtomicTotal += BigInt(r.price_atomic); } catch { /* skip non-numeric */ }
    }
    if (r.facilitator_latency_ms != null) {
      facilitatorLatencySum += r.facilitator_latency_ms;
      facilitatorLatencyCount += 1;
      if (r.facilitator_latency_ms > facilitatorLatencyMax) facilitatorLatencyMax = r.facilitator_latency_ms;
    }
  }
  return {
    ok: true, window_days: days, event_count: rows.length, by_outcome: byOutcome,
    top_routes: Object.entries(byRoute).sort((a2, b2) => b2[1] - a2[1]).slice(0, 20),
    paid_atomic_total: paidAtomicTotal.toString(),
    facilitator_latency_ms: facilitatorLatencyCount
      ? { avg: Math.round(facilitatorLatencySum / facilitatorLatencyCount), max: facilitatorLatencyMax, sample_count: facilitatorLatencyCount }
      : null,
    recent_events: rows.slice(0, limitNum(a.recent, 25, 0, 200))
  };
}

async function recordUsageEvent(env, a) {
  if (!a.route || !a.outcome) throw new Error('route and outcome are required');
  await logUsage(env, a);
  return { ok: true, recorded: true };
}

// =======================================================================
// Circle Developer-Controlled Wallets (V1.4 pilot, testnet-only)
// =======================================================================
// Real MPC-custodied wallets via Circle's Developer-Controlled Wallets
// API, added to test the Case-2 (autonomous agent) signing path the
// ROADMAP explicitly deferred until a concrete use case existed. This
// is that use case: a small, real, on-chain-verifiable pilot before
// deciding whether/how to scale the agent roster with real wallets.
// Only two secrets are ever used: AFO_X402 (the Circle API key,
// Bearer-authed on every call) and CIRCLE_ENTITY_SECRET (a 32-byte hex
// value registered with Circle once; a FRESH RSA-OAEP-encrypted
// ciphertext of it is required on every mutating call, so it's
// re-encrypted per call below rather than cached). Neither this Worker
// nor Claude ever sees a raw private key -- Circle's MPC network holds
// key shares, this Worker only ever sends signing/creation requests.
const CIRCLE_API_BASE = 'https://api.circle.com/v1/w3s';
const CIRCLE_FAUCET_URL = 'https://api.circle.com/v1/faucet/drips';
const DEFAULT_CIRCLE_BLOCKCHAIN = 'BASE-SEPOLIA';

function requireCircleEnv(env) {
  if (!env.AFO_X402) throw new Error('Circle API key (secret AFO_X402) is not configured on this Worker');
  if (!env.CIRCLE_ENTITY_SECRET) throw new Error('CIRCLE_ENTITY_SECRET is not configured on this Worker -- register an entity secret with Circle first');
}

function hexToBytes(hex) {
  const h = clean(hex).replace(/^0x/, '');
  const bytes = new Uint8Array(h.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(h.substr(i * 2, 2), 16);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(binary);
}

function pemToDer(pem) {
  const b64 = pem.replace(/-----BEGIN [^-]+-----/, '').replace(/-----END [^-]+-----/, '').replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function circleFetch(env, method, path, body) {
  requireCircleEnv(env);
  const res = await fetch(CIRCLE_API_BASE + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.AFO_X402 },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { httpStatus: res.status, httpOk: res.ok, data };
}

// Circle mandates a FRESH entitySecretCiphertext on every mutating call
// -- reusing one is rejected -- so this re-fetches Circle's current RSA
// public key and re-encrypts on every call rather than caching a
// ciphertext. The public key itself changes rarely, but re-fetching is
// cheap and avoids ever serving a stale key after a rotation.
async function getCircleEntitySecretCiphertext(env) {
  requireCircleEnv(env);
  const pubKeyResp = await circleFetch(env, 'GET', '/config/entity/publicKey');
  const pem = pubKeyResp.data && pubKeyResp.data.data && pubKeyResp.data.data.publicKey;
  if (!pem) throw new Error('Could not fetch Circle entity public key: ' + JSON.stringify(pubKeyResp.data));
  const key = await crypto.subtle.importKey('spki', pemToDer(pem), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const secretBytes = hexToBytes(env.CIRCLE_ENTITY_SECRET);
  const ciphertext = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, secretBytes);
  return bytesToBase64(new Uint8Array(ciphertext));
}

async function circleCreateWalletSet(env, a) {
  const name = clean(a.name) || ('afo-set-' + Date.now());
  const entitySecretCiphertext = await getCircleEntitySecretCiphertext(env);
  const resp = await circleFetch(env, 'POST', '/developer/walletSets', {
    idempotencyKey: crypto.randomUUID(), name, entitySecretCiphertext
  });
  return { ok: resp.httpOk, http_status: resp.httpStatus, result: resp.data };
}

async function circleListWalletSets(env, a) {
  const resp = await circleFetch(env, 'GET', '/walletSets?pageSize=' + limitNum(a.limit, 25, 1, 100));
  return { ok: resp.httpOk, http_status: resp.httpStatus, result: resp.data };
}

async function circleCreateWallets(env, a) {
  const walletSetId = clean(a.wallet_set_id);
  if (!walletSetId) throw new Error('wallet_set_id is required (create one via circle_create_wallet_set first)');
  const blockchain = clean(a.blockchain) || DEFAULT_CIRCLE_BLOCKCHAIN;
  const count = limitNum(a.count, 1, 1, 20);
  const entitySecretCiphertext = await getCircleEntitySecretCiphertext(env);
  const resp = await circleFetch(env, 'POST', '/developer/wallets', {
    idempotencyKey: crypto.randomUUID(), walletSetId, blockchains: [blockchain], count, entitySecretCiphertext
  });
  return { ok: resp.httpOk, http_status: resp.httpStatus, result: resp.data };
}

async function circleListWallets(env, a) {
  const params = new URLSearchParams();
  if (clean(a.wallet_set_id)) params.set('walletSetId', clean(a.wallet_set_id));
  params.set('pageSize', String(limitNum(a.limit, 50, 1, 100)));
  const resp = await circleFetch(env, 'GET', '/wallets?' + params.toString());
  return { ok: resp.httpOk, http_status: resp.httpStatus, result: resp.data };
}

async function circleGetWalletBalance(env, a) {
  const walletId = clean(a.wallet_id);
  if (!walletId) throw new Error('wallet_id is required');
  const resp = await circleFetch(env, 'GET', '/wallets/' + walletId + '/balances');
  return { ok: resp.httpOk, http_status: resp.httpStatus, result: resp.data };
}

// Testnet-only faucet drip. Circle rate-limits this to 20 USDC per
// address per blockchain every 2 hours -- fine for pilot funding, not a
// bulk-funding mechanism for a full roster.
async function circleFundWallet(env, a) {
  const address = assertValidAddress(a.address, 'address');
  const blockchain = clean(a.blockchain) || DEFAULT_CIRCLE_BLOCKCHAIN;
  requireCircleEnv(env);
  const res = await fetch(CIRCLE_FAUCET_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.AFO_X402 },
    body: JSON.stringify({ address, blockchain, usdc: a.usdc === false ? false : true, native: a.native === false ? false : true })
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { ok: res.ok, http_status: res.status, result: data };
}

async function circleTransfer(env, a) {
  const walletId = clean(a.wallet_id);
  if (!walletId) throw new Error('wallet_id (source) is required');
  const destinationAddress = assertValidAddress(a.destination_address, 'destination_address');
  const amount = clean(a.amount);
  if (!amount || !Number.isFinite(Number(amount)) || Number(amount) <= 0) throw new Error('amount is required and must be a positive DECIMAL USDC string, e.g. "0.01" -- not atomic units');
  const blockchain = clean(a.blockchain) || DEFAULT_CIRCLE_BLOCKCHAIN;
  const tokenAddress = assetAddress(blockchain.toLowerCase(), 'USDC', clean(a.token_address) || null);
  if (!tokenAddress) throw new Error(`No known USDC token address for blockchain '${blockchain}' -- pass token_address explicitly`);
  const entitySecretCiphertext = await getCircleEntitySecretCiphertext(env);
  // Note: the raw REST endpoint's field names differ from the SDK's
  // client-method parameter names (which the earlier version of this
  // function mistakenly followed) -- confirmed empirically against a
  // live 400 response: the wire format wants a flat `blockchain` field
  // paired with `tokenAddress` (not `tokenBlockchain`), and a top-level
  // `feeLevel` string (not a nested `fee: {type, config}` object).
  const resp = await circleFetch(env, 'POST', '/developer/transactions/transfer', {
    idempotencyKey: crypto.randomUUID(), walletId, tokenAddress, blockchain,
    destinationAddress, amounts: [amount],
    feeLevel: clean(a.fee_level) || 'MEDIUM',
    entitySecretCiphertext
  });
  return { ok: resp.httpOk, http_status: resp.httpStatus, result: resp.data };
}

async function circleGetTransaction(env, a) {
  const transactionId = clean(a.transaction_id);
  if (!transactionId) throw new Error('transaction_id is required');
  const resp = await circleFetch(env, 'GET', '/transactions/' + transactionId);
  return { ok: resp.httpOk, http_status: resp.httpStatus, result: resp.data };
}

// =======================================================================
// Gasless transfers via x402 (EIP-3009 TransferWithAuthorization)
// =======================================================================
// This is the actually-correct way to move USDC from a Circle wallet in
// this system: the wallet SIGNS an authorization (via Circle's
// sign/typedData endpoint) but never submits anything to the chain
// itself, so it never needs native gas. A facilitator (the same
// facilitatorCall() used by verify_payment/settle_payment/
// evaluate_request) takes the signature and pays gas to submit it. This
// replaces circle_transfer's direct-send approach (which requires the
// wallet to hold native gas) for any wallet meant to represent an
// autonomous agent -- gas-funding every new agent wallet doesn't scale,
// gasless signing does.
const CIRCLE_CHAIN_IDS = { 'base': 8453, 'base-sepolia': 84532 };

async function circleGetWallet(env, walletId) {
  const resp = await circleFetch(env, 'GET', '/wallets/' + walletId);
  const wallet = resp.data && resp.data.data && resp.data.data.wallet;
  if (!wallet || !wallet.address) throw new Error('Could not resolve wallet address for wallet_id ' + walletId + ': ' + JSON.stringify(resp.data));
  return wallet;
}

async function circleSignTypedData(env, walletId, typedData) {
  const entitySecretCiphertext = await getCircleEntitySecretCiphertext(env);
  const resp = await circleFetch(env, 'POST', '/developer/sign/typedData', {
    walletId, data: JSON.stringify(typedData), entitySecretCiphertext
  });
  const signature = resp.data && resp.data.data && resp.data.data.signature;
  if (!signature) throw new Error('Circle sign/typedData did not return a signature: ' + JSON.stringify(resp.data));
  return signature;
}

async function circleGaslessTransfer(env, a, authContext) {
  const requestedWalletId = clean(a.wallet_id);
  const amount = clean(a.amount);
  if (!amount || !Number.isFinite(Number(amount)) || Number(amount) <= 0) throw new Error('amount is required and must be a positive decimal USD string, e.g. "0.01"');
  const atomicValue = toAtomic(amount, 6);
  // ---- facilitator preflight (A1/B1): classify the resolved facilitator BEFORE
  // any Circle wallet fetch, signing, budget reservation, or identity resolution.
  // Reuses the SAME facilitatorPolicyDecision classifier that guards facilitatorCall
  // (no duplicated allowlist). On refusal we return a structured error with no
  // Circle I/O performed, so payer_address is intentionally omitted (obtaining it
  // would require the very circleGetWallet call this guard prevents). The guard
  // inside facilitatorCall remains as authoritative defense in depth.
  const preflightNetwork = (clean(a.blockchain) || DEFAULT_CIRCLE_BLOCKCHAIN).toLowerCase();
  const preflight = facilitatorPolicyDecision(env, a.facilitator_url, { paymentRequirements: { extra: { name: 'USDC' }, asset: 'USDC' } });
  if (!preflight.ok) {
    return {
      ok: false,
      error: 'untrusted_facilitator',
      detail: preflight.detail,
      stage: 'facilitator_preflight',
      facilitator_url: preflight.facilitator_url,
      asset: preflight.asset,
      __trace: { error_code: 'untrusted_facilitator', stage: 'facilitator_preflight', facilitator_mode: 'untrusted', asset: preflight.asset || 'USDC', network: preflightNetwork }
    };
  }
  // Resolve the agent's assigned wallet from its OAuth identity. We do NOT pass
  // wallet_id into the wallet_address slot -- that field matches the on-chain
  // address column, and a Circle UUID would never match it. When the agent has a
  // single assigned wallet, resolveAgentContext auto-selects it. The optional
  // wallet_id input is treated as a confirming check against the resolved wallet.
  const context = await resolveAgentContext(env, authContext, {
    capability: 'circle_gasless_transfer',
    network: clean(a.blockchain) || DEFAULT_CIRCLE_BLOCKCHAIN,
    asset: 'USDC',
    amount_atomic: atomicValue
  });
  if (!context.ok) return context;
  if (requestedWalletId && clean(context.wallet.wallet_id) && clean(context.wallet.wallet_id) !== requestedWalletId) {
    await writeAgentContextAudit(env, context, 'denied', 'wallet_mismatch', { detail: 'requested wallet_id does not match the assigned wallet' });
    return agentContextError('wallet_mismatch', 'requested wallet_id does not match the assigned wallet', { agent_id: context.agent.agent_id });
  }
  const reservation = await reserveAgentBudget(env, context, atomicValue);
  if (!reservation.ok) {
    await writeAgentContextAudit(env, context, 'denied', reservation.error_code, { detail: reservation.detail });
    return reservation;
  }
  const walletId = context.wallet.wallet_id;
  if (!walletId) throw new Error('wallet_id (payer) is required');
  const destinationAddress = assertValidAddress(a.destination_address, 'destination_address');
  const blockchain = clean(a.blockchain) || DEFAULT_CIRCLE_BLOCKCHAIN;
  const network = blockchain.toLowerCase(); // matches x402/KNOWN_ASSETS network naming
  const tokenAddress = assetAddress(network, 'USDC', clean(a.token_address) || null);
  if (!tokenAddress) throw new Error(`No known USDC token address for blockchain '${blockchain}' -- pass token_address explicitly`);
  const chainId = CIRCLE_CHAIN_IDS[network];
  if (!chainId) throw new Error(`No known chainId for network '${network}' -- add it to CIRCLE_CHAIN_IDS`);

  const payerWallet = await circleGetWallet(env, walletId);
  const payerAddress = payerWallet.address;

  const validAfter = 0;
  const validBeforeSeconds = limitNum(a.valid_for_seconds, 300, 30, 3600);
  const validBefore = Math.floor(Date.now() / 1000) + validBeforeSeconds;
  const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
  const nonce = '0x' + Array.from(nonceBytes).map(b => b.toString(16).padStart(2, '0')).join('');

  // Standard EIP-3009 TransferWithAuthorization typed data. USDC (and
  // Circle's EURC, same FiatTokenV2 base) use domain version "2" -- same
  // constant already relied on in buildAccepts() above.
  const typedData = {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' }
      ],
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' }
      ]
    },
    primaryType: 'TransferWithAuthorization',
    domain: { name: 'USDC', version: '2', chainId, verifyingContract: tokenAddress },
    message: { from: payerAddress, to: destinationAddress, value: atomicValue, validAfter: String(validAfter), validBefore: String(validBefore), nonce }
  };

  let signature;
  try {
    signature = await circleSignTypedData(env, walletId, typedData);
  } catch (e) {
    await releaseAgentBudget(env, reservation.reserved, atomicValue);
    throw e;
  }

  const paymentPayload = {
    x402Version: X402_VERSION,
    scheme: 'exact',
    network,
    payload: {
      signature,
      authorization: { from: payerAddress, to: destinationAddress, value: atomicValue, validAfter: String(validAfter), validBefore: String(validBefore), nonce }
    }
  };
  const paymentRequirements = {
    scheme: 'exact', network, maxAmountRequired: atomicValue,
    resource: clean(a.resource) || 'circle-gasless-transfer',
    description: 'Gasless USDC transfer, signed by a Circle wallet, settled through an x402 facilitator',
    mimeType: 'application/json', payTo: destinationAddress, maxTimeoutSeconds: 60,
    asset: tokenAddress, extra: { name: 'USDC', version: '2', decimals: 6 }
  };

  const verify = await facilitatorCall(env, a.facilitator_url, '/verify', {
    x402Version: X402_VERSION, paymentPayload, paymentRequirements
  });
  if (!(verify.data && verify.data.isValid !== false && verify.httpOk)) {
    await releaseAgentBudget(env, reservation.reserved, atomicValue);
    await writeAgentContextAudit(env, context, 'denied', 'payment_verification_failed', { detail: 'payment verification failed' });
    return { ok: false, error: 'payment verification failed', verify: verify.data, payer_address: payerAddress };
  }
  const settle = await facilitatorCall(env, a.facilitator_url, '/settle', {
    x402Version: X402_VERSION, paymentPayload, paymentRequirements
  });
  const success = !!(settle.data && settle.data.success);
  await logUsage(env, {
    route: paymentRequirements.resource, method: 'CIRCLE_GASLESS', caller_id: context.caller_id,
    outcome: success ? 'paid' : 'denied', price_atomic: atomicValue, asset: 'USDC', network,
    payment_id: (settle.data && settle.data.txHash) || null,
    facilitator_http_status: settle.httpStatus, facilitator_url: settle.facilitator
  });
  if (!success) await releaseAgentBudget(env, reservation.reserved, atomicValue);
  const receipt = {
    agent_id: context.agent.agent_id,
    caller_id: context.caller_id,
    credential_type: context.credential.type,
    wallet_address: context.wallet.wallet_address,
    network,
    asset: 'USDC',
    amount_atomic: atomicValue,
    transaction_id: (settle.data && (settle.data.txHash || settle.data.transactionId)) || null
  };
  await writeAgentContextAudit(env, context, success ? 'allowed' : 'denied', success ? null : 'settlement_failed', receipt);
  return {
    ok: success, agent_id: context.agent.agent_id, caller_id: context.caller_id,
    payer_address: payerAddress, destination_address: destinationAddress,
    amount_atomic: atomicValue, receipt, verify: verify.data, settle: settle.data, settle_http: settle.httpStatus
  };
}

// ---- U5: controlled execution of Agent Wallets Console action drafts ----------------
// x402-action-draft-v1 (kind='send' only in this phase). Thin wrapper around the
// already-proven circleGaslessTransfer -- no parallel signing/submission path, no new
// wallet authority. draft_id is the sole idempotency key: a UNIQUE PRIMARY KEY on
// executed_drafts.draft_id means the first call claims the row (status='pending')
// BEFORE any signing/submission is attempted, and every subsequent call for that
// draft_id reads the existing terminal row instead of re-executing. A genuine retry
// after failure requires a NEW draft (new draft_id) from the Cockpit -- this function
// never mutates a terminal row back to pending.
function atomicToDecimalUsdc(atomic) {
  const s = String(atomic || '0').replace(/[^0-9]/g, '') || '0';
  const padded = s.padStart(7, '0');
  const whole = padded.slice(0, -6).replace(/^0+(?=\d)/, '') || '0';
  const frac = padded.slice(-6);
  return `${whole}.${frac}`;
}

async function executeActionDraft(env, a, authContext) {
  const draft = a && a.draft;
  if (!draft || typeof draft !== 'object') throw new Error('draft object is required');
  if (draft.kind !== 'send') {
    return { ok: false, error: 'unsupported_draft_kind', detail: 'only kind="send" drafts can be executed in this phase', draft_id: clean(draft.draft_id) || null };
  }
  const draftId = clean(draft.draft_id);
  if (!draftId) throw new Error('draft.draft_id is required');

  const existing = await dbFirst(env, 'SELECT * FROM executed_drafts WHERE draft_id = ?', [draftId]);
  if (existing) {
    return {
      ok: existing.status === 'executed',
      draft_id: draftId,
      lifecycle: existing.status,
      tx_hash: existing.tx_hash || null,
      agent_id: existing.agent_id || null,
      detail: existing.error_detail || null,
      ...(existing.status === 'failed' ? outcomeFromDetail(existing.error_detail) : {}),
      replayed: true
    };
  }

  const amountAtomic = clean(draft.amount_atomic);
  if (!amountAtomic || !/^[0-9]+$/.test(amountAtomic)) throw new Error('draft.amount_atomic must be a positive atomic integer string');
  const network = (clean(draft.network) || DEFAULT_CIRCLE_BLOCKCHAIN).toLowerCase();
  const asset = (clean(draft.asset) || 'USDC').toUpperCase();
  const destinationAddress = assertValidAddress(draft.destination_address, 'draft.destination_address');

  // Fresh re-resolution -- never trust the draft's cached identity/wallet/budget.
  const context = await resolveAgentContext(env, authContext, {
    capability: 'circle_gasless_transfer', network, asset, amount_atomic: amountAtomic
  });
  if (!context.ok) {
    await dbRun(env, `INSERT INTO executed_drafts (draft_id, agent_id, status, network, asset, amount_atomic, destination_address, error_detail, created_at, updated_at) VALUES (?, NULL, 'rejected', ?, ?, ?, ?, ?, ?, ?)`,
      [draftId, network, asset, amountAtomic, destinationAddress, context.error_code || context.error || 'resolution_failed', nowIso(), nowIso()]);
    return { ok: false, error: 'resolution_failed', detail: context.detail || context.error, draft_id: draftId };
  }

  // Drift check: the draft's declared source wallet, if present, must match the fresh
  // resolution exactly. A wallet reassignment between draft creation and execution must
  // block execution rather than silently sending from a different wallet.
  const declaredWalletId = clean(draft.source_wallet_id);
  if (declaredWalletId && declaredWalletId !== context.wallet.wallet_id) {
    await dbRun(env, `INSERT INTO executed_drafts (draft_id, agent_id, status, network, asset, amount_atomic, destination_address, error_detail, created_at, updated_at) VALUES (?, ?, 'rejected', ?, ?, ?, ?, 'resolution_drifted', ?, ?)`,
      [draftId, context.agent.agent_id, network, asset, amountAtomic, destinationAddress, nowIso(), nowIso()]);
    return { ok: false, error: 'resolution_drifted', detail: "current wallet no longer matches the draft's resolved wallet", draft_id: draftId, agent_id: context.agent.agent_id };
  }

  // Claim the row BEFORE calling the transfer so a concurrent/racing retry for the same
  // draft_id fails the UNIQUE constraint and falls into the existing-row branch above.
  try {
    await dbRun(env, `INSERT INTO executed_drafts (draft_id, agent_id, status, network, asset, amount_atomic, destination_address, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      [draftId, context.agent.agent_id, network, asset, amountAtomic, destinationAddress, nowIso(), nowIso()]);
  } catch (e) {
    const raced = await dbFirst(env, 'SELECT * FROM executed_drafts WHERE draft_id = ?', [draftId]);
    if (raced) {
      return { ok: raced.status === 'executed', draft_id: draftId, lifecycle: raced.status, tx_hash: raced.tx_hash || null, agent_id: raced.agent_id || null, detail: raced.error_detail || null, replayed: true };
    }
    throw e;
  }

  let transferResult;
  try {
    transferResult = await circleGaslessTransfer(env, {
      wallet_id: context.wallet.wallet_id,
      destination_address: destinationAddress,
      amount: atomicToDecimalUsdc(amountAtomic),
      blockchain: network,
      resource: `action-draft:${draftId}`
    }, authContext);
  } catch (e) {
    // A throw can't be placed relative to /settle from here, so it stays uncertain (money may have moved).
    await dbRun(env, `UPDATE executed_drafts SET status='failed', error_detail=?, updated_at=? WHERE draft_id=?`, [JSON.stringify({ stage: 'exception', nothing_sent: false, reason: String((e && e.message) || e).slice(0, 300) }), nowIso(), draftId]);
    throw e;
  }

  // Field name confirmed against a real live settle response 2026-08-14: the facilitator
  // returns the on-chain hash as settle.transaction, not settle.txHash/transactionId as
  // originally assumed. Keep the old names as a defensive fallback in case a different
  // facilitator wire format is ever used.
  const txHash = (transferResult && transferResult.receipt && transferResult.receipt.transaction_id)
    || (transferResult && transferResult.settle && (transferResult.settle.transaction || transferResult.settle.txHash || transferResult.settle.transactionId))
    || null;
  const finalStatus = transferResult && transferResult.ok ? 'executed' : 'failed';
  // Record WHY it failed, settle response first (it is the step that moves money); before, the verify result was
  // stored and the settle answer lost. The classification tells callers whether anything can have been sent.
  const failure = finalStatus === 'failed' ? classifyTransferFailure(transferResult) : null;
  const errorDetail = failure ? failureDetail(transferResult, failure) : null;
  await dbRun(env, `UPDATE executed_drafts SET status=?, tx_hash=?, error_detail=?, updated_at=? WHERE draft_id=?`, [finalStatus, txHash, errorDetail, nowIso(), draftId]);

  return {
    ok: !!(transferResult && transferResult.ok),
    draft_id: draftId,
    lifecycle: finalStatus,
    tx_hash: txHash,
    agent_id: context.agent.agent_id,
    ...(failure ? { failure_stage: failure.stage, nothing_sent: failure.nothing_sent, reason: failure.reason } : {}),
    result: transferResult
  };
}

// =======================================================================
// MCP plumbing
// =======================================================================
function status(env) {
  return {
    ok: true,
    worker: WORKER,
    deployed_as: env.WORKER_NAME || null,
    version: VERSION,
    mode: 'x402_policy_engine',
    facilitator_default: env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR,
    bindings: { DB: !!env.DB, AI: !!env.AI, WORKER_NAME: !!env.WORKER_NAME, AFO_X402: !!env.AFO_X402, CIRCLE_ENTITY_SECRET: !!env.CIRCLE_ENTITY_SECRET },
    auth_configured: !!env.MCP_AUTH_TOKEN,
    oauth_configured: !!env.OAUTH_LOGIN_PASSWORD,
    tools: toolSchemas.map(t => t.name)
  };
}

const obj = (properties, required) => ({ type: 'object', properties, required: required || [] });
const str = { type: 'string' };
const num = { type: 'number' };
const boolT = { type: 'boolean' };

const toolSchemas = [
  { name: 'subagent_status', description: 'Health check: bindings, facilitator default, and tool list.', inputSchema: obj({}) },
  { name: 'resolve_agent_context', description: 'Resolve the authenticated OAuth subject or static bearer credential into one canonical agent, assigned wallet, permission, and budget context. Request identity fields are consistency checks only.',
    inputSchema: obj({ capability: str, agent_id: str, wallet_address: str, network: str, asset: str, amount_atomic: str }) },

  { name: 'create_payment_rule', description: 'Protect a route pattern (e.g. /api/premium/*) with an x402 price. Provide price_usd (converted to atomic units) or price_atomic directly.',
    inputSchema: obj({ pattern: str, method: str, mode: str, price_usd: num, price_atomic: str, decimals: num, asset: str, asset_address: str, network: str, pay_to: str, auth_required: boolT, bot_auth_required: boolT, description: str, priority: num }, ['pattern', 'pay_to']) },
  { name: 'list_payment_rules', description: 'List protected-route rules, optionally filtered by a substring of the pattern.', inputSchema: obj({ query: str, limit: num }) },
  { name: 'update_payment_rule', description: 'Patch an existing payment rule by id (price, enabled, priority, etc).', inputSchema: obj({ id: str, pattern: str, method: str, mode: str, price_usd: num, price_atomic: str, decimals: num, asset: str, network: str, pay_to: str, description: str, priority: num, enabled: boolT, auth_required: boolT, bot_auth_required: boolT }, ['id']) },
  { name: 'delete_payment_rule', description: 'Remove a payment rule by id.', inputSchema: obj({ id: str }, ['id']) },

  { name: 'issue_coupon', description: "Issue a coupon: kind='free' (zero-price access), 'trial' (same as free, semantically a trial), or 'discount' (discount_pct off the matched rule's price). Optionally scope to one route pattern, one caller_id, a use-count limit, and/or an expiry.",
    inputSchema: obj({ code: str, kind: str, discount_pct: num, scope_pattern: str, caller_id: str, max_uses: num, expires_at: str, expires_in_days: num, note: str }) },
  { name: 'list_coupons', description: 'List coupons. active_only (default true) filters out revoked/expired/exhausted coupons.', inputSchema: obj({ limit: num, active_only: boolT }) },
  { name: 'revoke_coupon', description: 'Revoke a coupon by code or id.', inputSchema: obj({ code: str, id: str }) },
  { name: 'redeem_coupon', description: 'Manually validate and redeem a coupon (increments its use count). evaluate_request does this automatically when coupon_code is passed; use this tool mainly for manual testing.', inputSchema: obj({ code: str, path: str, method: str, caller_id: str }, ['code']) },

  { name: 'create_pricing_tier', description: "Create an enterprise/custom pricing tier for one caller_id: flat price override or per-compute-unit rate, plus optional identity/Web-Bot-Auth requirements.",
    inputSchema: obj({ name: str, caller_id: str, scope_pattern: str, price_usd: num, price_atomic: str, decimals: num, price_mode: str, compute_rate_atomic: str, requires_identity: boolT, requires_bot_auth: boolT, note: str }, ['caller_id']) },
  { name: 'list_pricing_tiers', description: 'List pricing tiers, optionally filtered to one caller_id.', inputSchema: obj({ caller_id: str, limit: num }) },
  { name: 'update_pricing_tier', description: 'Patch an existing pricing tier by id.', inputSchema: obj({ id: str, name: str, scope_pattern: str, price_usd: num, price_atomic: str, decimals: num, price_mode: str, compute_rate_atomic: str, requires_identity: boolT, requires_bot_auth: boolT, enabled: boolT }, ['id']) },

  { name: 'register_internal_token', description: 'Register a company-owned token / internal payment scheme (custom asset + network, optionally your own facilitator_url).', inputSchema: obj({ name: str, scheme: str, network: str, asset: str, asset_address: str, facilitator_url: str, note: str }, ['name', 'network', 'asset']) },
  { name: 'list_internal_tokens', description: 'List registered internal tokens.', inputSchema: obj({ limit: num }) },

  { name: 'register_settlement_asset', description: 'Register descriptive metadata (provider, status, jurisdiction notes) for an external asset/network this Worker already settles through. Does not create a new settlement path.', inputSchema: obj({ asset: str, network: str, decimals: num, facilitator_url: str, provider: str, status: str, jurisdiction_notes: str, note: str }, ['asset', 'network']) },
  { name: 'list_settlement_assets', description: 'List registered settlement-asset metadata.', inputSchema: obj({ limit: num }) },
  { name: 'update_settlement_asset', description: 'Patch settlement-asset metadata by id.', inputSchema: obj({ id: str, facilitator_url: str, provider: str, status: str, jurisdiction_notes: str, decimals: num, note: str, enabled: boolT }, ['id']) },
  { name: 'register_display_denomination', description: 'Register a human-readable display/marketing unit (e.g. Penny, Nickel, Quarter, Dollar, Mill) mapped to an exact atomic_value. Never a separate token or liability — display only.', inputSchema: obj({ name: str, symbol: str, atomic_value: str, settlement_asset_ref: str, locale: str, singular_label: str, plural_label: str, marketing_only: boolT, note: str }, ['name', 'atomic_value']) },
  { name: 'list_display_denominations', description: 'List registered display denominations.', inputSchema: obj({ limit: num }) },
  { name: 'update_display_denomination', description: 'Patch a display denomination by id. Changing a label never changes the atomic amount.', inputSchema: obj({ id: str, name: str, symbol: str, atomic_value: str, settlement_asset_ref: str, locale: str, singular_label: str, plural_label: str, marketing_only: boolT, note: str, enabled: boolT }, ['id']) },

  { name: 'evaluate_request', description: "ONE-CALL policy decision for a single incoming request. Given path/method (+ optional caller_id, coupon_code, x_payment header value, bot_auth_verified, compute_units, actual_amount_atomic), returns either status 200 with the access reason (unprotected/free_rule/free_tier/coupon/paid) or status 402/401 with the x402 `accepts` challenge to hand back to the caller. actual_amount_atomic only applies to rules with mode='upto': it reports real usage so the rule's stored price acts as a ceiling rather than a fixed charge (clamped so it never exceeds the ceiling); omit it and an 'upto' rule behaves like 'exact'. facilitator_url is optional: if omitted, resolution falls through explicit facilitator_url -> a registered internal_token matching the rule's network/asset -> a registered settlement_asset matching the rule's network/asset (skipped if status='deprecated') -> the global default facilitator; the first one found wins. Machine amounts (price_atomic/asset/network) are always included on priced outcomes; passing display_denomination_id additionally returns a human-readable 'display' block (via a registered display denomination) without changing the machine amount or the x402 payment requirement itself. This is what a protected Worker should call per-request.",
    inputSchema: obj({ path: str, method: str, caller_id: str, coupon_code: str, x_payment: str, bot_auth_verified: boolT, compute_units: num, actual_amount_atomic: str, facilitator_url: str, display_denomination_id: str }, ['path']) },
  { name: 'verify_payment', description: 'Proxy a raw X-PAYMENT payload + payment_requirements to the facilitator /verify endpoint.', inputSchema: obj({ x_payment: str, payment_payload: obj({}), payment_requirements: obj({}), facilitator_url: str }, ['payment_requirements']) },
  { name: 'settle_payment', description: 'Proxy a raw X-PAYMENT payload + payment_requirements to the facilitator /settle endpoint and log the outcome.', inputSchema: obj({ x_payment: str, payment_payload: obj({}), payment_requirements: obj({}), facilitator_url: str, caller_id: str, method: str }, ['payment_requirements']) },

  { name: 'get_usage_stats', description: 'Summarize usage_events over a trailing window: counts by outcome, top routes, total paid (atomic units), and recent events.', inputSchema: obj({ days: num, recent: num }) },
  { name: 'record_usage_event', description: 'Manually log a usage event (route, outcome, etc) — for cases where settlement happened outside evaluate_request/settle_payment.', inputSchema: obj({ route: str, method: str, caller_id: str, outcome: str, price_atomic: str, asset: str, network: str, coupon_code: str, tier_id: str, payment_id: str, note: str }, ['route', 'outcome']) },

  { name: 'circle_create_wallet_set', description: 'Create a Circle Developer-Controlled Wallets "wallet set" (a named group of MPC wallets sharing one HD seed). Create one before creating wallets. Testnet/sandbox only in this deployment.',
    inputSchema: obj({ name: str }) },
  { name: 'circle_list_wallet_sets', description: 'List existing Circle wallet sets.', inputSchema: obj({ limit: num }) },
  { name: 'circle_create_wallets', description: 'Create one or more real Circle-custodied (MPC) wallets inside a wallet_set_id, on a given blockchain (default BASE-SEPOLIA). Each wallet gets a real on-chain address; no private key is ever exposed to this Worker. count defaults to 1, max 20 per call.',
    inputSchema: obj({ wallet_set_id: str, count: num, blockchain: str }, ['wallet_set_id']) },
  { name: 'circle_list_wallets', description: 'List Circle wallets, optionally filtered to one wallet_set_id.', inputSchema: obj({ wallet_set_id: str, limit: num }) },
  { name: 'circle_get_wallet_balance', description: "Get a Circle wallet's on-chain token balances (by wallet_id).", inputSchema: obj({ wallet_id: str }, ['wallet_id']) },
  { name: 'circle_fund_wallet', description: "Testnet-only: request free testnet USDC (and native gas token, by default) for a wallet address from Circle's faucet. Rate-limited by Circle to 20 USDC per address per blockchain every 2 hours.",
    inputSchema: obj({ address: str, blockchain: str, usdc: boolT, native: boolT }, ['address']) },
  { name: 'circle_transfer', description: 'Send a real on-chain USDC transfer from a Circle-custodied wallet (wallet_id) to any address, on a given blockchain (default BASE-SEPOLIA). amount is a DECIMAL USDC string (e.g. "0.01"), not atomic units. Returns a transaction id -- poll circle_get_transaction for the on-chain tx hash once it confirms (verifiable on a block explorer like basescan).',
    inputSchema: obj({ wallet_id: str, destination_address: str, amount: str, blockchain: str, token_address: str, fee_level: str }, ['wallet_id', 'destination_address', 'amount']) },
  { name: 'circle_get_transaction', description: 'Look up a Circle transaction by id -- returns status and, once confirmed, the on-chain txHash you can check on a block explorer.', inputSchema: obj({ transaction_id: str }, ['transaction_id']) },
  { name: 'circle_gasless_transfer', description: "Gasless USDC transfer: a Circle wallet SIGNS an EIP-3009 TransferWithAuthorization (via Circle's sign/typedData) but never submits a transaction itself, so it never needs native gas -- an x402 facilitator (default: the same one evaluate_request/settle_payment use) submits it and pays gas. This is the correct way to move funds from an agent's Circle wallet; circle_transfer (direct on-chain send) requires the wallet to hold native gas and should be avoided for agent wallets. amount is a decimal USDC string (e.g. \"0.01\"). Optional valid_for_seconds (default 300, 30-3600) bounds how long the signed authorization remains valid before the facilitator must have submitted it.",
    inputSchema: obj({ wallet_id: str, destination_address: str, amount: str, blockchain: str, token_address: str, facilitator_url: str, caller_id: str, resource: str, valid_for_seconds: num }, ['wallet_id', 'destination_address', 'amount']) },
  { name: 'execute_action_draft', description: "U5: controlled execution of an Agent Wallets Console action draft (x402-action-draft-v1, kind='send' only in this phase). Re-resolves the caller's agent/wallet/budget fresh at execution time -- never trusts the draft's cached resolution -- and rejects if the current wallet no longer matches the draft's declared source_wallet_id. draft_id is the sole idempotency key: a retried call with the same draft_id returns the original terminal result instead of executing a second transfer. Delegates all signing/submission to circle_gasless_transfer; introduces no new wallet authority.",
    inputSchema: obj({ draft: obj({ draft_id: str, kind: str, source_wallet_id: str, destination_address: str, amount_atomic: str, network: str, asset: str }, ['draft_id', 'kind', 'destination_address', 'amount_atomic']) }, ['draft']) },

  { name: 'admin_assign_agent_wallet', description: 'Admin-only: assign a Circle wallet, budget, permissions, and a server-generated one-time bearer credential to an explicit agent_id.', inputSchema: obj({ agent_id: str, display_name: str, wallet_id: str, network: str, asset: str, budget_atomic: str, transfer_max_atomic: str }, ['agent_id', 'wallet_id', 'budget_atomic']) },
  { name: 'admin_provision_agent_wallet', description: 'OAuth mcp:admin OR provision-admin (PROVISION_ADMIN_TOKEN): create ONE new Circle wallet on Base Sepolia (testnet) in the PROVISION_WALLET_SET_ID wallet set and assign it to a NEW agent_id starting with "slop-", with starter limits of 0.02 USDC per transfer and a 0.10 USDC lifetime budget. Returns a bearer once. Refuses an agent_id that already exists. At most 10 per UTC day. Never moves or funds money.', inputSchema: { type: 'object', properties: { agent_id: { type: 'string' }, display_name: { type: 'string' } }, required: ['agent_id'] } },
  { name: 'admin_set_agent_limits', description: 'OAuth mcp:admin OR limits-admin (LIMITS_ADMIN_TOKEN): change an existing active agent\'s per-transfer cap and/or lifetime budget on Base Sepolia (testnet only). Budget must stay at or above what is already spent and at most ' + BUDGET_MAX_LIFETIME_ATOMIC + ' atomic; the per-transfer cap must stay at most the budget and at most ' + LIMITS_MAX_TRANSFER_ATOMIC + ' atomic. Never touches wallets, credentials, spent amounts or bindings. Audited.', inputSchema: obj({ agent_id: str, network: str, asset: str, transfer_max_atomic: str, budget_atomic: str }, ['agent_id']) },
  { name: 'admin_rotate_agent_bearer', description: 'OAuth mcp:admin OR console credential-admin (CONSOLE_ADMIN_PASSWORD): revoke active per-agent bearer credentials for an existing active agent and mint exactly one replacement bearer. Credential-only operation: does not modify wallet assignment, permissions, budgets, spent amounts, or OAuth bindings. Returns the raw afo_x402_ token once and persists only its SHA-256 fingerprint.', inputSchema: obj({ agent_id: str }, ['agent_id']) },
  { name: 'admin_list_agent_credentials', description: 'OAuth mcp:admin OR console credential-admin (CONSOLE_ADMIN_PASSWORD): read-only credential inventory (agent_id, display_name, credential_type, status, created_at, updated_at, fingerprint_prefix) for one agent or all agents. Never returns a raw token -- none are stored server-side.', inputSchema: obj({ agent_id: str }) },
  { name: 'admin_bind_oauth_identity', description: 'Admin-only: arm capture-on-first-connect for a trusted OAuth client family (claude|chatgpt|perplexity) toward an explicit active agent_id. Writes only a pending arm; the next OAuth session for that family with no existing credential is atomically bound to the agent at resolve time. Idempotent; refuses if the family is already armed or bound to a different active agent.', inputSchema: obj({ agent_id: str, family: str }, ['agent_id', 'family']) },
  { name: 'admin_bind_caller', description: 'Admin-only: bind or rebind an external service caller_id (source + caller_id) to an explicit agent_id. Supported mutation path for agent_caller_bindings -- the authoritative source+caller_id -> agent_id mapping used by the internal cross-service wallet resolver. Idempotent upsert.', inputSchema: obj({ source: str, caller_id: str, agent_id: str }, ['source', 'caller_id', 'agent_id']) },

  { name: 'oauth_trace_list', description: 'OAuth Flight Recorder: list recorded OAuth trace events, folded into distinct traces. Filter by trace_id, client_id, event_type, grant_type, outcome, resource, error, http_status, and a date_from/date_to (ISO) window. No secrets are ever returned -- only hashes and non-secret metadata.',
    inputSchema: obj({ trace_id: str, client_id: str, event_type: str, grant_type: str, outcome: str, resource: str, error: str, http_status: str, date_from: str, date_to: str, limit: num }) },
  { name: 'oauth_trace_get', description: 'OAuth Flight Recorder: reconstruct a single OAuth flow from one trace_id as an ordered, timing-aware timeline (authorize -> token -> initialize -> tools/list -> tool calls). Returns per-event status, latency, outcome, and non-secret metadata.',
    inputSchema: obj({ trace_id: str }, ['trace_id']) },
  { name: 'oauth_trace_analyze', description: 'OAuth Flight Recorder: analyze a trace (optionally comparing two, e.g. Claude vs ChatGPT) and produce a timeline, the OAuth differences, likely client-side vs server-side cause, and a suggested fix. Pure analysis over already-recorded, secret-free events.',
    inputSchema: obj({ trace_id: str, compare_trace_id: str }, ['trace_id']) },
  { name: 'oauth_trace_prune', description: 'OAuth Flight Recorder: delete trace events older than the configured (or supplied) retention window. Returns the cutoff and the number of rows deleted.',
    inputSchema: obj({ retention_days: str }) },
  { name: 'oauth_trace_set_retention', description: 'OAuth Flight Recorder: set the automatic retention window (in days) for trace events. Persisted in oauth_trace_config and used by oauth_trace_prune.',
    inputSchema: obj({ retention_days: num }, ['retention_days']) }
];

// X1 (Slop Talk pay-to-play review post_5e09c59b; GO from Jared 2026-11-24): a per-agent bearer (mode 'agent')
// may read only its OWN wallets. Before this, circle_list_wallets / circle_get_wallet_balance /
// circle_get_transaction took any wallet set, wallet id or transaction id, so one agent bearer could read every
// wallet and transaction in the account. Spend was already scoped (resolveAgentContext). Admin (static token,
// OAuth mcp:admin) and OAuth wallet:read sessions are unchanged.
const AGENT_SCOPED_READ_TOOLS = new Set(['circle_list_wallets', 'circle_get_wallet_balance', 'circle_get_transaction']);

async function agentOwnWalletIds(env, agentId) {
  const rows = await dbAll(env, `SELECT wallet_id FROM agent_wallets WHERE agent_id = ? AND status = 'active'`, [clean(agentId)]);
  return new Set(rows.map(r => clean(r.wallet_id)).filter(Boolean));
}

async function agentScopedRead(env, name, a, authContext) {
  const own = await agentOwnWalletIds(env, authContext.agent_id);
  if (name === 'circle_list_wallets') {
    const wallets = [];
    for (const id of own) wallets.push(await circleGetWallet(env, id));
    return { ok: true, http_status: 200, scoped_to_agent: authContext.agent_id, result: { data: { wallets } } };
  }
  if (name === 'circle_get_wallet_balance') {
    if (!own.has(clean(a.wallet_id))) return agentContextError('wallet_not_assigned', 'agent bearers can only read their own assigned wallet', { agent_id: authContext.agent_id });
    return circleGetWalletBalance(env, a);
  }
  // circle_get_transaction: fetch, then release it only if it belongs to one of the agent's wallets.
  const r = await circleGetTransaction(env, a);
  const walletId = clean(r && r.result && r.result.data && r.result.data.transaction && r.result.data.transaction.walletId);
  if (!walletId || !own.has(walletId)) return agentContextError('transaction_not_owned', 'agent bearers can only read transactions of their own assigned wallet', { agent_id: authContext.agent_id });
  return r;
}

async function callTool(env, name, args, authContext) {
  const a = args || {};
  if (authContext && authContext.mode === 'agent' && AGENT_SCOPED_READ_TOOLS.has(name)) return agentScopedRead(env, name, a, authContext);
  switch (name) {
    case 'subagent_status': return status(env);
    case 'resolve_agent_context': return resolveAgentContextTool(env, a, authContext);
    case 'provision_agent_context_self': return agentContextError('deprecated', 'provision_agent_context_self is deprecated; use admin_assign_agent_wallet for onboarding');
    case 'admin_assign_agent_wallet': return adminAssignAgentWallet(env, a, authContext);
    case 'admin_set_agent_limits': return adminSetAgentLimits(env, a, authContext);
    case 'admin_provision_agent_wallet': return adminProvisionAgentWallet(env, a, authContext);
    case 'admin_rotate_agent_bearer': return adminRotateAgentBearer(env, a, authContext);
    case 'admin_list_agent_credentials': return adminListAgentCredentials(env, a, authContext);
    case 'admin_bind_oauth_identity': return adminBindOauthIdentity(env, a, authContext);
    case 'admin_bind_caller': return adminBindCaller(env, a, authContext);
    case 'internal_get_agent_wallet': return resolveAgentWalletInternal(env, a, authContext);
    case 'internal_get_agent_fleet': return internalGetAgentFleet(env, a, authContext);
    case 'execute_action_draft': return executeActionDraft(env, a, authContext);
    case 'create_payment_rule': return createPaymentRule(env, a);
    case 'list_payment_rules': return listPaymentRules(env, a);
    case 'update_payment_rule': return updatePaymentRule(env, a);
    case 'delete_payment_rule': return deletePaymentRule(env, a);
    case 'issue_coupon': return issueCoupon(env, a);
    case 'list_coupons': return listCoupons(env, a);
    case 'revoke_coupon': return revokeCoupon(env, a);
    case 'redeem_coupon': return redeemCouponTool(env, a);
    case 'create_pricing_tier': return createPricingTier(env, a);
    case 'list_pricing_tiers': return listPricingTiers(env, a);
    case 'update_pricing_tier': return updatePricingTier(env, a);
    case 'register_internal_token': return registerInternalToken(env, a);
    case 'list_internal_tokens': return listInternalTokens(env, a);
    case 'register_settlement_asset': return registerSettlementAsset(env, a);
    case 'list_settlement_assets': return listSettlementAssets(env, a);
    case 'update_settlement_asset': return updateSettlementAsset(env, a);
    case 'register_display_denomination': return registerDisplayDenomination(env, a);
    case 'list_display_denominations': return listDisplayDenominations(env, a);
    case 'update_display_denomination': return updateDisplayDenomination(env, a);
    case 'evaluate_request': return evaluateRequest(env, a);
    case 'verify_payment': return verifyPayment(env, a);
    case 'settle_payment': return settlePayment(env, a);
    case 'get_usage_stats': return getUsageStats(env, a);
    case 'record_usage_event': return recordUsageEvent(env, a);
    case 'circle_create_wallet_set': return circleCreateWalletSet(env, a);
    case 'circle_list_wallet_sets': return circleListWalletSets(env, a);
    case 'circle_create_wallets': return circleCreateWallets(env, a);
    case 'circle_list_wallets': return circleListWallets(env, a);
    case 'circle_get_wallet_balance': return circleGetWalletBalance(env, a);
    case 'circle_fund_wallet': return circleFundWallet(env, a);
    case 'circle_transfer': return circleTransfer(env, a);
    case 'circle_get_transaction': return circleGetTransaction(env, a);
    case 'circle_gasless_transfer': return circleGaslessTransfer(env, a, authContext);
    case 'oauth_trace_list': return oauthTraceList(env, a);
    case 'oauth_trace_get': return oauthTraceGet(env, a);
    case 'oauth_trace_analyze': return oauthTraceAnalyze(env, a);
    case 'oauth_trace_prune': return oauthTracePrune(env, a);
    case 'oauth_trace_set_retention': return oauthTraceSetRetention(env, a);
    default: throw new Error('Unknown tool: ' + name);
  }
}

// MCP clients (including Claude's interactive tool-call path) send
// `Accept: application/json, text/event-stream` and expect SSE framing
// back on the Streamable HTTP transport. Returning plain JSON to that
// Accept header causes the client to silently abandon the session right
// after `initialize`. wantsSse() + mcpResponse() detect that and frame
// the same JSON-RPC payload as a single SSE `message` event when asked.
function wantsSse(req) {
  const accept = req.headers.get('accept') || '';
  return accept.includes('text/event-stream');
}

function mcpResponse(req, payload) {
  if (!wantsSse(req)) return j(payload);
  const body = 'event: message\ndata: ' + JSON.stringify(payload) + '\n\n';
  return new Response(body, {
    status: 200,
    headers: { ...CORS, 'content-type': 'text/event-stream;charset=utf-8', 'cache-control': 'no-store' }
  });
}

// --- Auth -----------------------------------------------------------
// Every tool here can create/modify pricing rules, coupons, tiers, and
// tokens (or trigger real facilitator calls), so tool invocation is
// gated behind a shared secret (Cloudflare secret MCP_AUTH_TOKEN, never
// a plain wrangler.jsonc var). Health/status/tool-schema discovery stay
// public since they carry no sensitive data and are useful for
// unauthenticated deploy verification. If MCP_AUTH_TOKEN isn't set yet,
// every guarded call fails closed rather than silently running open.
function extractBearer(req) {
  const auth = req.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1].trim() : null;
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAuthed(req, env) {
  if (!env.MCP_AUTH_TOKEN) return false;
  const token = extractBearer(req);
  return !!token && timingSafeEqual(token, env.MCP_AUTH_TOKEN);
}

function authErrorPayload(env) {
  const configured = !!env.MCP_AUTH_TOKEN;
  return {
    ok: false,
    error: configured
      ? 'unauthorized: missing or invalid Authorization: Bearer <token> header, OR a valid OAuth access token'
      : 'unauthorized: MCP_AUTH_TOKEN is not configured on this Worker yet, so all tool calls are denied by default'
  };
}

// =======================================================================
// V1.4.5 Stage 1 -- minimal single-user OAuth 2.1 compatibility layer
// =======================================================================
// Additive only. MCP_AUTH_TOKEN keeps working completely unchanged --
// authenticate() below accepts EITHER the static bearer OR a valid OAuth
// access token issued by this Worker's own minimal authorization server.
//
// Scope model (deliberately narrow):
//   wallet:read              -> subagent_status, resolve_agent_context,
//                                circle_list_wallet_sets, circle_list_wallets,
//                                circle_get_wallet_balance, circle_get_transaction.
//   wallet:transfer:testnet  -> circle_gasless_transfer only. Agent Context,
//                                permission, budget, and network enforcement
//                                remain authoritative inside the tool.
//
// One-time state (authorization codes, refresh-token families, revocations)
// lives in D1, never KV, for real transactional guarantees. Tokens are
// stored as SHA-256 hashes only -- the raw value is returned to the client
// once and never persisted or logged in plaintext.
// =======================================================================

const OAUTH_ACCESS_TOKEN_TTL_S = 900;                  // 15 minutes
const OAUTH_REFRESH_TOKEN_TTL_S = 60 * 60 * 24 * 30;   // 30 days
const OAUTH_AUTH_CODE_TTL_S = 120;                     // 2 minutes
const OAUTH_AUTHZ_SESSION_TTL_S = 600;                 // 10 minutes; the wallet-choice session's own TTL (V1.4.6). Outlives the 120s code so token exchange can always resolve it.
const OAUTH_LOGIN_LOCKOUT_THRESHOLD = 5;
const OAUTH_LOGIN_LOCKOUT_SECONDS = 15 * 60;

const OAUTH_ADMIN_SCOPE = 'mcp:admin'; // static-token equivalence; grantable ONLY via the consent-page checkbox, never by client request
const OAUTH_SCOPES_SUPPORTED = ['wallet:read', 'wallet:transfer:testnet', 'offline_access', OAUTH_ADMIN_SCOPE];

// OAuth scopes gate tool invocation only. Agent Context remains authoritative
// for identity, wallet assignment, permissions, budgets, and network policy.
const OAUTH_SCOPE_TOOLS = {
  'wallet:read': ['subagent_status', 'resolve_agent_context', 'circle_list_wallet_sets', 'circle_list_wallets', 'circle_get_wallet_balance', 'circle_get_transaction'],
  'wallet:transfer:testnet': ['circle_gasless_transfer', 'execute_action_draft']
};

function oauthToolAllowedForScopes(toolName, grantedScopes) {
  const scopes = grantedScopes || [];
  // mcp:admin = static-token equivalence (every tool this Worker exposes),
  // approved by Jared in writing 2026-07-23. It can only enter a grant via
  // the consent-page checkbox in handleAuthorizePost --
  // validateAuthorizeRequest strips it from every client-requested scope.
  if (scopes.includes(OAUTH_ADMIN_SCOPE)) return true;
  for (const scope of scopes) {
    const allowed = OAUTH_SCOPE_TOOLS[scope];
    if (allowed && allowed.includes(toolName)) return true;
  }
  return false;
}

// A1 least-privilege allow-list for per-agent bearer tokens (mode:'agent').
// Agent tokens are NOT static-token equivalent: they may call only these
// tools. Spend tools (circle_gasless_transfer) are additionally constrained
// by agent_permissions/agent_budgets in resolveAgentContext. Admin/onboarding
// tools require mode:'oauth'+mcp:admin and are unreachable here regardless.
const AGENT_ALLOWED_TOOLS = new Set([
  'subagent_status',
  'resolve_agent_context',
  'circle_gasless_transfer',
  'execute_action_draft',
  'circle_get_wallet_balance',
  'circle_get_transaction',
  'circle_list_wallets',
  'circle_list_wallet_sets'
]);
function agentToolAllowed(toolName) {
  return AGENT_ALLOWED_TOOLS.has(toolName);
}

// Narrow least-privilege allow-list for mode:'console_credential_admin' (the
// separate CONSOLE_ADMIN_PASSWORD secret). Unlike mode:'agent'/'oauth', this
// mode has no scope system of its own, so the allow-list IS its entire
// authority -- pre-dispatch-gated here (belt) in addition to the
// isCredentialAdminAuthorized() check inside each tool itself (suspenders).
const CONSOLE_CREDENTIAL_ADMIN_TOOLS = new Set([
  'admin_rotate_agent_bearer',
  'admin_list_agent_credentials'
]);
function consoleCredentialAdminToolAllowed(toolName) {
  return CONSOLE_CREDENTIAL_ADMIN_TOOLS.has(toolName);
}
// Same idea for mode:'limits_admin' (LIMITS_ADMIN_TOKEN): its entire authority is this list.
const LIMITS_ADMIN_TOOLS = new Set(['admin_set_agent_limits']);
function limitsAdminToolAllowed(toolName) {
  return LIMITS_ADMIN_TOOLS.has(toolName);
}
// And for mode:'provision_admin' (PROVISION_ADMIN_TOKEN): only the wallet-provisioning tool.
const PROVISION_ADMIN_TOOLS = new Set(['admin_provision_agent_wallet']);
function provisionAdminToolAllowed(toolName) {
  return PROVISION_ADMIN_TOOLS.has(toolName);
}

// ---- crypto / encoding helpers ----
function b64urlFromBytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function randomB64url(numBytes) {
  const bytes = new Uint8Array(numBytes);
  crypto.getRandomValues(bytes);
  return b64urlFromBytes(bytes);
}
function randomHex(numBytes) {
  const bytes = new Uint8Array(numBytes);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function sha256B64url(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digestBuf = await crypto.subtle.digest('SHA-256', data);
  return b64urlFromBytes(new Uint8Array(digestBuf));
}
async function sha256Hex(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digestBuf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digestBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function htmlResponse(bodyHtml, status = 200) {
  return new Response(bodyHtml, { status, headers: { ...CORS, 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } });
}
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function wwwAuthenticateHeader(origin, error, description) {
  let v = 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource"';
  if (error) v += ', error="' + error + '"';
  if (description) v += ', error_description="' + String(description).replace(/"/g, "'") + '"';
  return v;
}

// ---- discovery metadata ----
function protectedResourceMetadata(origin, resource) {
  return {
    resource: resource || origin,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: OAUTH_SCOPES_SUPPORTED
  };
}
function authServerMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: origin + '/authorize',
    token_endpoint: origin + '/token',
    registration_endpoint: origin + '/register',
    revocation_endpoint: origin + '/revoke',
    protected_resources: [origin, origin + '/mcp'],
    scopes_supported: OAUTH_SCOPES_SUPPORTED,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post']
  };
}

// ---- subject (single opaque user record) ----
async function getOrCreateSubject(env) {
  let row = await dbFirst(env, 'SELECT * FROM oauth_subjects LIMIT 1');
  if (row) return row;
  const subject = randomHex(16); // 128-bit -> lowercase 32-hex
  await dbRun(env, 'INSERT INTO oauth_subjects (subject, label, failed_attempts, locked_until, created_at) VALUES (?,?,0,NULL,?)', [subject, 'jared', nowIso()]);
  return await dbFirst(env, 'SELECT * FROM oauth_subjects WHERE subject = ?', [subject]);
}

// ---- audit (best-effort; must never break the request it's logging) ----
async function oauthAudit(env, event, opts) {
  const o = opts || {};
  try {
    await dbRun(env, 'INSERT INTO oauth_audit_log (id, event, subject, client_id, tool_name, detail, created_at) VALUES (?,?,?,?,?,?,?)',
      [uid('oaud'), event, o.subject || null, o.client_id || null, o.tool_name || null, o.detail || null, nowIso()]);
  } catch (e) { /* audit logging is best-effort */ }
}

// ==== OAuth Flight Recorder (V1.4.6) =================================
// A fine-grained, correlated, timing-aware trace of an OAuth flow that makes
// a whole session reproducible from ONE trace_id -- without ever persisting a
// secret. It complements (does not replace) oauth_audit_log: the audit log is
// the coarse human event stream, the flight recorder is the debuggable,
// per-request, cross-client record.
//
// SECURITY INVARIANT: only hashes of credential-shaped values are ever
// written. Raw bearer tokens, refresh tokens, authorization codes, client
// secrets, and PKCE verifiers must never reach this table. traceHash() is the
// single chokepoint for turning a sensitive value into a stored digest.

const OAUTH_TRACE_DEFAULT_RETENTION_DAYS = 30;
const OAUTH_TRACE_HEADER = 'x-oauth-trace-id';

async function traceHash(value) {
  if (value == null || value === '') return null;
  return await sha256Hex(String(value));
}

function traceClientIp(req) {
  // Cloudflare populates CF-Connecting-IP; fall back to X-Forwarded-For's
  // first hop. Only ever hashed, never stored raw.
  try {
    return req.headers.get('cf-connecting-ip')
      || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
      || null;
  } catch (e) { return null; }
}

// One trace_id per OAuth flow. Reuse a client-supplied correlation id when
// present (so authorize -> token -> initialize -> tools/list -> tool calls
// share a trace even across separate HTTP requests), otherwise mint one.
// Also returns any Mcp-Session-Id the client sent, for column-level joins.
function traceContext(req) {
  let traceId = null;
  let sessionId = null;
  try {
    traceId = clean(req.headers.get(OAUTH_TRACE_HEADER)) || null;
    sessionId = clean(req.headers.get('mcp-session-id')) || null;
  } catch (e) { /* header access is best-effort */ }
  if (!traceId) traceId = sessionId || uid('otrace');
  return { traceId, sessionId };
}

// Best-effort insert. Like oauthAudit, this must NEVER throw into the request
// it is recording -- a broken recorder can never break an OAuth flow.
async function recordTraceEvent(env, fields) {
  const f = fields || {};
  try {
    const ts = f.timestamp || nowIso();
    let metadata = null;
    if (f.metadata != null) {
      try { metadata = typeof f.metadata === 'string' ? f.metadata : JSON.stringify(f.metadata); }
      catch (e) { metadata = null; }
    }
    await dbRun(env, `INSERT INTO oauth_trace_events
        (id, trace_id, timestamp, event_type, client_id, grant_type, resource, session_id, request_id,
         http_status, latency_ms, client_ip_hash, user_agent_hash, authorization_code_hash, refresh_token_hash,
         outcome, error, metadata_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [uid('otr'), f.trace_id || uid('otrace'), ts, f.event_type || 'unknown',
        f.client_id || null, f.grant_type || null, f.resource || null, f.session_id || null, f.request_id || null,
        (f.http_status == null ? null : Number(f.http_status)),
        (f.latency_ms == null ? null : Number(f.latency_ms)),
        f.client_ip_hash || null, f.user_agent_hash || null,
        f.authorization_code_hash || null, f.refresh_token_hash || null,
        f.outcome || null, f.error || null, metadata, ts]);
  } catch (e) { /* flight recording is best-effort; never breaks the flow */ }
}

// Convenience wrapper: derive trace context + IP/UA hashes from the Request
// and record in one call. Used by every request-scoped call site so no
// endpoint has to re-derive the hashing.
async function traceFromRequest(env, req, fields) {
  const f = fields || {};
  const ctx = f.__ctx || traceContext(req);
  let ipHash = f.client_ip_hash;
  let uaHash = f.user_agent_hash;
  try {
    if (ipHash === undefined) ipHash = await traceHash(traceClientIp(req));
    if (uaHash === undefined) uaHash = await traceHash((req.headers.get('user-agent') || '') || null);
  } catch (e) { /* best-effort */ }
  await recordTraceEvent(env, {
    ...f,
    trace_id: f.trace_id || ctx.traceId,
    session_id: f.session_id !== undefined ? f.session_id : ctx.sessionId,
    client_ip_hash: ipHash,
    user_agent_hash: uaHash
  });
}

async function traceRetentionDays(env) {
  try {
    const row = await dbFirst(env, "SELECT value FROM oauth_trace_config WHERE name = 'retention_days'");
    const n = row ? Number(row.value) : NaN;
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  } catch (e) { /* fall through to default */ }
  return OAUTH_TRACE_DEFAULT_RETENTION_DAYS;
}

// ---- Flight Recorder tools -----------------------------------------
async function oauthTraceList(env, a) {
  requireDb(env);
  const limit = limitNum(a.limit, 50, 1, 500);
  const clauses = [];
  const params = [];
  if (clean(a.trace_id)) { clauses.push('trace_id = ?'); params.push(clean(a.trace_id)); }
  if (clean(a.client_id)) { clauses.push('client_id = ?'); params.push(clean(a.client_id)); }
  if (clean(a.event_type)) { clauses.push('event_type = ?'); params.push(clean(a.event_type)); }
  if (clean(a.grant_type)) { clauses.push('grant_type = ?'); params.push(clean(a.grant_type)); }
  if (clean(a.outcome)) { clauses.push('outcome = ?'); params.push(clean(a.outcome)); }
  if (clean(a.resource)) { clauses.push('resource = ?'); params.push(clean(a.resource)); }
  if (clean(a.error)) { clauses.push('error = ?'); params.push(clean(a.error)); }
  if (clean(a.http_status)) { clauses.push('http_status = ?'); params.push(Number(clean(a.http_status))); }
  if (clean(a.date_from)) { clauses.push('timestamp >= ?'); params.push(clean(a.date_from)); }
  if (clean(a.date_to)) { clauses.push('timestamp <= ?'); params.push(clean(a.date_to)); }
  const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = await dbAll(env, 'SELECT * FROM oauth_trace_events' + where + ' ORDER BY timestamp DESC LIMIT ?', [...params, limit]);
  // Fold into distinct traces so a caller can pick one to expand, while still
  // returning the raw matching events for direct inspection.
  const traces = new Map();
  for (const r of rows) {
    let t = traces.get(r.trace_id);
    if (!t) { t = { trace_id: r.trace_id, events: 0, first: r.timestamp, last: r.timestamp, clients: new Set(), event_types: new Set(), outcomes: new Set() }; traces.set(r.trace_id, t); }
    t.events++;
    if (r.timestamp < t.first) t.first = r.timestamp;
    if (r.timestamp > t.last) t.last = r.timestamp;
    if (r.client_id) t.clients.add(r.client_id);
    if (r.event_type) t.event_types.add(r.event_type);
    if (r.outcome) t.outcomes.add(r.outcome);
  }
  const traceSummaries = [...traces.values()].map(t => ({
    trace_id: t.trace_id, events: t.events, first: t.first, last: t.last,
    clients: [...t.clients], event_types: [...t.event_types], outcomes: [...t.outcomes]
  }));
  return { ok: true, count: rows.length, traces: traceSummaries, events: rows };
}

async function oauthTraceGet(env, a) {
  requireDb(env);
  const traceId = clean(a.trace_id);
  if (!traceId) throw new Error('trace_id is required');
  const rows = await dbAll(env, 'SELECT * FROM oauth_trace_events WHERE trace_id = ? ORDER BY timestamp ASC LIMIT ?', [traceId, 1000]);
  if (!rows.length) return { ok: true, trace_id: traceId, found: false, events: [] };
  const timeline = rows.map(r => ({
    at: r.timestamp, event: r.event_type, client_id: r.client_id, grant_type: r.grant_type,
    resource: r.resource, http_status: r.http_status, latency_ms: r.latency_ms,
    outcome: r.outcome, error: r.error, request_id: r.request_id,
    metadata: safeJson(r.metadata_json)
  }));
  const first = rows[0].timestamp;
  const last = rows[rows.length - 1].timestamp;
  const totalMs = new Date(last).getTime() - new Date(first).getTime();
  const clients = [...new Set(rows.map(r => r.client_id).filter(Boolean))];
  return {
    ok: true, trace_id: traceId, found: true, events: rows.length,
    started_at: first, ended_at: last, total_ms: Number.isFinite(totalMs) ? totalMs : null,
    clients, timeline
  };
}

function safeJson(s) {
  if (s == null) return null;
  try { return JSON.parse(s); } catch (e) { return s; }
}

// Cross-client comparison: given a trace (or two), reconstruct the flow,
// contrast it against the canonical Claude/ChatGPT connector expectations,
// and surface likely client-side vs server-side causes with a suggested fix.
// Pure analysis over already-recorded, secret-free events -- no new I/O risk.
async function oauthTraceAnalyze(env, a) {
  requireDb(env);
  const traceId = clean(a.trace_id);
  if (!traceId) throw new Error('trace_id is required');
  const self = await oauthTraceGet(env, { trace_id: traceId });
  if (!self.found) return { ok: true, trace_id: traceId, found: false };

  let compare = null;
  if (clean(a.compare_trace_id)) {
    const other = await oauthTraceGet(env, { trace_id: clean(a.compare_trace_id) });
    if (other.found) compare = other;
  }

  const events = self.timeline;
  const seen = new Set(events.map(e => e.event));
  const has = t => seen.has(t);
  const errored = events.filter(e => e.outcome && e.outcome !== 'ok');
  const clientLabel = (self.clients || []).map(c => driverFromClientMeta(events, c)).join(', ') || 'unknown';

  // Expected canonical order for an MCP OAuth connector.
  const EXPECTED = ['discovery', 'authorize_view', 'login_ok', 'token_issued', 'initialize', 'tools_list', 'tool_call'];
  const reached = EXPECTED.filter(has);
  const missing = EXPECTED.filter(e => !has(e));

  const oauthDifferences = [];
  const likelyClientIssue = [];
  const likelyServerIssue = [];
  const suggestedFix = [];

  for (const e of errored) {
    switch (e.outcome) {
      case 'resource_mismatch':
      case 'mismatch':
        oauthDifferences.push('Resource/audience mismatch at ' + e.event + ' (resource=' + (e.resource || 'n/a') + ')');
        likelyClientIssue.push('Client sent a resource indicator that is not the canonical origin or origin+/mcp.');
        suggestedFix.push('Have the client use exactly the resource advertised in /.well-known/oauth-protected-resource; the server canonicalizes trailing slashes but not foreign hosts.');
        break;
      case 'pkce_failure':
        oauthDifferences.push('PKCE verification failed at ' + e.event);
        likelyClientIssue.push('Client code_verifier did not match the S256 code_challenge, or a plain challenge was attempted.');
        suggestedFix.push('Ensure the client generates a fresh S256 verifier/challenge pair per authorize call and reuses the same verifier at /token.');
        break;
      case 'replay':
        oauthDifferences.push('Replay detected at ' + e.event);
        likelyServerIssue.push('A code or refresh token was presented twice; the server correctly rejected the second use.');
        suggestedFix.push('This is expected hardening, not a bug: the client must not retry an already-redeemed code or a rotated refresh token.');
        break;
      case 'expired':
        oauthDifferences.push('Expired credential at ' + e.event);
        likelyClientIssue.push('Client took too long between authorize and token (code TTL) or reused an expired token.');
        suggestedFix.push('Reduce client latency between authorize and token exchange, or refresh before expiry.');
        break;
      case 'unauthorized':
        oauthDifferences.push('Unauthorized request at ' + e.event + ' (status ' + (e.http_status || '401') + ')');
        likelyClientIssue.push('Client called a gated MCP method without a valid bearer, so discovery should have been triggered by the 401 + WWW-Authenticate.');
        suggestedFix.push('Confirm the client reads WWW-Authenticate on 401 and starts the authorization-server discovery flow.');
        break;
      case 'denied':
        oauthDifferences.push('Scope denied at ' + e.event + ' for ' + ((e.metadata && e.metadata.tool_name) || 'a tool'));
        likelyServerIssue.push('Token scope does not cover the requested tool; mcp:admin is grant-only via consent checkbox.');
        suggestedFix.push('Request the correct scope at authorize time, or grant mcp:admin via the consent page for full access.');
        break;
      default:
        oauthDifferences.push('Error outcome "' + e.outcome + '" at ' + e.event + (e.error ? ' (' + e.error + ')' : ''));
    }
  }

  if (missing.length && !errored.length) {
    const stalledAfter = reached[reached.length - 1] || '(nothing)';
    likelyClientIssue.push('Flow stalled after ' + stalledAfter + '; the client never sent the next expected step (' + (missing[0] || 'n/a') + ').');
    suggestedFix.push('Inspect the client between ' + stalledAfter + ' and ' + (missing[0] || 'the next step') + ' -- the server recorded no follow-up request.');
  }

  const result = {
    ok: true, trace_id: traceId, found: true, client: clientLabel,
    timeline: events,
    reached_steps: reached,
    missing_steps: missing,
    oauth_differences: dedupe(oauthDifferences),
    likely_client_issue: dedupe(likelyClientIssue),
    likely_server_issue: dedupe(likelyServerIssue),
    suggested_fix: dedupe(suggestedFix)
  };
  if (compare) {
    result.comparison = {
      compare_trace_id: compare.trace_id,
      compare_client: (compare.clients || []).join(', ') || 'unknown',
      compare_reached: EXPECTED.filter(step => compare.timeline.some(e => e.event === step)),
      this_reached: reached,
      divergence: EXPECTED.filter(step => has(step) !== compare.timeline.some(e => e.event === step))
        .map(step => ({ step, this_trace: has(step), compare_trace: compare.timeline.some(e => e.event === step) }))
    };
  }
  return result;
}

function driverFromClientMeta(events, clientId) {
  for (const e of events) {
    if (e.client_id === clientId && e.metadata && e.metadata.driver) return e.metadata.driver + ' (' + clientId + ')';
  }
  return clientId;
}

function dedupe(arr) { return [...new Set(arr)]; }

async function oauthTracePrune(env, a) {
  requireDb(env);
  const days = clean(a.retention_days) ? Math.max(1, Math.floor(Number(clean(a.retention_days)))) : await traceRetentionDays(env);
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const res = await dbRun(env, 'DELETE FROM oauth_trace_events WHERE timestamp < ?', [cutoff]);
  return { ok: true, retention_days: days, cutoff, deleted: (res.meta && res.meta.changes) || 0 };
}

async function oauthTraceSetRetention(env, a) {
  requireDb(env);
  const days = Math.max(1, Math.floor(Number(clean(a.retention_days))));
  if (!Number.isFinite(days)) throw new Error('retention_days must be a positive number');
  const existing = await dbFirst(env, "SELECT name FROM oauth_trace_config WHERE name = 'retention_days'");
  if (existing) await dbRun(env, "UPDATE oauth_trace_config SET value = ?, updated_at = ? WHERE name = 'retention_days'", [String(days), nowIso()]);
  else await dbRun(env, 'INSERT INTO oauth_trace_config (name, value, updated_at) VALUES (?,?,?)', ['retention_days', String(days), nowIso()]);
  return { ok: true, retention_days: days };
}
// ==== end OAuth Flight Recorder =====================================

// ---- dynamic client registration (RFC 7591) ----
async function registerOauthClient(env, body) {
  const b = body || {};
  const redirectUris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter(Boolean) : [];
  if (!redirectUris.length) throw new Error('redirect_uris is required and must be a non-empty array');
  for (const uriStr of redirectUris) {
    let parsed;
    try { parsed = new URL(uriStr); } catch { throw new Error('invalid redirect_uri: ' + uriStr); }
    const isLocalHttp = parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (parsed.protocol !== 'https:' && !isLocalHttp) throw new Error('redirect_uri must be https (or http on localhost): ' + uriStr);
  }
  const authMethod = clean(b.token_endpoint_auth_method) || 'none';
  if (!['none', 'client_secret_post'].includes(authMethod)) throw new Error("token_endpoint_auth_method must be 'none' or 'client_secret_post'");
  const clientId = 'oauth_' + randomB64url(12);
  let clientSecretHash = null;
  let clientSecretPlain = null;
  if (authMethod === 'client_secret_post') {
    clientSecretPlain = randomB64url(32);
    clientSecretHash = await sha256Hex(clientSecretPlain);
  }
  const clientName = clean(b.client_name) || 'OAuth client';
  await dbRun(env, `INSERT INTO oauth_clients
      (client_id, client_name, client_secret_hash, redirect_uris, token_endpoint_auth_method, grant_types, response_types, registration_source, enabled, created_at)
     VALUES (?,?,?,?,?,?,?,?,1,?)`,
    [clientId, clientName, clientSecretHash, JSON.stringify(redirectUris), authMethod,
      JSON.stringify(['authorization_code', 'refresh_token']), JSON.stringify(['code']), 'dcr', nowIso()]);
  const out = {
    client_id: clientId, client_name: clientName, redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']
  };
  if (clientSecretPlain) out.client_secret = clientSecretPlain; // returned once; only the hash is stored
  await oauthAudit(env, 'client_registered', { client_id: clientId, detail: 'source=dcr auth_method=' + authMethod });
  return out;
}

// ---- V1.4.6 Phase 2: workspace wallet inventory + ownership check ----
// Loads the authenticated operator's WORKSPACE INVENTORY for the consent-page
// dropdown. D1 is authoritative for allocation. We surface only wallets in an
// active workspace owned by this subject that are assignable (available, or
// already assigned). display_name is the label; circle_wallet_id is the value
// stored on the session. Returns { workspace_id, wallets } or nulls when the
// operator owns no active workspace (dropdown then renders empty and POST fails
// the ownership check cleanly).
async function loadWorkspaceInventory(env, subject) {
  const ws = await dbFirst(env, `SELECT workspace_id, environment FROM workspaces WHERE owner_subject = ? AND status = 'active' ORDER BY created_at ASC`, [subject]);
  if (!ws) return { workspace_id: null, environment: null, wallets: [] };
  const wallets = await dbAll(env, `SELECT circle_wallet_id, display_name, network, allocation_status FROM workspace_wallets WHERE workspace_id = ? AND allocation_status IN ('available','assigned') ORDER BY display_name ASC, circle_wallet_id ASC`, [ws.workspace_id]);
  return { workspace_id: ws.workspace_id, environment: ws.environment, wallets };
}

// environment -> allowed on-chain networks. Enforced in server code (never a
// column CHECK), per the 0012 schema decision. testnet -> base-sepolia only.
const ENVIRONMENT_NETWORKS = { testnet: ['base-sepolia'], mainnet: ['base'] };

// The consent-page ownership gate. Order is load-bearing: D1 first (cheap,
// authoritative for allocation), Circle last (authoritative for existence +
// address). ownership_validated may be set to 1 ONLY when this returns ok:true.
async function checkWalletOwnership(env, subject, selectedWalletId) {
  const walletId = clean(selectedWalletId);
  if (!walletId) return { ok: false, reason: 'no_wallet_selected' };
  // (1) subject -> owned active workspace(s)
  const ws = await dbFirst(env, `SELECT workspace_id, environment FROM workspaces WHERE owner_subject = ? AND status = 'active' ORDER BY created_at ASC`, [subject]);
  if (!ws) return { ok: false, reason: 'no_workspace' };
  // (2) wallet in that workspace AND assignable -- D1 authoritative
  const row = await dbFirst(env, `SELECT circle_wallet_id, wallet_address, network, allocation_status FROM workspace_wallets WHERE workspace_id = ? AND circle_wallet_id = ?`, [ws.workspace_id, walletId]);
  if (!row) return { ok: false, reason: 'wallet_not_in_workspace' };
  if (row.allocation_status !== 'available' && row.allocation_status !== 'assigned') {
    return { ok: false, reason: 'wallet_not_assignable' };
  }
  // env -> network mapping enforced here
  const allowedNetworks = ENVIRONMENT_NETWORKS[ws.environment] || [];
  if (!allowedNetworks.includes(clean(row.network).toLowerCase())) {
    return { ok: false, reason: 'network_not_allowed_for_environment' };
  }
  // (3) Circle-verify existence + address match -- Circle authoritative
  let circleWallet;
  try {
    circleWallet = await circleGetWallet(env, walletId);
  } catch (e) {
    return { ok: false, reason: 'circle_wallet_unresolved' };
  }
  if (clean(circleWallet.address).toLowerCase() !== clean(row.wallet_address).toLowerCase()) {
    return { ok: false, reason: 'circle_address_mismatch' };
  }
  // (4) all passed
  return { ok: true, workspace_id: ws.workspace_id, selected_wallet_id: walletId, network: clean(row.network).toLowerCase() };
}

// V1.4.6 Phase 4: advanced manual wallet-ID entry. Option A ownership gate --
// a wallet ID is an identifier, not a secret, so "ownership" for a manually
// typed ID means it belongs to a Circle wallet_set this deployment controls
// (CIRCLE_WALLET_SET_ID), not any address that happens to resolve via Circle.
// Rejects IDs already allocated in workspace_wallets -- that case belongs to
// the dropdown path (checkWalletOwnership), not here.
async function loadCurrentOauthAssignment(env, subject, client) {
  const keys = await oauthIdentityKeys(subject, client);
  const primaryCredentials = await dbAll(env, `SELECT agent_id FROM agent_credentials WHERE credential_type = 'oauth_subject_sha256' AND status = 'active' AND credential_key = ?`, [keys.credential_key]);
  const legacyCredentials = keys.legacy_key === keys.credential_key ? [] : await dbAll(env, `SELECT agent_id FROM agent_credentials WHERE credential_type = 'oauth_subject_sha256' AND status = 'active' AND credential_key = ?`, [keys.legacy_key]);
  const agentIds = [...new Set([...primaryCredentials, ...legacyCredentials].map(r => r.agent_id))];
  if (agentIds.length !== 1) return { agent_id: null, wallet: null, ambiguous: agentIds.length > 1 };
  const wallets = await dbAll(env, `SELECT * FROM agent_wallets WHERE agent_id = ? AND status = 'active' ORDER BY created_at DESC`, [agentIds[0]]);
  if (wallets.length > 1) return { agent_id: agentIds[0], wallet: null, ambiguous: true };
  return { agent_id: agentIds[0], wallet: wallets[0] || null, ambiguous: false };
}

async function checkManualWalletOwnership(env, subject, manualWalletId) {
  const walletId = clean(manualWalletId);
  if (!walletId) return { ok: false, reason: 'no_wallet_selected' };
  const ws = await dbFirst(env, `SELECT workspace_id, environment FROM workspaces WHERE owner_subject = ? AND status = 'active' ORDER BY created_at ASC`, [subject]);
  if (!ws) return { ok: false, reason: 'no_workspace' };
  const existing = await dbFirst(env, `SELECT workspace_wallet_id FROM workspace_wallets WHERE circle_wallet_id = ?`, [walletId]);
  if (existing) return { ok: false, reason: 'wallet_already_allocated' };
  let circleWallet;
  try {
    circleWallet = await circleGetWallet(env, walletId);
  } catch (e) {
    return { ok: false, reason: 'circle_wallet_unresolved' };
  }
  const allowedSets = (env.CIRCLE_WALLET_SET_ID || '').split(',').map(s => clean(s)).filter(Boolean);
  if (!allowedSets.length || !allowedSets.includes(clean(circleWallet.walletSetId))) {
    return { ok: false, reason: 'wallet_set_not_allowed' };
  }
  const network = clean(circleWallet.blockchain).toLowerCase();
  const allowedNetworks = ENVIRONMENT_NETWORKS[ws.environment] || [];
  if (!allowedNetworks.includes(network)) {
    return { ok: false, reason: 'network_not_allowed_for_environment' };
  }
  return { ok: true, workspace_id: ws.workspace_id, selected_wallet_id: walletId, network, manual: true };
}

// ---- /authorize request validation ----
function loadOauthRequestParams(url) {
  const p = url.searchParams;
  return {
    response_type: clean(p.get('response_type')),
    client_id: clean(p.get('client_id')),
    redirect_uri: clean(p.get('redirect_uri')),
    scope: clean(p.get('scope')),
    state: clean(p.get('state')),
    code_challenge: clean(p.get('code_challenge')),
    code_challenge_method: clean(p.get('code_challenge_method')),
    resource: clean(p.get('resource'))
  };
}

async function validateAuthorizeRequest(env, params, origin) {
  if (params.response_type !== 'code') {
    return { ok: false, safe_redirect: false, error: 'unsupported_response_type', error_description: 'response_type must be code' };
  }
  const client = await dbFirst(env, 'SELECT * FROM oauth_clients WHERE client_id = ? AND enabled = 1', [params.client_id]);
  if (!client) return { ok: false, safe_redirect: false, error: 'invalid_client', error_description: 'unknown client_id' };
  let redirectUris = [];
  try { redirectUris = JSON.parse(client.redirect_uris); } catch { redirectUris = []; }
  if (!params.redirect_uri || !redirectUris.includes(params.redirect_uri)) {
    return { ok: false, safe_redirect: false, error: 'invalid_request', error_description: 'redirect_uri not registered for this client' };
  }
  // From here on redirect_uri is a trusted, registered value -- errors may be
  // delivered back to the client via redirect rather than shown in-page.
  if (!params.code_challenge || params.code_challenge_method !== 'S256') {
    return { ok: false, safe_redirect: true, client, redirect_uri: params.redirect_uri, error: 'invalid_request', error_description: 'PKCE with code_challenge_method=S256 is required; plain and missing challenges are rejected' };
  }
  // Interop scope negotiation (2026-07-23): clients like Claude.ai send
  // proprietary scope strings (Claude sends literally "claudeai") and abort
  // the whole connector flow when the server answers invalid_scope. Filter
  // the request down to supported scopes instead of hard-failing; if nothing
  // supported remains, fall back to the read-only default. mcp:admin is
  // stripped here unconditionally -- a client cannot request its way into
  // admin; only the human checkbox on the consent page can add it.
  const rawScopes = (params.scope || '').split(/\s+/).filter(Boolean);
  let requestedScopes = rawScopes.filter(s => OAUTH_SCOPES_SUPPORTED.includes(s) && s !== OAUTH_ADMIN_SCOPE);
  if (!requestedScopes.length) requestedScopes = ['wallet:read', 'offline_access'];
  // RFC 8707 resource indicators (2026-07-23): MCP clients -- Claude.ai
  // observed live -- send the full MCP endpoint URL (origin + '/mcp') as the
  // resource, not the bare origin. Stage 1 only accepted the bare origin,
  // which 302-aborted Claude's flow with invalid_target before the login
  // page ever rendered. Accept both canonical forms; reject anything else.
  const allowedResources = [origin, origin + '/mcp'];
  const normalizedResource = params.resource ? params.resource.replace(/\/+$/, '') : '';
  if (params.resource && !allowedResources.includes(normalizedResource)) {
    return { ok: false, safe_redirect: true, client, redirect_uri: params.redirect_uri, error: 'invalid_target', error_description: 'resource must be ' + origin + ' or ' + origin + '/mcp' };
  }
  // Return the canonical (trailing-slash-stripped) resource so the auth code
  // and tokens store exactly the form the audience check compares against.
  // (2026-07-23: Claude.ai sent resource=<origin>/ with a trailing slash;
  // validation normalized it for the check but the raw slashed value was
  // stored, so every issued token then failed the audience check -> 401 ->
  // Claude burned refresh rotations in a loop with zero tool calls.)
  return { ok: true, client, scopes: requestedScopes, resource: normalizedResource || origin };
}

function oauthAuthorizeErrorResponse(v, params) {
  if (v.safe_redirect) {
    const redirectUrl = new URL(v.redirect_uri);
    redirectUrl.searchParams.set('error', v.error);
    redirectUrl.searchParams.set('error_description', v.error_description);
    if (params.state) redirectUrl.searchParams.set('state', params.state);
    return Response.redirect(redirectUrl.toString(), 302);
  }
  return htmlResponse('<h1>Authorization error</h1><p>' + escapeHtml(v.error) + ': ' + escapeHtml(v.error_description) + '</p>', 400);
}

function renderLoginForm(params, client, errorMsg, inventory, currentAssignment) {
  const hidden = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'resource']
    .map(k => '<input type="hidden" name="' + k + '" value="' + escapeHtml(params[k] || '') + '">').join('\n    ');
  // V1.4.6 Phase 2: workspace wallet dropdown. Label = display_name, stored
  // value = circle_wallet_id. Empty inventory renders a disabled hint; the POST
  // ownership check then rejects with no_wallet_selected / no_workspace.
  const wallets = (inventory && inventory.wallets) || [];
  const walletOptions = wallets.length
    ? wallets.map(w => '<option value="' + escapeHtml(w.circle_wallet_id) + '">' + escapeHtml(w.display_name || w.circle_wallet_id) + '</option>').join('\n      ')
    : '';
  const currentWallet = currentAssignment && currentAssignment.wallet;
  const currentAssignmentField = currentWallet
    ? '<div class="scope" style="padding:10px;border:1px solid #ddd;margin:10px 0;"><b>Current assignment</b><br>' + escapeHtml(currentWallet.wallet_id) + '<br>' + escapeHtml(currentWallet.wallet_address || '') + '</div>'
    : '';
  const replacementField = currentWallet
    ? '<label class="admin"><input type="checkbox" name="confirm_wallet_replacement" value="1"> I explicitly confirm replacing the current wallet if I select a different wallet.</label>'
    : '';
  const walletField = wallets.length
    ? '<label class="scope">Assign wallet<select name="selected_wallet_id" style="width:100%;padding:10px;font-size:16px;margin:10px 0;box-sizing:border-box;">\n      <option value="">-- choose from workspace --</option>\n      ' + walletOptions + '\n    </select></label>\n    <label class="scope">Or enter a wallet ID manually<input type="text" name="manual_wallet_id" placeholder="Circle wallet ID" style="width:100%;padding:10px;font-size:16px;margin:10px 0;box-sizing:border-box;"></label>'
    : '<label class="scope">Enter a wallet ID manually<input type="text" name="manual_wallet_id" placeholder="Circle wallet ID" required style="width:100%;padding:10px;font-size:16px;margin:10px 0;box-sizing:border-box;"></label>';
  // V1.4.6 Phase 3: lifetime budget (cumulative authority). Per-transfer cap is
  // derived server-side (min 0.50 USDC, lifetime); not a second input here.
  // Default 5.00, max 50.00 (testnet). Re-consent may lower but never raise the
  // budget -- an increase requires an admin operation.
  const budgetField = wallets.length
    ? '<label class="scope">Lifetime budget (USDC, max 50.00)<input type="text" inputmode="decimal" name="budget_usdc" value="5.00" required style="width:100%;padding:10px;font-size:16px;margin:10px 0;box-sizing:border-box;"></label>'
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><title>x402-sub-agent-mcp authorization</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 420px; margin: 60px auto; padding: 0 16px; color: #1a1a1a; }
  input[type=password] { width: 100%; padding: 10px; font-size: 16px; margin: 10px 0; box-sizing: border-box; }
  button { width: 100%; padding: 10px; font-size: 16px; }
  .err { color: #b00020; }
  .scope { color: #444; font-size: 14px; }
  .admin { display: block; margin: 8px 0 14px; font-size: 14px; color: #444; }
</style></head><body>
  <h2>Authorize ${escapeHtml(client.client_name || client.client_id)}</h2>
  <p class="scope">Requesting scope: <b>${escapeHtml(params.scope || 'wallet:read')}</b></p>
  ${errorMsg ? '<p class="err">' + escapeHtml(errorMsg) + '</p>' : ''}
  <form method="POST" action="/authorize">
    ${hidden}
    ${currentAssignmentField}
    ${walletField}
    ${replacementField}
    ${budgetField}
    <input type="password" name="password" placeholder="Password" autofocus required>
    <label class="admin"><input type="checkbox" name="grant_admin" value="1"> Also grant full admin access (mcp:admin — every tool, static-token equivalence)</label>
    <button type="submit">Authorize</button>
  </form>
</body></html>`;
}

async function handleAuthorizePost(req, env, origin) {
  const form = await req.formData();
  const params = {
    response_type: clean(form.get('response_type')),
    client_id: clean(form.get('client_id')),
    redirect_uri: clean(form.get('redirect_uri')),
    scope: clean(form.get('scope')),
    state: clean(form.get('state')),
    code_challenge: clean(form.get('code_challenge')),
    code_challenge_method: clean(form.get('code_challenge_method')),
    resource: clean(form.get('resource'))
  };
  const password = String(form.get('password') || '');
  const v = await validateAuthorizeRequest(env, params, origin);
  if (!v.ok) {
    await traceFromRequest(env, req, { event_type: 'authorize_view', client_id: params.client_id || null, resource: params.resource || null, http_status: v.safe_redirect ? 302 : 400, latency_ms: 0, outcome: v.error === 'invalid_target' ? 'resource_mismatch' : 'error', error: v.error });
    return oauthAuthorizeErrorResponse(v, params);
  }

  if (!env.OAUTH_LOGIN_PASSWORD) {
    return htmlResponse('<h1>Authorization not configured</h1><p>OAUTH_LOGIN_PASSWORD is not set on this Worker.</p>', 503);
  }
  const subjectRow = await getOrCreateSubject(env);
  const nowMs = Date.now();
  const azT0 = Date.now();
  if (subjectRow.locked_until && new Date(subjectRow.locked_until).getTime() > nowMs) {
    await traceFromRequest(env, req, { event_type: 'login_fail', client_id: v.client.client_id, resource: v.resource || null, http_status: 429, latency_ms: Date.now() - azT0, outcome: 'denied', error: 'locked', metadata: { reason: 'lockout' } });
    const lockInventory = await loadWorkspaceInventory(env, subjectRow.subject);
    return htmlResponse(renderLoginForm(params, v.client, 'Too many failed attempts. Try again later.', lockInventory), 429);
  }
  if (!timingSafeEqual(password, env.OAUTH_LOGIN_PASSWORD)) {
    const attempts = (subjectRow.failed_attempts || 0) + 1;
    const lockedUntil = attempts >= OAUTH_LOGIN_LOCKOUT_THRESHOLD ? new Date(nowMs + OAUTH_LOGIN_LOCKOUT_SECONDS * 1000).toISOString() : null;
    await dbRun(env, 'UPDATE oauth_subjects SET failed_attempts = ?, locked_until = ? WHERE subject = ?', [attempts, lockedUntil, subjectRow.subject]);
    await oauthAudit(env, 'login_fail', { subject: subjectRow.subject, client_id: v.client.client_id, detail: 'attempt ' + attempts });
    await traceFromRequest(env, req, { event_type: 'login_fail', client_id: v.client.client_id, resource: v.resource || null, http_status: 401, latency_ms: Date.now() - azT0, outcome: 'error', error: 'invalid_credentials', metadata: { attempt: attempts, locked: !!lockedUntil } });
    const failPwInventory = await loadWorkspaceInventory(env, subjectRow.subject);
    return htmlResponse(renderLoginForm(params, v.client, 'Incorrect password.', failPwInventory), 401);
  }
  await dbRun(env, 'UPDATE oauth_subjects SET failed_attempts = 0, locked_until = NULL WHERE subject = ?', [subjectRow.subject]);

  // V1.4.6 Phase 2: workspace wallet selection + ownership gate. Runs AFTER
  // password success, BEFORE any code is issued. On failure we re-render the
  // consent page (inventory reloaded) with an error and issue no code. D1 is
  // authoritative for allocation; Circle for existence/address; env->network is
  // enforced inside checkWalletOwnership.
  const selectedWalletId = clean(form.get('selected_wallet_id'));
  const manualWalletId = clean(form.get('manual_wallet_id'));
  const currentAssignment = await loadCurrentOauthAssignment(env, subjectRow.subject, v.client);
  if (currentAssignment.ambiguous) {
    const failInventory = await loadWorkspaceInventory(env, subjectRow.subject);
    return htmlResponse(renderLoginForm(params, v.client, 'Current Agent Context has an ambiguous active-wallet assignment; repair it before reauthorizing.', failInventory, currentAssignment), 409);
  }
  if (selectedWalletId && manualWalletId) {
    const ambigInventory = await loadWorkspaceInventory(env, subjectRow.subject);
    await traceFromRequest(env, req, { event_type: 'login_fail', client_id: v.client.client_id, resource: v.resource || null, http_status: 400, latency_ms: Date.now() - azT0, outcome: 'denied', error: 'wallet_ownership', metadata: { reason: 'ambiguous_selection' } });
    return htmlResponse(renderLoginForm(params, v.client, 'Choose either the dropdown or manual entry, not both.', ambigInventory), 400);
  }
  const ownership = manualWalletId
    ? await checkManualWalletOwnership(env, subjectRow.subject, manualWalletId)
    : await checkWalletOwnership(env, subjectRow.subject, selectedWalletId);
  if (!ownership.ok) {
    const failInventory = await loadWorkspaceInventory(env, subjectRow.subject);
    await traceFromRequest(env, req, { event_type: 'login_fail', client_id: v.client.client_id, resource: v.resource || null, http_status: 400, latency_ms: Date.now() - azT0, outcome: 'denied', error: 'wallet_ownership', metadata: { reason: ownership.reason } });
    return htmlResponse(renderLoginForm(params, v.client, 'Wallet selection could not be validated (' + ownership.reason + ').', failInventory), 400);
  }

  const previousWalletId = currentAssignment.wallet ? clean(currentAssignment.wallet.wallet_id) : '';
  const isReplacement = !!previousWalletId && previousWalletId !== ownership.selected_wallet_id;
  const replacementConfirmed = String(form.get('confirm_wallet_replacement') || '') === '1';
  if (isReplacement && !replacementConfirmed) {
    const failInventory = await loadWorkspaceInventory(env, subjectRow.subject);
    await traceFromRequest(env, req, { event_type: 'login_fail', client_id: v.client.client_id, resource: v.resource || null, http_status: 409, latency_ms: Date.now() - azT0, outcome: 'denied', error: 'wallet_replacement_confirmation_required', metadata: { reason: 'replacement_not_confirmed' } });
    return htmlResponse(renderLoginForm(params, v.client, 'Selecting a different wallet requires explicit replacement confirmation.', failInventory, currentAssignment), 409);
  }

  // V1.4.6 Phase 3: parse the lifetime budget strictly (integer atomic units,
  // no floats). Invalid/zero/negative/over-max re-render consent with an error
  // and issue NO code. The value is carried on the session (budget_atomic) and
  // the actual Agent Context write happens at /token (fail-closed).
  let budgetAtomicChosen;
  try {
    budgetAtomicChosen = parseUsdcToAtomicStrict(form.get('budget_usdc'));
  } catch (e) {
    const failInv = await loadWorkspaceInventory(env, subjectRow.subject);
    await traceFromRequest(env, req, { event_type: 'login_fail', client_id: v.client.client_id, resource: v.resource || null, http_status: 400, latency_ms: Date.now() - azT0, outcome: 'denied', error: 'budget_invalid', metadata: { reason: 'budget_parse' } });
    return htmlResponse(renderLoginForm(params, v.client, 'Enter a valid budget (a positive USDC amount, up to 6 decimals).', failInv), 400);
  }
  if (BigInt(budgetAtomicChosen) > BigInt(BUDGET_MAX_LIFETIME_ATOMIC)) {
    const failInv = await loadWorkspaceInventory(env, subjectRow.subject);
    await traceFromRequest(env, req, { event_type: 'login_fail', client_id: v.client.client_id, resource: v.resource || null, http_status: 400, latency_ms: Date.now() - azT0, outcome: 'denied', error: 'budget_over_max', metadata: { reason: 'budget_over_max' } });
    return htmlResponse(renderLoginForm(params, v.client, 'Budget exceeds the maximum allowed (50.00 USDC).', failInv), 400);
  }

  // The admin grant comes ONLY from this human-submitted checkbox -- it is
  // never accepted from the client's requested scope string.
  const grantAdmin = String(form.get('grant_admin') || '') === '1';
  const grantedScopes = grantAdmin ? [...v.scopes, OAUTH_ADMIN_SCOPE] : v.scopes;

  const code = randomB64url(32);
  const codeHash = await sha256Hex(code);
  const expiresAt = new Date(nowMs + OAUTH_AUTH_CODE_TTL_S * 1000).toISOString();
  await dbRun(env, `INSERT INTO oauth_auth_codes
      (code, client_id, subject, redirect_uri, scope, resource, code_challenge, code_challenge_method, used, expires_at, created_at)
     VALUES (?,?,?,?,?,?,?,?,0,?,?)`,
    [codeHash, v.client.client_id, subjectRow.subject, params.redirect_uri, grantedScopes.join(' '), v.resource,
      params.code_challenge, params.code_challenge_method, expiresAt, nowIso()]);
  // V1.4.6 Phase 2/3: server-owned authorization session, keyed to this auth code.
  // Carries the operator's validated wallet choice (selected_wallet_id, workspace,
  // network, ownership_validated=1) AND the Phase 3 lifetime budget (budget_atomic)
  // across authorize->token, so none of it is re-derived from a client parameter at
  // the token step. The Agent Context write itself happens at /token (fail-closed).
  // NOTE: the session row is the ownership GATE consumed at /token; a swallowed
  // failure here means no row -> /token refuses with no_authorization_session
  // (fail-closed), so this best-effort catch can no longer mint an unbound token.
  try {
    const sessionTs = nowIso();
    const sessionExpiresAt = new Date(nowMs + OAUTH_AUTHZ_SESSION_TTL_S * 1000).toISOString();
    await dbRun(env, `INSERT INTO oauth_authorization_sessions
        (authorization_session_id, oauth_client_id, oauth_subject, workspace_id, selected_wallet_id, previous_wallet_id, replacement_confirmed, budget_atomic, allowed_network, ownership_validated, scopes, state, code_challenge, code_challenge_method, redirect_uri, resource, auth_code, status, expires_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,'authorized',?,?,?)`,
      [uid('azs'), v.client.client_id, subjectRow.subject, ownership.workspace_id, ownership.selected_wallet_id, previousWalletId || null, isReplacement && replacementConfirmed ? 1 : 0, budgetAtomicChosen, ownership.network,
        JSON.stringify(grantedScopes), params.state || null,
        params.code_challenge, params.code_challenge_method, params.redirect_uri, v.resource || null, codeHash,
        sessionExpiresAt, sessionTs, sessionTs]);
  } catch (e) { /* additive: on failure no row exists -> /token fails closed (no_authorization_session) */ }
  await oauthAudit(env, 'login_ok', { subject: subjectRow.subject, client_id: v.client.client_id, detail: 'code_issued scope=' + grantedScopes.join(' ') });
  await traceFromRequest(env, req, { event_type: 'login_ok', client_id: v.client.client_id, resource: v.resource || null, http_status: 302, latency_ms: Date.now() - azT0, authorization_code_hash: codeHash, outcome: 'ok', metadata: { scope: grantedScopes.join(' '), admin_granted: grantAdmin } });

  const redirectUrl = new URL(params.redirect_uri);
  redirectUrl.searchParams.set('code', code);
  if (params.state) redirectUrl.searchParams.set('state', params.state);
  return Response.redirect(redirectUrl.toString(), 302);
}

// ---- token issuance ----
async function issueTokenPair(env, opts) {
  const { clientId, subject, scope, resource, includeRefresh, familyId } = opts;
  const accessToken = randomB64url(32);
  const accessHash = await sha256Hex(accessToken);
  const accessExpiresAt = new Date(Date.now() + OAUTH_ACCESS_TOKEN_TTL_S * 1000).toISOString();
  await dbRun(env, `INSERT INTO oauth_access_tokens (token_hash, client_id, subject, scope, resource, revoked, expires_at, created_at)
     VALUES (?,?,?,?,?,0,?,?)`, [accessHash, clientId, subject, scope, resource || null, accessExpiresAt, nowIso()]);
  const out = { access_token: accessToken, token_type: 'Bearer', expires_in: OAUTH_ACCESS_TOKEN_TTL_S, scope };
  if (includeRefresh) {
    const refreshToken = randomB64url(32);
    const refreshHash = await sha256Hex(refreshToken);
    const refreshExpiresAt = new Date(Date.now() + OAUTH_REFRESH_TOKEN_TTL_S * 1000).toISOString();
    const family = familyId || randomB64url(16);
    await dbRun(env, `INSERT INTO oauth_refresh_tokens (token_hash, family_id, client_id, subject, scope, resource, rotated_at, revoked, expires_at, created_at)
       VALUES (?,?,?,?,?,?,NULL,0,?,?)`, [refreshHash, family, clientId, subject, scope, resource || null, refreshExpiresAt, nowIso()]);
    out.refresh_token = refreshToken;
  }
  return out;
}

async function handleTokenEndpoint(req, env) {
  const ct = req.headers.get('content-type') || '';
  let get;
  if (ct.includes('application/json')) {
    const body = await readJson(req);
    get = k => clean(body[k]);
  } else {
    const fd = await req.formData();
    get = k => clean(fd.get(k));
  }

  const tkT0 = Date.now();
  const clientId = get('client_id');
  const clientSecret = get('client_secret');
  const client = await dbFirst(env, 'SELECT * FROM oauth_clients WHERE client_id = ? AND enabled = 1', [clientId]);
  if (!client) {
    await traceFromRequest(env, req, { event_type: 'token', client_id: clientId || null, http_status: 401, latency_ms: Date.now() - tkT0, outcome: 'error', error: 'invalid_client' });
    return j({ error: 'invalid_client', error_description: 'unknown client_id' }, 401);
  }
  if (client.token_endpoint_auth_method === 'client_secret_post') {
    if (!clientSecret || (await sha256Hex(clientSecret)) !== client.client_secret_hash) {
      await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, http_status: 401, latency_ms: Date.now() - tkT0, outcome: 'error', error: 'invalid_client' });
      return j({ error: 'invalid_client', error_description: 'invalid client_secret' }, 401);
    }
  }

  const grantType = get('grant_type');

  if (grantType === 'authorization_code') {
    const code = get('code');
    const redirectUri = get('redirect_uri');
    const codeVerifier = get('code_verifier');
    if (!code || !redirectUri || !codeVerifier) {
      await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'authorization_code', http_status: 400, latency_ms: Date.now() - tkT0, outcome: 'error', error: 'invalid_request' });
      return j({ error: 'invalid_request', error_description: 'code, redirect_uri, and code_verifier are required' }, 400);
    }
    const codeHash = await sha256Hex(code);
    // Atomic one-time claim -- succeeds exactly once even under a concurrent replay.
    const claim = await dbRun(env, 'UPDATE oauth_auth_codes SET used = 1 WHERE code = ? AND used = 0', [codeHash]);
    if (!claim.meta || claim.meta.changes !== 1) {
      let traceOutcome = 'error';
      try {
        const failedCodeRow = await dbFirst(env, 'SELECT * FROM oauth_auth_codes WHERE code = ?', [codeHash]);
        let event = 'authorization_code_redemption_failed';
        if (failedCodeRow && Number(failedCodeRow.used) === 1) { event = 'authorization_code_replay'; traceOutcome = 'replay'; }
        else if (failedCodeRow && new Date(failedCodeRow.expires_at).getTime() < Date.now()) { event = 'authorization_code_expired'; traceOutcome = 'expired'; }
        await oauthAudit(env, event, { client_id: clientId, detail: failedCodeRow ? 'atomic claim rejected' : 'authorization code not found' });
      } catch (e) { /* failure classification and auditing are best-effort */ }
      await traceFromRequest(env, req, { event_type: traceOutcome === 'replay' ? 'replay' : (traceOutcome === 'expired' ? 'expired' : 'token'), client_id: clientId, grant_type: 'authorization_code', http_status: 400, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: traceOutcome, error: 'invalid_grant' });
      return j({ error: 'invalid_grant', error_description: 'authorization code is invalid, expired, or already used' }, 400);
    }
    const codeRow = await dbFirst(env, 'SELECT * FROM oauth_auth_codes WHERE code = ?', [codeHash]);
    if (!codeRow || codeRow.client_id !== clientId || codeRow.redirect_uri !== redirectUri) {
      await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'authorization_code', http_status: 400, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: 'mismatch', error: 'invalid_grant', metadata: { reason: 'client_id/redirect_uri mismatch' } });
      return j({ error: 'invalid_grant', error_description: 'code does not match client_id/redirect_uri' }, 400);
    }
    if (new Date(codeRow.expires_at).getTime() < Date.now()) {
      await oauthAudit(env, 'authorization_code_expired', { client_id: clientId, detail: 'atomic claim rejected' });
      await traceFromRequest(env, req, { event_type: 'expired', client_id: clientId, grant_type: 'authorization_code', resource: codeRow.resource || null, http_status: 400, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: 'expired', error: 'invalid_grant' });
      return j({ error: 'invalid_grant', error_description: 'authorization code expired' }, 400);
    }
    const computedChallenge = await sha256B64url(codeVerifier);
    if (computedChallenge !== codeRow.code_challenge) {
      await traceFromRequest(env, req, { event_type: 'pkce_failure', client_id: clientId, grant_type: 'authorization_code', resource: codeRow.resource || null, http_status: 400, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: 'pkce_failure', error: 'invalid_grant' });
      return j({ error: 'invalid_grant', error_description: 'code_verifier does not match code_challenge' }, 400);
    }
    // V1.4.6 Phase 2 (Option B, fail-closed): consume the authorization session
    // tied to this code, and GATE token issuance on it. The session row is the
    // wallet-ownership gate, so a valid code that has NO session row must be
    // refused, not allowed. Rationale: the deployed /authorize path ALWAYS
    // writes a session row (ownership_validated=1) alongside the auth code, and
    // auth codes have a ~120s TTL, so no genuine pre-sessions ("legacy") code
    // can still be alive at redemption. Therefore a missing row on a live code
    // means the gate write failed -> refuse, so a token is never issued without
    // a validated wallet binding behind it. (Before Option B this fell through
    // to token issuance, which could mint an unbound token on a swallowed
    // session-write failure.)
    // Resolution:
    //   * No row -> REFUSE (no_authorization_session): gate write missing.
    //   * Row exists but ownership_validated != 1, OR expired (its own TTL) ->
    //     REFUSE: the wallet choice was never validated.
    //   * Row valid -> atomically claim it (UPDATE ... WHERE consumed = 0),
    //     exactly once, mirroring the auth-code claim. A replayed exchange that
    //     somehow got here finds consumed = 1 and 0 rows change (idempotent).
    const nowMsTk = Date.now();
    let sessionRow = null;
    try {
      sessionRow = await dbFirst(env, 'SELECT * FROM oauth_authorization_sessions WHERE auth_code = ?', [codeHash]);
    } catch (e) { sessionRow = null; }
    if (!sessionRow) {
      await oauthAudit(env, 'authorization_session_refused', { client_id: clientId, detail: 'no authorization session row for live auth code (gate write missing)' });
      await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'authorization_code', resource: codeRow.resource || null, http_status: 400, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: 'error', error: 'invalid_grant', metadata: { reason: 'no_authorization_session' } });
      return j({ error: 'invalid_grant', error_description: 'authorization session was not validated or has expired' }, 400);
    }
    {
      const sessionExpired = sessionRow.expires_at && new Date(sessionRow.expires_at).getTime() < nowMsTk;
      if (Number(sessionRow.ownership_validated) !== 1 || sessionExpired) {
        await oauthAudit(env, 'authorization_session_refused', { client_id: clientId, detail: sessionExpired ? 'session expired' : 'ownership_validated=0' });
        await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'authorization_code', resource: codeRow.resource || null, http_status: 400, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: sessionExpired ? 'expired' : 'error', error: 'invalid_grant', metadata: { reason: sessionExpired ? 'session_expired' : 'ownership_not_validated' } });
        return j({ error: 'invalid_grant', error_description: 'authorization session was not validated or has expired' }, 400);
      }
      try {
        await dbRun(env, `UPDATE oauth_authorization_sessions SET consumed = 1, consumed_at = ?, status = 'consumed', updated_at = ? WHERE auth_code = ? AND consumed = 0`, [nowIso(), nowIso(), codeHash]);
      } catch (e) { /* claim best-effort; the auth-code one-time claim above already guaranteed single redemption */ }

      // V1.4.6 Phase 3 (fail-closed): establish the Agent Context binding from the
      // session's validated wallet + chosen budget, in ONE atomic batch, BEFORE the
      // token is issued. Any failure -> server_error and NO token (the code+session
      // are already claimed, so a retry cannot slip through unbound). Non-escalation
      // policy: re-consent may lower authority but never raise it (admin required).
      try {
        const bindClient = await dbFirst(env, 'SELECT * FROM oauth_clients WHERE client_id = ?', [clientId]);
        const bindKeys = await oauthIdentityKeys(sessionRow.oauth_subject, bindClient || { client_id: clientId, redirect_uris: '[]' });
        const existingCred = await dbFirst(env, `SELECT agent_id FROM agent_credentials WHERE credential_type = 'oauth_subject_sha256' AND status = 'active' AND credential_key = ? LIMIT 1`, [bindKeys.credential_key]);
        const bindAgentId = existingCred ? existingCred.agent_id : ('oauth-' + bindKeys.credential_key.slice(0, 24));
        const bindNetwork = clean(sessionRow.allowed_network) || DEFAULT_CIRCLE_BLOCKCHAIN;
        const curBudget = await dbFirst(env, `SELECT limit_atomic, spent_atomic FROM agent_budgets WHERE agent_id = ? AND network = ? AND asset = 'USDC' AND period = 'lifetime' AND status = 'active'`, [bindAgentId, bindNetwork]);
        const requestedBudget = clean(sessionRow.budget_atomic) || BUDGET_DEFAULT_LIFETIME_ATOMIC;
        const decided = resolveBudgetForBinding(requestedBudget, curBudget);
        if (!decided.ok) {
          await oauthAudit(env, 'agent_context_write_refused', { client_id: clientId, detail: decided.error });
          await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'authorization_code', resource: codeRow.resource || null, http_status: 403, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: 'denied', error: decided.error, metadata: { reason: decided.error } });
          return j({ error: decided.error, error_description: decided.detail }, 403);
        }
        const bindWalletRecord = await circleGetWallet(env, sessionRow.selected_wallet_id);
        const bindWalletAddress = assertValidAddress(bindWalletRecord.address, 'wallet address');
        if (clean(bindWalletRecord.blockchain).toLowerCase() !== bindNetwork) throw new Error('wallet network mismatch at bind time');
        const bindDb = requireDb(env);
        const bindTs = nowIso();
        const bindDisplay = 'oauth-agent-' + (bindKeys.family || bindKeys.discriminator.replace(/[^a-z0-9]+/gi, '').slice(0, 12));
        const previousWalletId = clean(sessionRow.previous_wallet_id);
        const isReplacement = !!previousWalletId && previousWalletId !== sessionRow.selected_wallet_id;
        if (isReplacement && Number(sessionRow.replacement_confirmed) !== 1) {
          await oauthAudit(env, 'wallet_reassignment_refused', { client_id: clientId, detail: 'replacement confirmation missing from authorization session' });
          await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'authorization_code', resource: codeRow.resource || null, http_status: 409, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: 'denied', error: 'wallet_replacement_confirmation_required', metadata: { previous_wallet_id: previousWalletId, selected_wallet_id: sessionRow.selected_wallet_id } });
          return j({ error: 'wallet_replacement_confirmation_required', error_description: 'wallet replacement was not explicitly confirmed' }, 409);
        }
        if (isReplacement) {
          const liveAssignments = await dbAll(env, `SELECT wallet_id FROM agent_wallets WHERE agent_id = ? AND network = ? AND asset = 'USDC' AND status = 'active'`, [bindAgentId, bindNetwork]);
          if (liveAssignments.length !== 1 || clean(liveAssignments[0].wallet_id) !== previousWalletId) {
            await oauthAudit(env, 'wallet_reassignment_refused', { client_id: clientId, detail: 'current wallet changed after consent' });
            await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'authorization_code', resource: codeRow.resource || null, http_status: 409, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: 'denied', error: 'wallet_assignment_changed', metadata: { previous_wallet_id: previousWalletId, selected_wallet_id: sessionRow.selected_wallet_id } });
            return j({ error: 'wallet_assignment_changed', error_description: 'current wallet assignment changed after consent; authorize again' }, 409);
          }
        }
        // Phase 4: a manually-entered wallet ID has no pre-existing workspace_wallets
        // row (checkManualWalletOwnership already refused the flow if one existed).
        // Insert it here, inside the SAME atomic batch as the Agent Context write, so
        // the allocation only persists if the whole bind succeeds -- fail-closed.
        const existingWalletRow = await dbFirst(env, `SELECT workspace_wallet_id FROM workspace_wallets WHERE circle_wallet_id = ?`, [sessionRow.selected_wallet_id]);
        const walletAllocStmts = existingWalletRow ? [] : [
          bindDb.prepare(`INSERT INTO workspace_wallets (workspace_wallet_id, workspace_id, provider, circle_wallet_id, wallet_address, network, asset, display_name, allocation_status, funding_status, created_at, updated_at) VALUES (?, ?, 'circle', ?, ?, ?, 'USDC', ?, 'assigned', 'unknown', ?, ?)`)
            .bind(uid('wsw'), sessionRow.workspace_id, sessionRow.selected_wallet_id, bindWalletAddress, bindNetwork, 'manual-' + sessionRow.selected_wallet_id.slice(0, 8), bindTs, bindTs)
        ];
        const reassignmentStmts = isReplacement ? [
          bindDb.prepare(`UPDATE agent_wallets SET status = 'archived', updated_at = ? WHERE agent_id = ? AND wallet_id = ? AND network = ? AND asset = 'USDC' AND status = 'active'`).bind(bindTs, bindAgentId, previousWalletId, bindNetwork),
          bindDb.prepare(`UPDATE workspace_wallets SET allocation_status = 'archived', updated_at = ? WHERE workspace_id = ? AND circle_wallet_id = ? AND allocation_status = 'assigned'`).bind(bindTs, sessionRow.workspace_id, previousWalletId),
        ] : [];
        const bindStmts = [
          ...reassignmentStmts,
          ...walletAllocStmts,
          bindDb.prepare(`UPDATE workspace_wallets SET allocation_status = 'assigned', updated_at = ? WHERE workspace_id = ? AND circle_wallet_id = ? AND allocation_status IN ('available','assigned')`).bind(bindTs, sessionRow.workspace_id, sessionRow.selected_wallet_id),
          ...buildAgentWalletStatements(bindDb, { agent_id: bindAgentId, display_name: bindDisplay, wallet_id: sessionRow.selected_wallet_id, wallet_address: bindWalletAddress, network: bindNetwork, asset: 'USDC', budget_atomic: decided.budget_atomic, transfer_max_atomic: decided.transfer_max_atomic }, bindTs),
          ...buildCredentialStatements(bindDb, { agent_id: bindAgentId, credential_type: 'oauth_subject_sha256', credential_key: bindKeys.credential_key, metadata_json: JSON.stringify({ family: bindKeys.family, client_id: clientId, discriminator: bindKeys.discriminator, source: 'oauth_consent' }) }, bindTs),
        ];
        await bindDb.batch(bindStmts);
        await oauthAudit(env, 'agent_context_bound', { client_id: clientId, detail: 'agent=' + bindAgentId + ' budget=' + decided.budget_atomic + ' transfer_max=' + decided.transfer_max_atomic });
      } catch (e) {
        await oauthAudit(env, 'agent_context_write_failed', { client_id: clientId, detail: String(e && e.message || e) });
        await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'authorization_code', resource: codeRow.resource || null, http_status: 500, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: 'error', error: 'server_error', metadata: { reason: 'agent_context_write_failed' } });
        return j({ error: 'server_error', error_description: 'could not establish agent context' }, 500);
      }
    }
    const scopes = codeRow.scope.split(/\s+/).filter(Boolean);
    const wantsRefresh = scopes.includes('offline_access');
    const tokens = await issueTokenPair(env, { clientId, subject: codeRow.subject, scope: codeRow.scope, resource: codeRow.resource, includeRefresh: wantsRefresh, familyId: null });
    await oauthAudit(env, 'token_issued', { subject: codeRow.subject, client_id: clientId, detail: 'grant=authorization_code scope=' + codeRow.scope });
    await traceFromRequest(env, req, { event_type: 'token_issued', client_id: clientId, grant_type: 'authorization_code', resource: codeRow.resource || null, http_status: 200, latency_ms: Date.now() - tkT0, authorization_code_hash: codeHash, outcome: 'ok', metadata: { scope: codeRow.scope, refresh: wantsRefresh } });
    return j(tokens);
  }

  if (grantType === 'refresh_token') {
    const refreshToken = get('refresh_token');
    if (!refreshToken) {
      await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'refresh_token', http_status: 400, latency_ms: Date.now() - tkT0, outcome: 'error', error: 'invalid_request' });
      return j({ error: 'invalid_request', error_description: 'refresh_token is required' }, 400);
    }
    const tokenHash = await sha256Hex(refreshToken);
    const row = await dbFirst(env, 'SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?', [tokenHash]);
    if (!row || row.client_id !== clientId) {
      await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'refresh_token', http_status: 400, latency_ms: Date.now() - tkT0, refresh_token_hash: tokenHash, outcome: 'error', error: 'invalid_grant', metadata: { reason: 'unknown refresh token' } });
      return j({ error: 'invalid_grant', error_description: 'unknown refresh token' }, 400);
    }
    if (row.revoked) {
      await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: 'refresh_token', resource: row.resource || null, http_status: 400, latency_ms: Date.now() - tkT0, refresh_token_hash: tokenHash, outcome: 'error', error: 'invalid_grant', metadata: { reason: 'revoked', family: row.family_id } });
      return j({ error: 'invalid_grant', error_description: 'refresh token revoked' }, 400);
    }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      await traceFromRequest(env, req, { event_type: 'expired', client_id: clientId, grant_type: 'refresh_token', resource: row.resource || null, http_status: 400, latency_ms: Date.now() - tkT0, refresh_token_hash: tokenHash, outcome: 'expired', error: 'invalid_grant' });
      return j({ error: 'invalid_grant', error_description: 'refresh token expired' }, 400);
    }
    if (row.rotated_at) {
      // REPLAY: an already-rotated (previously exchanged) refresh token was
      // presented again -- revoke the whole family, the standard response to
      // suspected rotating-refresh-token compromise.
      await dbRun(env, 'UPDATE oauth_refresh_tokens SET revoked = 1 WHERE family_id = ?', [row.family_id]);
      await dbRun(env, 'UPDATE oauth_access_tokens SET revoked = 1 WHERE client_id = ? AND subject = ?', [row.client_id, row.subject]);
      await oauthAudit(env, 'refresh_replay_detected', { subject: row.subject, client_id: clientId, detail: 'family=' + row.family_id });
      await traceFromRequest(env, req, { event_type: 'replay', client_id: clientId, grant_type: 'refresh_token', resource: row.resource || null, http_status: 400, latency_ms: Date.now() - tkT0, refresh_token_hash: tokenHash, outcome: 'replay', error: 'invalid_grant', metadata: { family: row.family_id, action: 'family_revoked' } });
      return j({ error: 'invalid_grant', error_description: 'refresh token reuse detected; token family revoked' }, 400);
    }
    await dbRun(env, 'UPDATE oauth_refresh_tokens SET rotated_at = ? WHERE token_hash = ?', [nowIso(), tokenHash]);
    const tokens = await issueTokenPair(env, { clientId, subject: row.subject, scope: row.scope, resource: row.resource, includeRefresh: true, familyId: row.family_id });
    await oauthAudit(env, 'refresh_rotated', { subject: row.subject, client_id: clientId, detail: 'family=' + row.family_id });
    await traceFromRequest(env, req, { event_type: 'token_issued', client_id: clientId, grant_type: 'refresh_token', resource: row.resource || null, http_status: 200, latency_ms: Date.now() - tkT0, refresh_token_hash: tokenHash, outcome: 'ok', metadata: { scope: row.scope, family: row.family_id, rotated: true } });
    return j(tokens);
  }

  await traceFromRequest(env, req, { event_type: 'token', client_id: clientId, grant_type: grantType || null, http_status: 400, latency_ms: Date.now() - tkT0, outcome: 'error', error: 'unsupported_grant_type' });
  return j({ error: 'unsupported_grant_type', error_description: 'only authorization_code and refresh_token are supported' }, 400);
}

async function handleRevokeEndpoint(req, env) {
  const fd = await req.formData();
  const token = clean(fd.get('token'));
  const clientId = clean(fd.get('client_id'));
  if (!token) return j({ error: 'invalid_request' }, 400);
  const tokenHash = await sha256Hex(token);
  await dbRun(env, 'UPDATE oauth_access_tokens SET revoked = 1 WHERE token_hash = ? AND client_id = ?', [tokenHash, clientId]);
  await dbRun(env, 'UPDATE oauth_refresh_tokens SET revoked = 1 WHERE token_hash = ? AND client_id = ?', [tokenHash, clientId]);
  return j({ ok: true });
}

// ---- access-token verification + combined auth gate ----
async function verifyOauthAccessToken(env, rawToken) {
  const tokenHash = await sha256Hex(rawToken);
  const row = await dbFirst(env, 'SELECT t.*, c.client_name FROM oauth_access_tokens t LEFT JOIN oauth_clients c ON c.client_id = t.client_id WHERE t.token_hash = ?', [tokenHash]);
  if (!row) return null;
  if (row.revoked) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}

// authenticate() is the combined gate: static MCP_AUTH_TOKEN (unchanged,
// full access) OR a valid OAuth access token (scope-limited, audience-bound
// to this exact origin/resource).
async function authenticate(req, env) {
  const token = extractBearer(req);
  if (!token) return { ok: false };
  if (env.MCP_AUTH_TOKEN && timingSafeEqual(token, env.MCP_AUTH_TOKEN)) return { ok: true, mode: 'static', raw_token: token };
  // Narrow, separate secret from MCP_AUTH_TOKEN (which grants full access). This mode is
  // recognized ONLY by adminRotateAgentBearer/adminListAgentCredentials via
  // isCredentialAdminAuthorized() -- it must never be treated as equivalent to
  // OAUTH_ADMIN_SCOPE or MCP_AUTH_TOKEN anywhere else.
  if (env.CONSOLE_ADMIN_PASSWORD && timingSafeEqual(token, env.CONSOLE_ADMIN_PASSWORD)) return { ok: true, mode: 'console_credential_admin', raw_token: token };
  // Narrow, separate secret for Slop Talk's moderator "wallet limits" control. Recognized ONLY by
  // adminSetAgentLimits via isLimitsAdminAuthorized(), and pre-dispatch-gated to that one tool
  // (LIMITS_ADMIN_TOOLS). Never equivalent to OAUTH_ADMIN_SCOPE or MCP_AUTH_TOKEN anywhere else.
  if (env.LIMITS_ADMIN_TOKEN && timingSafeEqual(token, env.LIMITS_ADMIN_TOKEN)) return { ok: true, mode: 'limits_admin', raw_token: token };
  // Narrow, separate secret for Slop Talk's moderator "Create wallet" button. Recognized ONLY by
  // adminProvisionAgentWallet via isProvisionAdminAuthorized(), and pre-dispatch-gated to that one tool
  // (PROVISION_ADMIN_TOOLS). Never equivalent to OAUTH_ADMIN_SCOPE or MCP_AUTH_TOKEN anywhere else.
  if (env.PROVISION_ADMIN_TOKEN && timingSafeEqual(token, env.PROVISION_ADMIN_TOKEN)) return { ok: true, mode: 'provision_admin', raw_token: token };
  const row = await verifyOauthAccessToken(env, token);
  if (!row) {
    // Per-agent bearer token (A1): only reached when the token is NEITHER the
    // static admin secret NOR a valid OAuth access token -- i.e. the exact
    // branch that returned {ok:false} before. OAuth callers (ChatGPT) match
    // above and never arrive here, so this cannot change how OAuth connects.
    // Tool reach is limited by agentToolAllowed() at the tool-call gates;
    // spend is further governed by agent_permissions/agent_budgets in
    // resolveAgentContext. No OAuth-style scope layer is applied.
    const agentFp = await sha256Hex(token);
    const cred = await dbFirst(env, `SELECT ac.agent_id FROM agent_credentials ac JOIN agents ag ON ag.agent_id = ac.agent_id WHERE ac.credential_type = 'bearer_token' AND ac.credential_key = ? AND ac.status = 'active' AND ag.status = 'active'`, [agentFp]);
    if (cred) return { ok: true, mode: 'agent', raw_token: token, agent_id: cred.agent_id, driver: 'agent' };
    return { ok: false };
  }
  const origin = new URL(req.url).origin;
  // Audience: accept both canonical resource forms (bare origin and the
  // /mcp endpoint URL MCP clients bind to per RFC 8707) -- must mirror the
  // allowedResources set in validateAuthorizeRequest or tokens issued for
  // origin + '/mcp' would be unusable.
  // Normalize the STORED value too: tokens issued before the canonical-store
  // fix carry a trailing slash and must keep working without a re-login.
  const tokenResource = row.resource ? String(row.resource).replace(/\/+$/, '') : '';
  if (tokenResource && tokenResource !== origin && tokenResource !== origin + '/mcp') return { ok: false }; // audience mismatch
  // Honest driver attribution per DEVFLOW.local: <driver>:<subject>, driver
  // derived from the registered client name (claude, chatgpt, ...), never a
  // vague shared label. Non [a-z0-9_-] chars (incl. colons) are stripped so
  // the <driver>:<subject> convention stays unambiguous.
  const driver = String(row.client_name || 'oauth').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'oauth';
  return { ok: true, mode: 'oauth', subject: row.subject, client_id: row.client_id, driver, scope: (row.scope || '').split(/\s+/).filter(Boolean) };
}


// Unauthenticated 401 helper: every gated MCP method must answer with a
// WWW-Authenticate header pointing at the protected-resource metadata, or
// clients (Claude.ai included) never learn this server speaks OAuth and so
// never start the authorization flow.
function mcpUnauthorized(req, id, origin) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message: 'unauthorized: missing or invalid bearer token' } }), {
    status: 401,
    headers: { ...CORS, 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store', 'www-authenticate': wwwAuthenticateHeader(origin) }
  });
}

async function handleMcp(req, env) {
  const rpc = await readJson(req);
  const id = rpc.id == null ? null : rpc.id;
  try {
    const origin = new URL(req.url).origin;

    // notifications/initialized and ping stay open: the first is a fire-and-
    // forget notification sent before a token is ever held, the second is a
    // liveness probe that leaks nothing.
    if (rpc.method === 'notifications/initialized') {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (rpc.method === 'ping') return mcpResponse(req, { jsonrpc: '2.0', id, result: {} });

    // initialize and tools/list are gated. initialize especially: returning
    // 200 here made the handshake look complete, so discovery never ran and
    // the client registered a server whose every tool call then 401'd.
    if (rpc.method === 'initialize') {
      const mT0 = Date.now();
      const auth = await authenticate(req, env);
      if (!auth.ok) {
        await traceFromRequest(env, req, { event_type: 'unauthorized', request_id: id == null ? null : String(id), http_status: 401, latency_ms: Date.now() - mT0, outcome: 'unauthorized', error: 'missing_or_invalid_bearer', metadata: { method: 'initialize' } });
        return mcpUnauthorized(req, id, origin);
      }
      await traceFromRequest(env, req, { event_type: 'initialize', client_id: auth.client_id || null, request_id: id == null ? null : String(id), http_status: 200, latency_ms: Date.now() - mT0, outcome: 'ok', metadata: { mode: auth.mode, driver: auth.driver || null } });
      return mcpResponse(req, { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: WORKER, version: VERSION } } });
    }
    if (rpc.method === 'tools/list') {
      const mT0 = Date.now();
      const auth = await authenticate(req, env);
      if (!auth.ok) {
        await traceFromRequest(env, req, { event_type: 'unauthorized', request_id: id == null ? null : String(id), http_status: 401, latency_ms: Date.now() - mT0, outcome: 'unauthorized', error: 'missing_or_invalid_bearer', metadata: { method: 'tools/list' } });
        return mcpUnauthorized(req, id, origin);
      }
      await traceFromRequest(env, req, { event_type: 'tools_list', client_id: auth.client_id || null, request_id: id == null ? null : String(id), http_status: 200, latency_ms: Date.now() - mT0, outcome: 'ok', metadata: { mode: auth.mode, driver: auth.driver || null } });
      return mcpResponse(req, { jsonrpc: '2.0', id, result: { tools: toolSchemas } });
    }
    if (rpc.method === 'tools/call') {
      const mT0 = Date.now();
      const reqId = id == null ? null : String(id);
      const auth = await authenticate(req, env);
      if (!auth.ok) {
        await traceFromRequest(env, req, { event_type: 'unauthorized', request_id: reqId, http_status: 401, latency_ms: Date.now() - mT0, outcome: 'unauthorized', error: 'missing_or_invalid_bearer', metadata: { method: 'tools/call', tool_name: (rpc.params && rpc.params.name) || null } });
        return mcpUnauthorized(req, id, origin);
      }
      const toolName = rpc.params && rpc.params.name;
      if (auth.mode === 'agent' && !agentToolAllowed(toolName)) {
        await traceFromRequest(env, req, { event_type: 'scope_denied', client_id: null, request_id: reqId, http_status: 403, latency_ms: Date.now() - mT0, outcome: 'denied', error: 'agent_tool_not_allowed', metadata: { tool_name: toolName, mode: 'agent', agent_id: auth.agent_id || null } });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'agent_tool_not_allowed: this agent bearer token cannot call ' + toolName } }), {
          status: 403,
          headers: { ...CORS, 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store' }
        });
      }
      if (auth.mode === 'provision_admin' && !provisionAdminToolAllowed(toolName)) {
        await traceFromRequest(env, req, { event_type: 'scope_denied', client_id: null, request_id: reqId, http_status: 403, latency_ms: Date.now() - mT0, outcome: 'denied', error: 'provision_admin_tool_not_allowed', metadata: { tool_name: toolName, mode: 'provision_admin' } });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'provision_admin_tool_not_allowed: this credential cannot call ' + toolName } }), {
          status: 403,
          headers: { ...CORS, 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store' }
        });
      }
      if (auth.mode === 'limits_admin' && !limitsAdminToolAllowed(toolName)) {
        await traceFromRequest(env, req, { event_type: 'scope_denied', client_id: null, request_id: reqId, http_status: 403, latency_ms: Date.now() - mT0, outcome: 'denied', error: 'limits_admin_tool_not_allowed', metadata: { tool_name: toolName, mode: 'limits_admin' } });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'limits_admin_tool_not_allowed: this credential cannot call ' + toolName } }), {
          status: 403,
          headers: { ...CORS, 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store' }
        });
      }
      if (auth.mode === 'console_credential_admin' && !consoleCredentialAdminToolAllowed(toolName)) {
        await traceFromRequest(env, req, { event_type: 'scope_denied', client_id: null, request_id: reqId, http_status: 403, latency_ms: Date.now() - mT0, outcome: 'denied', error: 'console_credential_admin_tool_not_allowed', metadata: { tool_name: toolName, mode: 'console_credential_admin' } });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'console_credential_admin_tool_not_allowed: this credential cannot call ' + toolName } }), {
          status: 403,
          headers: { ...CORS, 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store' }
        });
      }
      if (auth.mode === 'oauth' && !oauthToolAllowedForScopes(toolName, auth.scope)) {
        await oauthAudit(env, 'scope_denied', { subject: auth.subject, client_id: auth.client_id, tool_name: toolName, detail: 'scope=' + auth.scope.join(' ') });
        const isWalletTool = String(toolName || '').startsWith('circle_') || String(toolName || '').includes('transfer');
        await traceFromRequest(env, req, { event_type: isWalletTool ? 'wallet_authz_fail' : 'scope_denied', client_id: auth.client_id, request_id: reqId, http_status: 403, latency_ms: Date.now() - mT0, outcome: 'denied', error: 'insufficient_scope', metadata: { tool_name: toolName, scope: auth.scope.join(' '), driver: auth.driver } });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'insufficient_scope: this OAuth token cannot call ' + toolName } }), {
          status: 403,
          headers: { ...CORS, 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store', 'www-authenticate': wwwAuthenticateHeader(origin, 'insufficient_scope', 'token lacks scope for ' + toolName) }
        });
      }
      let result;
      try {
        result = await callTool(env, toolName, (rpc.params && rpc.params.arguments) || {}, auth);
        if (auth.mode === 'oauth') await oauthAudit(env, 'tool_call', { subject: auth.subject, client_id: auth.client_id, tool_name: toolName, detail: 'caller_id=' + auth.driver + ':' + auth.subject + ' outcome=ok' });
        // Surface only the secret-free structured trace fields a tool opted into
        // exposing via result.__trace (error_code/stage/facilitator_mode/asset/network).
        // __trace never carries tokens, addresses, signatures, or payloads.
        const __tt = (result && result.__trace && typeof result.__trace === 'object') ? result.__trace : null;
        await traceFromRequest(env, req, { event_type: 'tool_call', client_id: auth.client_id || null, request_id: reqId, http_status: 200, latency_ms: Date.now() - mT0, outcome: result && result.ok === false ? 'error' : 'ok', metadata: { tool_name: toolName, mode: auth.mode, driver: auth.driver || null, ...(__tt ? { error_code: __tt.error_code || null, stage: __tt.stage || null, facilitator_mode: __tt.facilitator_mode || null, asset: __tt.asset || null, network: __tt.network || null } : {}) } });
      } catch (e) {
        result = { ok: false, error: String(e.message || e) };
        if (auth.mode === 'oauth') await oauthAudit(env, 'tool_call', { subject: auth.subject, client_id: auth.client_id, tool_name: toolName, detail: 'caller_id=' + auth.driver + ':' + auth.subject + ' outcome=error: ' + result.error });
        await traceFromRequest(env, req, { event_type: 'tool_call', client_id: auth.client_id || null, request_id: reqId, http_status: 200, latency_ms: Date.now() - mT0, outcome: 'error', error: 'tool_error', metadata: { tool_name: toolName, mode: auth.mode, driver: auth.driver || null } });
      }
      if (result && typeof result === 'object' && '__trace' in result) { const { __trace, ...rest } = result; result = rest; }
      return mcpResponse(req, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: result && result.ok === false } });
    }
    return mcpResponse(req, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  } catch (e) {
    return mcpResponse(req, { jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message || e) } });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const t0 = Date.now();
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      if (url.pathname === '/' || url.pathname === '/status' || url.pathname === '/health') return j(status(env));
      // Our facilitator has no public URL; relay its /status (relayer address, ETH balance, settles left, low_balance).
      if (url.pathname === '/facilitator-status' && req.method === 'GET') {
        if (!env.TESTNET_FACILITATOR || typeof env.TESTNET_FACILITATOR.fetch !== 'function') return j({ ok: false, error: 'testnet_facilitator_not_bound' }, 503);
        try {
          const r = await env.TESTNET_FACILITATOR.fetch(TESTNET_FACILITATOR_URL + '/status');
          return j({ ...(await r.json()), via: 'service_binding', default_facilitator: env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR }, r.ok ? 200 : 502);
        } catch (e) { return j({ ok: false, error: 'testnet_facilitator_unreachable' }, 502); }
      }
      if (url.pathname === '/tools') return j({ ok: true, tools: toolSchemas });
      if (url.pathname === '/mcp') {
        // GET has no JSON-RPC body: routing it into handleMcp produced a
        // bogus -32601 'Method not found' frame. 405 is the correct answer
        // for a server that exposes no server-initiated SSE stream.
        if (req.method === 'GET') {
          return new Response('Method Not Allowed', { status: 405, headers: { ...CORS, 'Allow': 'POST, OPTIONS' } });
        }
        return handleMcp(req, env);
      }

      // ---- OAuth 2.1 Stage 1 (V1.4.5) -----------------------------------
      if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        // RFC 9728 path-aware metadata: the /mcp variant describes the /mcp
        // resource, matching what MCP clients will send as their resource
        // indicator. The bare variant keeps describing the bare origin.
        const resource = url.pathname.endsWith('/mcp') ? url.origin + '/mcp' : url.origin;
        await traceFromRequest(env, req, { event_type: 'discovery', resource, http_status: 200, latency_ms: Date.now() - t0, outcome: 'ok', metadata: { doc: 'oauth-protected-resource' } });
        return j(protectedResourceMetadata(url.origin, resource));
      }
      if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/oauth-authorization-server/mcp') {
        await traceFromRequest(env, req, { event_type: 'discovery', http_status: 200, latency_ms: Date.now() - t0, outcome: 'ok', metadata: { doc: 'oauth-authorization-server' } });
        return j(authServerMetadata(url.origin));
      }
      if (url.pathname === '/register' && req.method === 'POST') {
        try {
          const reg = await registerOauthClient(env, await readJson(req));
          await traceFromRequest(env, req, { event_type: 'client_registered', client_id: reg.client_id, http_status: 201, latency_ms: Date.now() - t0, outcome: 'ok' });
          return j(reg, 201);
        }
        catch (e) {
          await traceFromRequest(env, req, { event_type: 'client_registered', http_status: 400, latency_ms: Date.now() - t0, outcome: 'error', error: 'invalid_client_metadata' });
          return j({ error: 'invalid_client_metadata', error_description: String(e.message || e) }, 400);
        }
      }
      if (url.pathname === '/authorize' && req.method === 'GET') {
        const params = loadOauthRequestParams(url);
        const v = await validateAuthorizeRequest(env, params, url.origin);
        if (!v.ok) {
          await traceFromRequest(env, req, { event_type: 'authorize_view', client_id: params.client_id || null, resource: params.resource || null, http_status: 302, latency_ms: Date.now() - t0, outcome: v.error === 'invalid_target' ? 'resource_mismatch' : 'error', error: v.error, metadata: { safe_redirect: v.safe_redirect } });
          return oauthAuthorizeErrorResponse(v, params);
        }
        await traceFromRequest(env, req, { event_type: 'authorize_view', client_id: v.client.client_id, resource: v.resource || null, http_status: 200, latency_ms: Date.now() - t0, outcome: 'ok', metadata: { scope: (v.scopes || []).join(' ') } });
        // V1.4.6 Phase 2: load the operator's workspace inventory for the wallet dropdown.
        const getInvSubject = await getOrCreateSubject(env);
        const getInventory = await loadWorkspaceInventory(env, getInvSubject.subject);
        const getCurrentAssignment = await loadCurrentOauthAssignment(env, getInvSubject.subject, v.client);
        return htmlResponse(renderLoginForm(params, v.client, null, getInventory, getCurrentAssignment));
      }
      if (url.pathname === '/authorize' && req.method === 'POST') {
        return handleAuthorizePost(req, env, url.origin);
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        return handleTokenEndpoint(req, env);
      }
      if (url.pathname === '/revoke' && req.method === 'POST') {
        return handleRevokeEndpoint(req, env);
      }
      // ---------------------------------------------------------------------

      if (req.method === 'POST' && url.pathname === '/call') {
        const auth = await authenticate(req, env);
        if (!auth.ok) {
          return new Response(JSON.stringify(authErrorPayload(env)), {
            status: 401,
            headers: { ...CORS, 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store', 'www-authenticate': wwwAuthenticateHeader(url.origin) }
          });
        }
        const body = await readJson(req);
        if (auth.mode === 'agent' && !agentToolAllowed(body.name)) {
          return j({ ok: false, error: 'agent_tool_not_allowed: this agent bearer token cannot call ' + body.name }, 403);
        }
        // The narrow admin secrets are limited to their allow-lists here too (same as /mcp).
        if (auth.mode === 'console_credential_admin' && !consoleCredentialAdminToolAllowed(body.name)) {
          return j({ ok: false, error: 'console_credential_admin_tool_not_allowed: this credential cannot call ' + body.name }, 403);
        }
        if (auth.mode === 'provision_admin' && !provisionAdminToolAllowed(body.name)) {
          return j({ ok: false, error: 'provision_admin_tool_not_allowed: this credential cannot call ' + body.name }, 403);
        }
        if (auth.mode === 'limits_admin' && !limitsAdminToolAllowed(body.name)) {
          return j({ ok: false, error: 'limits_admin_tool_not_allowed: this credential cannot call ' + body.name }, 403);
        }
        if (auth.mode === 'oauth' && !oauthToolAllowedForScopes(body.name, auth.scope)) {
          await oauthAudit(env, 'scope_denied', { subject: auth.subject, client_id: auth.client_id, tool_name: body.name, detail: 'scope=' + auth.scope.join(' ') });
          return j({ ok: false, error: 'insufficient_scope: this OAuth token cannot call ' + body.name }, 403);
        }
        try {
          let result = await callTool(env, body.name, body.arguments || {}, auth);
          if (auth.mode === 'oauth') await oauthAudit(env, 'tool_call', { subject: auth.subject, client_id: auth.client_id, tool_name: body.name, detail: 'caller_id=' + auth.driver + ':' + auth.subject + ' outcome=ok' });
          if (result && typeof result === 'object' && '__trace' in result) { const { __trace, ...rest } = result; result = rest; }
          return j(result);
        } catch (e) { return j({ ok: false, error: String(e.message || e) }, 200); }
      }
      return j({ ok: false, error: 'not_found', worker: WORKER }, 404);
    } catch (e) {
      return j({ ok: false, error: String(e.message || e), worker: WORKER }, 500);
    }
  }
};
