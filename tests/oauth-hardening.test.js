import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import worker from '../worker.js';

globalThis.crypto ||= webcrypto;
globalThis.btoa ||= value => Buffer.from(value, 'binary').toString('base64');
globalThis.atob ||= value => Buffer.from(value, 'base64').toString('binary');

const ORIGIN = 'https://x402.test';
const REDIRECT_URI = 'https://client.example/callback';
const LOGIN_PASSWORD = 'correct horse battery staple';
const STATIC_TOKEN = 'legacy-static-token';

function auditEvents(env, event) {
  return env.DB.table('oauth_audit_log').filter(row => !event || row.event === event);
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function sha256B64url(value) {
  return createHash('sha256').update(value).digest('base64url');
}

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function splitCsv(value) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === quote && value[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
}

function compareValues(left, op, right) {
  // ISO timestamp / string comparisons are lexicographic, matching SQLite
  // TEXT ordering for the ISO 8601 timestamps this recorder stores.
  const a = String(left);
  const b = String(right);
  switch (op) {
    case '>=': return a >= b;
    case '<=': return a <= b;
    case '<': return a < b;
    case '>': return a > b;
    default: return false;
  }
}

function projectRow(row, select) {
  if (select === '*') return clone(row);
  const out = {};
  for (const expression of splitCsv(select)) {
    const match = /^([\w.]+)(?:\s+AS\s+(\w+))?$/i.exec(expression);
    if (!match) throw new Error('Unsupported SELECT expression in test D1 mock: ' + expression);
    const source = match[1].split('.').at(-1);
    out[match[2] || source] = row[source];
  }
  return out;
}

const PRIMARY_KEYS = {
  oauth_subjects: 'subject',
  oauth_clients: 'client_id',
  oauth_auth_codes: 'code',
  oauth_access_tokens: 'token_hash',
  oauth_refresh_tokens: 'token_hash',
  oauth_audit_log: 'id',
  oauth_trace_events: 'id',
  oauth_trace_config: 'name',
  agents: 'agent_id',
  agent_credentials: 'id',
  agent_wallets: 'id',
  agent_permissions: 'id',
  agent_budgets: 'id',
  agent_context_audit: 'id'
};

class MemoryD1 {
  constructor() {
    this.tables = new Map();
    this.lock = Promise.resolve();
  }

  table(name) {
    if (!this.tables.has(name)) this.tables.set(name, []);
    return this.tables.get(name);
  }

  prepare(sql) {
    return new MemoryStatement(this, sql);
  }

  async batch(statements) {
    return this.atomic(async () => {
      const results = [];
      for (const statement of statements) results.push(await statement.run({ skipAtomic: true }));
      return results;
    });
  }

  async atomic(fn) {
    const previous = this.lock;
    let release;
    this.lock = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await fn(); } finally { release(); }
  }
}

class MemoryStatement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql.replace(/\s+/g, ' ').trim();
    this.params = params;
  }

  bind(...params) {
    return new MemoryStatement(this.db, this.sql, params);
  }

  async first() {
    const rows = await this.#select();
    return rows[0] || null;
  }

  async all() {
    return { results: await this.#select() };
  }

  async run(options = {}) {
    if (options.skipAtomic) return this.#mutate();
    return this.db.atomic(async () => this.#mutate());
  }

  async #select() {
    const joinMatch = /^SELECT t\.\*, c\.client_name FROM oauth_access_tokens t LEFT JOIN oauth_clients c ON c\.client_id = t\.client_id WHERE t\.token_hash = \?$/i.exec(this.sql);
    if (joinMatch) {
      const token = this.db.table('oauth_access_tokens').find(row => row.token_hash === this.params[0]);
      if (!token) return [];
      const client = this.db.table('oauth_clients').find(row => row.client_id === token.client_id);
      return [{ ...clone(token), client_name: client?.client_name || null }];
    }

    const agentCredentialJoinMatch = /^SELECT ac\.agent_id FROM agent_credentials ac JOIN agents ag ON ag\.agent_id = ac\.agent_id WHERE ac\.credential_type = 'bearer_token' AND ac\.credential_key = \? AND ac\.status = 'active' AND ag\.status = 'active'$/i.exec(this.sql);
    if (agentCredentialJoinMatch) {
      const credential = this.db.table('agent_credentials').find(row => row.credential_type === 'bearer_token' && row.credential_key === this.params[0] && row.status === 'active');
      if (!credential) return [];
      const agent = this.db.table('agents').find(row => row.agent_id === credential.agent_id && row.status === 'active');
      return agent ? [{ agent_id: credential.agent_id }] : [];
    }

    const credentialInventorySelect = 'SELECT ac.agent_id, ag.display_name, ac.credential_type, ac.status, ac.created_at, ac.updated_at, ac.credential_key FROM agent_credentials ac JOIN agents ag ON ag.agent_id = ac.agent_id';
    if (this.sql.startsWith(credentialInventorySelect)) {
      const filteredByAgent = /WHERE ac\.agent_id = \?/i.test(this.sql);
      let rows = this.db.table('agent_credentials').filter(row => this.db.table('agents').some(agent => agent.agent_id === row.agent_id));
      if (filteredByAgent) rows = rows.filter(row => row.agent_id === this.params[0]);
      rows = rows.map(row => {
        const agent = this.db.table('agents').find(a => a.agent_id === row.agent_id);
        return { agent_id: row.agent_id, display_name: agent?.display_name || null, credential_type: row.credential_type, status: row.status, created_at: row.created_at, updated_at: row.updated_at, credential_key: row.credential_key };
      });
      if (filteredByAgent) rows = rows.toSorted((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      else rows = rows.toSorted((a, b) => String(a.display_name || '').localeCompare(String(b.display_name || '')) || String(b.created_at).localeCompare(String(a.created_at))).slice(0, 200);
      return rows;
    }

    const match = /^SELECT (.+?) FROM (\w+)(?: WHERE (.+?))?(?: ORDER BY .+?)?(?: LIMIT (\?|\d+))?$/i.exec(this.sql);
    if (!match) throw new Error('Unsupported SELECT in test D1 mock: ' + this.sql);
    const [, select, tableName, whereClause, limitToken] = match;
    // Pre-bind the WHERE predicates ONCE, in clause order, so placeholder
    // params are consumed a single time -- not re-consumed per row (the naive
    // per-row mutation silently mis-binds any query that scans >1 row).
    let whereParamIndex = 0;
    const predicates = whereClause ? whereClause.split(/\s+AND\s+/i).map(clause => {
      let m = /^(\w+) = \?$/.exec(clause);
      if (m) return { column: m[1], op: '=', value: this.params[whereParamIndex++] };
      m = /^(\w+) = (\d+)$/.exec(clause);
      if (m) return { column: m[1], op: '=num', value: Number(m[2]) };
      m = /^(\w+) = '([^']*)'$/.exec(clause);
      if (m) return { column: m[1], op: '=str', value: m[2] };
      m = /^(\w+) != '([^']+)'$/.exec(clause);
      if (m) return { column: m[1], op: '!=str', value: m[2] };
      m = /^(\w+) (>=|<=|<|>) \?$/.exec(clause);
      if (m) return { column: m[1], op: m[2], value: this.params[whereParamIndex++] };
      m = /^(\w+) IS NOT NULL$/i.exec(clause);
      if (m) return { column: m[1], op: 'notnull' };
      m = /^(\w+) IN \((.+)\)$/i.exec(clause);
      if (m) {
        const values = splitCsv(m[2]).map(token => {
          if (token === '?') return this.params[whereParamIndex++];
          const quoted = /^'([^']*)'$/.exec(token);
          if (quoted) return quoted[1];
          if (/^\d+$/.test(token)) return Number(token);
          throw new Error('Unsupported IN value in test D1 mock: ' + token);
        });
        return { column: m[1], op: 'in', values };
      }
      throw new Error('Unsupported WHERE clause in test D1 mock: ' + clause);
    }) : [];
    let rows = this.db.table(tableName).filter(row => predicates.every(p => {
      switch (p.op) {
        case '=': return row[p.column] === p.value;
        case '=num': return Number(row[p.column]) === p.value;
        case '=str': return String(row[p.column]) === p.value;
        case '!=str': return row[p.column] !== p.value;
        case 'notnull': return row[p.column] != null;
        case 'in': return p.values.some(value => String(value) === String(row[p.column]));
        case '>=': case '<=': case '<': case '>': return compareValues(row[p.column], p.op, p.value);
        default: return false;
      }
    }));
    if (/ORDER BY created_at DESC/i.test(this.sql)) rows = rows.toSorted((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    if (/ORDER BY priority ASC/i.test(this.sql)) rows = rows.toSorted((a, b) => Number(a.priority || 0) - Number(b.priority || 0));
    if (/ORDER BY timestamp DESC/i.test(this.sql)) rows = rows.toSorted((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
    if (/ORDER BY timestamp ASC/i.test(this.sql)) rows = rows.toSorted((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    if (limitToken) {
      const limit = limitToken === '?' ? Number(this.params.at(-1)) : Number(limitToken);
      rows = rows.slice(0, limit);
    }
    return rows.map(row => projectRow(row, select));
  }

  async #mutate() {
    const upsertPrefix = /^INSERT\s+INTO\s+(\w+)\s*\((.+?)\)\s*VALUES\s*\((.+?)\)\s*ON\s+CONFLICT\s*\(/i.exec(this.sql);
    let match = null;
    if (upsertPrefix) {
      const conflictStart = upsertPrefix[0].length;
      let depth = 1;
      let quote = null;
      let conflictEnd = -1;
      for (let i = conflictStart; i < this.sql.length; i++) {
        const ch = this.sql[i];
        if (quote) {
          if (ch === quote && this.sql[i - 1] !== '\\') quote = null;
          continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; continue; }
        if (ch === '(') depth++;
        else if (ch === ')' && --depth === 0) { conflictEnd = i; break; }
      }
      if (conflictEnd < 0) throw new Error('Unbalanced UPSERT conflict target in test D1 mock: ' + this.sql);
      if (conflictEnd >= 0) {
        const suffix = this.sql.slice(conflictEnd + 1).trim();
        const markerMatch = /DO UPDATE SET\s+/i.exec(suffix);
        if (!markerMatch) throw new Error('Unsupported UPSERT suffix in test D1 mock: ' + suffix);
        const beforeUpdate = suffix.slice(0, markerMatch.index).trim();
        if (beforeUpdate && !/^WHERE\s+/i.test(beforeUpdate)) throw new Error('Unsupported UPSERT conflict predicate in test D1 mock: ' + beforeUpdate);
        const conflictWhereText = /^WHERE\s+/i.test(beforeUpdate) ? beforeUpdate.replace(/^WHERE\s+/i, '') : null;
        const updateAndWhereText = suffix.slice(markerMatch.index + markerMatch[0].length);
        match = [this.sql, upsertPrefix[1], upsertPrefix[2], upsertPrefix[3], this.sql.slice(conflictStart, conflictEnd), conflictWhereText, updateAndWhereText];
      }
    }
    if (/^INSERT\s+INTO\b/i.test(this.sql) && /\bON\s+CONFLICT\b/i.test(this.sql) && !upsertPrefix) throw new Error('Unsupported UPSERT prefix in test D1 mock: ' + this.sql);
    if (upsertPrefix && !match) throw new Error('Unsupported UPSERT syntax in test D1 mock: ' + this.sql);
    if (match) {
      const [, tableName, columnsText, valuesText, conflictText, conflictWhereText, updateAndWhereText] = match;
      const trailingWhereMatch = /\s+WHERE\s+(\w+\.\w+\s*=\s*excluded\.\w+)\s*$/i.exec(updateAndWhereText);
      const updateText = trailingWhereMatch ? updateAndWhereText.slice(0, trailingWhereMatch.index) : updateAndWhereText;
      const updateWhereText = trailingWhereMatch ? trailingWhereMatch[1] : null;
      const columns = splitCsv(columnsText);
      const values = splitCsv(valuesText);
      if (columns.length !== values.length) throw new Error('UPSERT column/value count mismatch in test D1 mock: ' + this.sql);
      let paramIndex = 0;
      const row = {};
      columns.forEach((column, index) => {
        const token = values[index];
        if (token === '?') row[column] = this.params[paramIndex++];
        else if (/^NULL$/i.test(token)) row[column] = null;
        else if (/^'([^']*)'$/.test(token)) row[column] = token.slice(1, -1);
        else if (/^\d+$/.test(token)) row[column] = Number(token);
        else throw new Error('Unsupported UPSERT value in test D1 mock: ' + token);
      });
      const conflictColumns = splitCsv(conflictText).map(column => {
        const coalesce = /^COALESCE\((\w+),\s*'[^']*'\)$/i.exec(column);
        return coalesce ? coalesce[1] : column;
      });
      if (conflictColumns.some(column => !/^\w+$/.test(column))) throw new Error('Unsupported UPSERT conflict target in test D1 mock: ' + conflictText);
      if (conflictWhereText && !/^\w+\s*=\s*'[^']*'$/i.test(conflictWhereText)) throw new Error('Unsupported UPSERT conflict predicate in test D1 mock: ' + conflictWhereText);
      const table = this.db.table(tableName);
      const conflictPredicate = conflictWhereText ? /^(\w+)\s*=\s*'([^']*)'$/i.exec(conflictWhereText) : null;
      const existing = table.find(candidate => conflictColumns.every(column => candidate[column] === row[column]) && (!conflictPredicate || String(candidate[conflictPredicate[1]]) === conflictPredicate[2]));
      if (!existing) {
        table.push(row);
        return { meta: { changes: 1 } };
      }
      if (updateWhereText && !/^\w+\.\w+\s*=\s*excluded\.\w+$/i.test(updateWhereText)) throw new Error('Unsupported UPSERT update predicate in test D1 mock: ' + updateWhereText);
      if (/\s+WHERE\s+/i.test(updateText)) throw new Error('Unsupported UPSERT update predicate in test D1 mock: ' + updateText);
      if (updateWhereText) {
        const guard = /^(\w+)\.(\w+)\s*=\s*excluded\.(\w+)$/i.exec(updateWhereText);
        if (guard && existing[guard[2]] !== row[guard[3]]) return { meta: { changes: 0 } };
      }
      for (const clause of splitCsv(updateText)) {
        const updateMatch = /^(\w+) = excluded\.(\w+)$/i.exec(clause);
        if (!updateMatch) throw new Error('Unsupported UPSERT setter in test D1 mock: ' + clause);
        existing[updateMatch[1]] = row[updateMatch[2]];
      }
      return { meta: { changes: 1 } };
    }

    match = /^INSERT INTO (\w+) \((.+?)\) VALUES \((.+?)\)$/i.exec(this.sql);
    if (match) {
      const [, tableName, columnsText, valuesText] = match;
      const columns = splitCsv(columnsText);
      const values = splitCsv(valuesText);
      let paramIndex = 0;
      const row = {};
      columns.forEach((column, index) => {
        const token = values[index];
        if (token === '?') row[column] = this.params[paramIndex++];
        else if (/^NULL$/i.test(token)) row[column] = null;
        else if (/^'([^']*)'$/.test(token)) row[column] = token.slice(1, -1);
        else if (/^\d+$/.test(token)) row[column] = Number(token);
        else throw new Error('Unsupported INSERT value in test D1 mock: ' + token);
      });
      const table = this.db.table(tableName);
      const key = PRIMARY_KEYS[tableName];
      if (key && Object.hasOwn(row, key) && table.some(existing => existing[key] === row[key])) {
        throw new Error('UNIQUE constraint failed: ' + tableName + '.' + key);
      }
      if (tableName === 'agent_credentials' && table.some(existing =>
        existing.credential_type === row.credential_type && existing.credential_key === row.credential_key)) {
        throw new Error('UNIQUE constraint failed: agent_credentials.credential_type, agent_credentials.credential_key');
      }
      table.push(row);
      return { meta: { changes: 1 } };
    }

    match = /^UPDATE (\w+) SET (.+?) WHERE (.+)$/i.exec(this.sql);
    match = /^UPDATE (\w+) SET (.+?) WHERE (.+)$/i.exec(this.sql);
    if (match) {
      const [, tableName, setText, whereText] = match;
      const setClauses = splitCsv(setText);
      let paramIndex = 0;
      const setters = setClauses.map(clause => {
        let m = /^(\w+) = \?$/.exec(clause);
        if (m) return { column: m[1], value: this.params[paramIndex++] };
        m = /^(\w+) = (\d+)$/.exec(clause);
        if (m) return { column: m[1], value: Number(m[2]) };
        m = /^(\w+) = '([^']*)'$/.exec(clause);
        if (m) return { column: m[1], value: m[2] };
        m = /^(\w+) = NULL$/i.exec(clause);
        if (m) return { column: m[1], value: null };
        m = /^(\w+) = \1 \+ 1$/.exec(clause);
        if (m) return { column: m[1], increment: 1 };
        throw new Error('Unsupported UPDATE setter in test D1 mock: ' + clause);
      });
      const whereClauses = whereText.split(/\s+AND\s+/i).map(clause => {
        let m = /^(\w+) = \?$/.exec(clause);
        if (m) return { column: m[1], op: '=', value: this.params[paramIndex++] };
        m = /^(\w+) = (\d+)$/.exec(clause);
        if (m) return { column: m[1], op: '=', value: Number(m[2]) };
        m = /^(\w+) = '([^']*)'$/.exec(clause);
        if (m) return { column: m[1], op: '=', value: m[2] };
        m = /^(\w+) IN \((.+)\)$/i.exec(clause);
        if (m) return { column: m[1], op: 'in', values: splitCsv(m[2]).map(value => value.replace(/^'|'$/g, '')) };
        throw new Error('Unsupported UPDATE predicate in test D1 mock: ' + clause);
      });
      let changes = 0;
      for (const row of this.db.table(tableName)) {
        if (!whereClauses.every(condition => condition.op === 'in'
          ? condition.values.includes(String(row[condition.column]))
          : row[condition.column] === condition.value)) continue;
        for (const setter of setters) {
          if (setter.increment) row[setter.column] = Number(row[setter.column] || 0) + setter.increment;
          else row[setter.column] = setter.value;
        }
        changes++;
      }
      return { meta: { changes } };
    }

    match = /^DELETE FROM (\w+) WHERE (.+)$/i.exec(this.sql);
    if (match) {
      const [, tableName, whereText] = match;
      let paramIndex = 0;
      const predicates = whereText.split(/\s+AND\s+/i).map(clause => {
        let m = /^(\w+) = \?$/.exec(clause);
        if (m) return { column: m[1], op: '=', value: this.params[paramIndex++] };
        m = /^(\w+) (>=|<=|<|>) \?$/.exec(clause);
        if (m) return { column: m[1], op: m[2], value: this.params[paramIndex++] };
        throw new Error('Unsupported DELETE predicate in test D1 mock: ' + clause);
      });
      const table = this.db.table(tableName);
      let changes = 0;
      for (let i = table.length - 1; i >= 0; i--) {
        const row = table[i];
        const keep = !predicates.every(p => p.op === '=' ? row[p.column] === p.value : compareValues(row[p.column], p.op, p.value));
        if (!keep) { table.splice(i, 1); changes++; }
      }
      return { meta: { changes } };
    }

    throw new Error('Unsupported mutation in test D1 mock: ' + this.sql);
  }
}

function makeEnv() {
  const env = {
    DB: new MemoryD1(),
    OAUTH_LOGIN_PASSWORD: LOGIN_PASSWORD,
    MCP_AUTH_TOKEN: STATIC_TOKEN,
    WORKER_NAME: 'x402-test',
    AFO_X402: 'test-circle-key',
    CIRCLE_ENTITY_SECRET: '00'.repeat(32),
    CIRCLE_WALLET_SET_ID: 'test-wallet-set'
  };
  const ts = nowIsoTest();
  env.DB.table('workspaces').push({ workspace_id: 'workspace-test', owner_subject: 'operator', environment: 'testnet', status: 'active', created_at: ts, updated_at: ts });
  env.DB.table('workspace_wallets').push({ workspace_wallet_id: 'ww-test', workspace_id: 'workspace-test', circle_wallet_id: 'wallet-test', display_name: 'Test Wallet', wallet_address: '0x1111111111111111111111111111111111111111', network: 'base-sepolia', allocation_status: 'available', created_at: ts, updated_at: ts });
  return env;
}

function stubCircleWallet(walletId, address = '0x1111111111111111111111111111111111111111', blockchain = 'BASE-SEPOLIA') {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes('/wallets/' + walletId)) {
      return new Response(JSON.stringify({ data: { wallet: { id: walletId, address, blockchain } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return originalFetch(input);
  };
  return () => { globalThis.fetch = originalFetch; };
}

async function adminOAuthToken(env, clientName = 'ChatGPT provisioning test') {
  const client = await registerClient(env, { client_name: clientName });
  const grant = await issueAuthorizationCode(env, client, {
    scope: 'wallet:read wallet:transfer:testnet offline_access',
    grantAdmin: true
  });
  const issued = await exchangeCode(env, client, grant);
  assert.equal(issued.response.status, 200, JSON.stringify(issued.body));
  return issued.body.access_token;
}

async function request(env, path, init = {}) {
  return worker.fetch(new Request(ORIGIN + path, init), env);
}

async function json(response) {
  const body = await response.json();
  return { response, body };
}

async function registerClient(env, overrides = {}) {
  const payload = {
    client_name: 'ChatGPT integration test',
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: 'none',
    ...overrides
  };
  const { response, body } = await json(await request(env, '/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  }));
  assert.equal(response.status, 201, JSON.stringify(body));
  return body;
}

async function authorize(env, client, overrides = {}) {
  const verifier = overrides.verifier || 'v'.repeat(64);
  const challenge = overrides.challenge || sha256B64url(verifier);
  const scope = overrides.scope ?? 'wallet:read offline_access';
  const resource = overrides.resource ?? ORIGIN + '/mcp';
  const redirectUri = overrides.redirectUri || REDIRECT_URI;
  const subject = (env.DB.table('oauth_subjects')[0] && env.DB.table('oauth_subjects')[0].subject) || 'operator';
  if (!env.DB.table('oauth_subjects').length) env.DB.table('oauth_subjects').push({ subject, failed_attempts: 0, locked_until: null, created_at: nowIsoTest(), updated_at: nowIsoTest() });
  const workspace = env.DB.table('workspaces')[0];
  if (workspace) workspace.owner_subject = subject;
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: overrides.clientId || client.client_id,
    redirect_uri: redirectUri,
    scope,
    state: 'state-123',
    code_challenge: challenge,
    code_challenge_method: overrides.challengeMethod || 'S256',
    resource,
    password: overrides.password || LOGIN_PASSWORD,
    selected_wallet_id: overrides.selectedWalletId || 'wallet-test',
    budget_usdc: overrides.budgetUsdc || '5.00'
  });
  if (overrides.grantAdmin) params.set('grant_admin', '1');
  const restoreCircle = stubCircleWallet(overrides.selectedWalletId || 'wallet-test');
  let response;
  try {
    response = await request(env, '/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: params,
      redirect: 'manual'
    });
  } finally {
    restoreCircle();
  }
  return { response, verifier, redirectUri };
}

async function issueAuthorizationCode(env, client, overrides = {}) {
  const result = await authorize(env, client, overrides);
  assert.equal(result.response.status, 302);
  const location = new URL(result.response.headers.get('location'));
  assert.equal(location.origin + location.pathname, REDIRECT_URI);
  return { code: location.searchParams.get('code'), verifier: result.verifier, redirectUri: result.redirectUri, selectedWalletId: overrides.selectedWalletId || 'wallet-test' };
}

async function exchangeCode(env, client, grant, overrides = {}) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: overrides.clientId || client.client_id,
    code: grant.code,
    redirect_uri: overrides.redirectUri || grant.redirectUri,
    code_verifier: overrides.verifier || grant.verifier
  });
  if (overrides.clientSecret) body.set('client_secret', overrides.clientSecret);
  const restoreCircle = stubCircleWallet(grant.selectedWalletId || 'wallet-test');
  try {
    return json(await request(env, '/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body
    }));
  } finally {
    restoreCircle();
  }
}

async function refresh(env, client, token, overrides = {}) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: overrides.clientId || client.client_id,
    refresh_token: token
  });
  return json(await request(env, '/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body
  }));
}

async function mcp(env, bearer, method, params = {}) {
  return json(await request(env, '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bearer },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  }));
}

test('Phase 5 worker contains explicit reassignment consent, race guard, and archival transition', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  assert.match(source, /confirm_wallet_replacement/);
  assert.match(source, /previous_wallet_id, replacement_confirmed/);
  assert.match(source, /wallet_replacement_confirmation_required/);
  assert.match(source, /wallet_assignment_changed/);
  assert.match(source, /UPDATE agent_wallets SET status = 'archived'/);
  assert.match(source, /UPDATE workspace_wallets SET allocation_status = 'archived'/);
  assert.match(source, /UPDATE workspace_wallets SET allocation_status = 'assigned'/);
});

test('Phase 5.1 OAuth scope map exposes only the intended Agent Context wallet tools', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  assert.match(source, /'wallet:read': \['subagent_status', 'resolve_agent_context', 'circle_list_wallet_sets', 'circle_list_wallets', 'circle_get_wallet_balance', 'circle_get_transaction'\]/);
  assert.match(source, /'wallet:transfer:testnet': \['circle_gasless_transfer', 'execute_action_draft'\]/);
  assert.doesNotMatch(source, /'wallet:transfer:testnet': \[[^\]]*circle_transfer'/);
});

test('authorization-server metadata publishes the protected resource list', async () => {
  const env = makeEnv();
  const { response, body } = await json(await request(env, '/.well-known/oauth-authorization-server'));
  assert.equal(response.status, 200);
  assert.deepEqual(body.protected_resources, [ORIGIN, ORIGIN + '/mcp']);
});

test('authorization-code success stores only a digest and authorizes a read tool', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  const stored = env.DB.table('oauth_auth_codes')[0];
  assert.equal(stored.code, sha256Hex(grant.code));
  assert.notEqual(stored.code, grant.code);

  const { response, body } = await exchangeCode(env, client, grant);
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.match(body.access_token, /^[A-Za-z0-9_-]+$/);
  assert.ok(body.refresh_token);

  const listed = await mcp(env, body.access_token, 'tools/call', { name: 'subagent_status', arguments: {} });
  assert.equal(listed.response.status, 200);
  assert.equal(listed.body.result.isError, false);
});

test('PKCE failure consumes the one-time code and returns invalid_grant', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  const failed = await exchangeCode(env, client, grant, { verifier: 'wrong-verifier'.repeat(6) });
  assert.equal(failed.response.status, 400);
  assert.equal(failed.body.error, 'invalid_grant');
  assert.match(failed.body.error_description, /code_verifier/);
  assert.equal(env.DB.table('oauth_auth_codes')[0].used, 1);
});

test('expired authorization code is rejected', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  env.DB.table('oauth_auth_codes')[0].expires_at = new Date(Date.now() - 1000).toISOString();
  const result = await exchangeCode(env, client, grant);
  assert.equal(result.response.status, 400);
  assert.equal(result.body.error, 'invalid_grant');
  assert.match(result.body.error_description, /expired/);
  const events = auditEvents(env, 'authorization_code_expired');
  assert.equal(events.length, 1);
  assert.equal(events[0].client_id, client.client_id);
  assert.equal(events[0].detail, 'atomic claim rejected');
});

test('authorization code replay fails after the first successful redemption', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  const first = await exchangeCode(env, client, grant);
  assert.equal(first.response.status, 200);
  const second = await exchangeCode(env, client, grant);
  assert.equal(second.response.status, 400);
  assert.equal(second.body.error, 'invalid_grant');
  const events = auditEvents(env, 'authorization_code_replay');
  assert.equal(events.length, 1);
  assert.equal(events[0].client_id, client.client_id);
  assert.equal(events[0].detail, 'atomic claim rejected');
});

test('concurrent redemption race yields exactly one token response and audits the losing attempt', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  const results = await Promise.all([
    exchangeCode(env, client, grant),
    exchangeCode(env, client, grant)
  ]);
  assert.equal(results.filter(result => result.response.status === 200).length, 1);
  assert.equal(results.filter(result => result.response.status === 400 && result.body.error === 'invalid_grant').length, 1);
  const events = auditEvents(env, 'authorization_code_replay');
  assert.equal(events.length, 1);
  assert.equal(events[0].client_id, client.client_id);
});

test('refresh token rotates and preserves its family', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  const issued = await exchangeCode(env, client, grant);
  const rotated = await refresh(env, client, issued.body.refresh_token);
  assert.equal(rotated.response.status, 200, JSON.stringify(rotated.body));
  assert.notEqual(rotated.body.refresh_token, issued.body.refresh_token);
  const rows = env.DB.table('oauth_refresh_tokens');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].family_id, rows[1].family_id);
  assert.ok(rows[0].rotated_at);
});

test('refresh replay revokes the token family and subject access tokens', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  const issued = await exchangeCode(env, client, grant);
  const rotated = await refresh(env, client, issued.body.refresh_token);
  assert.equal(rotated.response.status, 200);
  const replay = await refresh(env, client, issued.body.refresh_token);
  assert.equal(replay.response.status, 400);
  assert.match(replay.body.error_description, /family revoked/);
  assert.ok(env.DB.table('oauth_refresh_tokens').every(row => row.revoked === 1));
  assert.ok(env.DB.table('oauth_access_tokens').every(row => row.revoked === 1));
});

test('invalid client is rejected by authorize and token endpoints', async () => {
  const env = makeEnv();
  const fake = { client_id: 'missing-client' };
  const auth = await authorize(env, fake);
  assert.equal(auth.response.status, 400);
  assert.match(await auth.response.text(), /invalid_client/);

  const result = await exchangeCode(env, fake, { code: 'bogus', verifier: 'v'.repeat(64), redirectUri: REDIRECT_URI });
  assert.equal(result.response.status, 401);
  assert.equal(result.body.error, 'invalid_client');
});

test('invalid redirect URI is rejected without redirecting to the attacker URI', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const result = await authorize(env, client, { redirectUri: 'https://attacker.example/callback' });
  assert.equal(result.response.status, 400);
  assert.equal(result.response.headers.get('location'), null);
  assert.match(await result.response.text(), /redirect_uri not registered/);
});

test('invalid scope is negotiated down to the compatibility-safe read default', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'Claude.ai' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'claudeai unknown:scope' });
  const stored = env.DB.table('oauth_auth_codes')[0];
  assert.equal(stored.scope, 'wallet:read offline_access');
  const issued = await exchangeCode(env, client, grant);
  assert.equal(issued.response.status, 200);
  assert.equal(issued.body.scope, 'wallet:read offline_access');
});

test('resource indicator accepts canonical origin and /mcp, rejects foreign resources', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  for (const resource of [ORIGIN, ORIGIN + '/', ORIGIN + '/mcp', ORIGIN + '/mcp/']) {
    const result = await authorize(env, client, { resource });
    assert.equal(result.response.status, 302, resource);
  }
  const denied = await authorize(env, client, { resource: 'https://foreign.example/mcp' });
  assert.equal(denied.response.status, 302);
  const location = new URL(denied.response.headers.get('location'));
  assert.equal(location.searchParams.get('error'), 'invalid_target');
});

test('static bearer compatibility retains full tool access', async () => {
  const env = makeEnv();
  const result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'subagent_status', arguments: {} });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.result.isError, false);
});

// ===================================================================
// OAuth Flight Recorder (V1.4.6) tests
// ===================================================================

function traceEvents(env, filter) {
  return env.DB.table('oauth_trace_events').filter(row => !filter || filter(row));
}

async function adminGrant(env, overrides = {}) {
  // A full-access (mcp:admin) OAuth token, obtained the only sanctioned way:
  // the consent-page checkbox. Used to reach the admin-gated trace tools.
  const client = await registerClient(env, { client_name: overrides.client_name || 'Claude.ai' });
  const grant = await issueAuthorizationCode(env, client, { grantAdmin: true, scope: overrides.scope || 'wallet:read offline_access' });
  const issued = await exchangeCode(env, client, grant);
  assert.equal(issued.response.status, 200, JSON.stringify(issued.body));
  return { client, token: issued.body.access_token };
}

test('flight recorder writes a hashed, secret-free trail across a full successful flow', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client);
  const issued = await exchangeCode(env, client, grant);
  assert.equal(issued.response.status, 200);

  const events = traceEvents(env);
  assert.ok(events.length >= 3, 'expected discovery/authorize/token trace events');

  // The full-flow markers must be present.
  const types = new Set(events.map(e => e.event_type));
  assert.ok(types.has('login_ok'));
  assert.ok(types.has('token_issued'));

  // SECURITY INVARIANT: no raw secret ever lands in the recorder. The raw
  // code, verifier, and access/refresh tokens must not appear in any column.
  const secrets = [grant.code, grant.verifier, issued.body.access_token, issued.body.refresh_token].filter(Boolean);
  for (const row of events) {
    const serialized = JSON.stringify(row);
    for (const secret of secrets) {
      assert.ok(!serialized.includes(secret), 'raw secret leaked into trace event: ' + row.event_type);
    }
  }
  // The stored authorization_code_hash must be the DIGEST, not the raw code.
  const codeIssued = events.find(e => e.event_type === 'login_ok');
  assert.equal(codeIssued.authorization_code_hash, sha256Hex(grant.code));

  // client_ip / user_agent hashing: when a UA is present it is stored hashed.
  const withUa = events.find(e => e.user_agent_hash);
  if (withUa) assert.match(withUa.user_agent_hash, /^[0-9a-f]{64}$/);
});

test('oauth_trace_get reconstructs one flow as an ordered timeline', async () => {
  const env = makeEnv();
  const { token } = await adminGrant(env);
  // Drive one correlated flow through /mcp using an explicit trace id header.
  const traceId = 'trace-e2e-1';
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'x-oauth-trace-id': traceId };
  await request(env, '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
  await request(env, '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) });
  await request(env, '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'oauth_trace_get', arguments: { trace_id: traceId } } }) });

  const listed = await mcp(env, token, 'tools/call', { name: 'oauth_trace_get', arguments: { trace_id: traceId } });
  assert.equal(listed.response.status, 200);
  const payload = JSON.parse(listed.body.result.content[0].text);
  assert.equal(payload.found, true);
  assert.equal(payload.trace_id, traceId);
  const timelineTypes = payload.timeline.map(e => e.event);
  assert.ok(timelineTypes.includes('initialize'));
  assert.ok(timelineTypes.includes('tools_list'));
  // Timeline must be non-decreasing in time.
  const times = payload.timeline.map(e => e.at);
  assert.deepEqual(times, [...times].sort());
});

test('flight recorder captures a replay attempt as a replay-outcome event', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  await exchangeCode(env, client, grant);
  await exchangeCode(env, client, grant); // replay
  const replays = traceEvents(env, r => r.outcome === 'replay');
  assert.ok(replays.length >= 1, 'expected a replay-outcome trace event');
  assert.equal(replays[0].authorization_code_hash, sha256Hex(grant.code));
  assert.equal(replays[0].error, 'invalid_grant');
});

test('flight recorder captures an expired authorization code', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  env.DB.table('oauth_auth_codes')[0].expires_at = new Date(Date.now() - 1000).toISOString();
  await exchangeCode(env, client, grant);
  const expired = traceEvents(env, r => r.outcome === 'expired');
  assert.ok(expired.length >= 1, 'expected an expired-outcome trace event');
});

test('flight recorder captures a PKCE failure distinctly', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  await exchangeCode(env, client, grant, { verifier: 'wrong-verifier'.repeat(6) });
  const pkce = traceEvents(env, r => r.event_type === 'pkce_failure');
  assert.equal(pkce.length, 1);
  assert.equal(pkce[0].outcome, 'pkce_failure');
});

test('flight recorder captures a resource mismatch at authorize', async () => {
  const env = makeEnv();
  const client = await registerClient(env);
  await authorize(env, client, { resource: 'https://foreign.example/mcp' });
  const mismatch = traceEvents(env, r => r.outcome === 'resource_mismatch');
  assert.ok(mismatch.length >= 1, 'expected a resource_mismatch trace event');
  assert.equal(mismatch[0].error, 'invalid_target');
});

test('flight recorder captures an unauthorized MCP request', async () => {
  const env = makeEnv();
  const res = await mcp(env, 'not-a-real-token', 'initialize', {});
  assert.equal(res.response.status, 401);
  const unauth = traceEvents(env, r => r.event_type === 'unauthorized');
  assert.ok(unauth.length >= 1);
  assert.equal(unauth[0].outcome, 'unauthorized');
  assert.equal(unauth[0].http_status, 401);
});

test('flight recorder distinguishes a wallet authorization failure', async () => {
  const env = makeEnv();
  // A read-only OAuth token (no admin, no transfer scope) calling a wallet tool.
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'wallet:read offline_access' });
  const issued = await exchangeCode(env, client, grant);
  const denied = await mcp(env, issued.body.access_token, 'tools/call', { name: 'circle_transfer', arguments: { wallet_id: 'w', destination_address: '0x0', amount: '0.01' } });
  assert.equal(denied.response.status, 403);
  const walletFail = traceEvents(env, r => r.event_type === 'wallet_authz_fail');
  assert.equal(walletFail.length, 1);
  assert.equal(walletFail[0].outcome, 'denied');
});

test('oauth_trace_list filters by outcome and folds into traces', async () => {
  const env = makeEnv();
  const { token } = await adminGrant(env);
  // Generate a replay so there is a known error outcome to filter on.
  const client = await registerClient(env);
  const grant = await issueAuthorizationCode(env, client);
  await exchangeCode(env, client, grant);
  await exchangeCode(env, client, grant);

  const res = await mcp(env, token, 'tools/call', { name: 'oauth_trace_list', arguments: { outcome: 'replay' } });
  const payload = JSON.parse(res.body.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.ok(payload.events.every(e => e.outcome === 'replay'));
  assert.ok(payload.traces.length >= 1);
});

test('oauth_trace_analyze surfaces a likely cause and suggested fix', async () => {
  const env = makeEnv();
  const { token } = await adminGrant(env);
  // Create a PKCE failure under a known trace id via the /token path is not
  // header-correlated (browser step), so drive a header-correlated unauthorized
  // flow instead and analyze it.
  const traceId = 'trace-analyze-1';
  await request(env, '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer bad-token', 'x-oauth-trace-id': traceId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'subagent_status', arguments: {} } })
  });
  const res = await mcp(env, token, 'tools/call', { name: 'oauth_trace_analyze', arguments: { trace_id: traceId } });
  const payload = JSON.parse(res.body.result.content[0].text);
  assert.equal(payload.found, true);
  assert.ok(payload.likely_client_issue.length >= 1);
  assert.ok(payload.suggested_fix.length >= 1);
});

test('oauth_trace_prune deletes only events older than the retention window', async () => {
  const env = makeEnv();
  const { token } = await adminGrant(env);
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  const recent = nowIsoTest();
  env.DB.table('oauth_trace_events').push(
    { id: 'old1', trace_id: 't-old', timestamp: old, event_type: 'discovery', created_at: old },
    { id: 'new1', trace_id: 't-new', timestamp: recent, event_type: 'discovery', created_at: recent }
  );
  const res = await mcp(env, token, 'tools/call', { name: 'oauth_trace_prune', arguments: { retention_days: '30' } });
  const payload = JSON.parse(res.body.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.ok(payload.deleted >= 1);
  const remaining = env.DB.table('oauth_trace_events').map(r => r.id);
  assert.ok(!remaining.includes('old1'));
  assert.ok(remaining.includes('new1'));
});

test('trace tools are unreachable for a non-admin OAuth token', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'wallet:read offline_access' });
  const issued = await exchangeCode(env, client, grant);
  const denied = await mcp(env, issued.body.access_token, 'tools/call', { name: 'oauth_trace_list', arguments: {} });
  assert.equal(denied.response.status, 403);
});

function seedAgentContext(env, overrides = {}) {
  const agentId = overrides.agent_id || 'agent-1';
  const subject = overrides.subject || 'subject-1';
  const walletId = overrides.wallet_id || 'wallet-1';
  const credentialType = overrides.credential_type || 'oauth_subject_sha256';
  const credentialKey = overrides.credential_key || sha256Hex(subject);
  const ts = nowIsoTest();
  env.DB.table('agents').push({ agent_id: agentId, display_name: 'Agent One', status: overrides.agent_status || 'active', created_at: ts, updated_at: ts });
  env.DB.table('agent_credentials').push({ id: 'cred-1', agent_id: agentId, credential_type: credentialType, credential_key: credentialKey, status: 'active', created_at: ts, updated_at: ts });
  if (overrides.wallet !== false) env.DB.table('agent_wallets').push({ id: 'aw-1', agent_id: agentId, wallet_address: walletId, network: overrides.network || 'base-sepolia', asset: overrides.asset || 'USDC', status: 'active', created_at: ts, updated_at: ts });
  if (overrides.permission !== false) env.DB.table('agent_permissions').push({ id: 'perm-1', agent_id: agentId, capability: overrides.capability || 'resolve_agent_context', effect: overrides.effect || 'allow', network: overrides.permission_network ?? null, asset: overrides.permission_asset ?? null, max_amount_atomic: overrides.max_amount_atomic ?? null, created_at: ts, updated_at: ts });
  if (overrides.budget !== false) env.DB.table('agent_budgets').push({ id: 'budget-1', agent_id: agentId, network: overrides.network || 'base-sepolia', asset: overrides.asset || 'USDC', period: 'lifetime', limit_atomic: overrides.limit_atomic || '1000000', spent_atomic: overrides.spent_atomic || '0', status: 'active', created_at: ts, updated_at: ts });
  return { agentId, subject, walletId };
}

function toolPayload(result) {
  return JSON.parse(result.body.result.content[0].text);
}

test('resolve_agent_context appears in tools/list', async () => {
  const env = makeEnv();
  const result = await mcp(env, STATIC_TOKEN, 'tools/list');
  assert.ok(result.body.result.tools.some(tool => tool.name === 'resolve_agent_context'));
});

test('wallet:read OAuth subject resolves to its token-time Agent Context binding without mcp:admin', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'wallet:read offline_access' });
  const issued = await exchangeCode(env, client, grant);
  const boundCredential = env.DB.table('agent_credentials').find(row => row.credential_type === 'oauth_subject_sha256' && row.status === 'active');
  assert.ok(boundCredential, 'token exchange should establish an OAuth Agent Context credential');
  const result = await mcp(env, issued.body.access_token, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  assert.equal(result.response.status, 200);
  assert.equal(toolPayload(result).agent_id, boundCredential.agent_id);
});

test('wallet:read alone cannot invoke circle_gasless_transfer', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'wallet:read offline_access' });
  const issued = await exchangeCode(env, client, grant);
  const denied = await mcp(env, issued.body.access_token, 'tools/call', { name: 'circle_gasless_transfer', arguments: { destination_address: '0x2222222222222222222222222222222222222222', amount: '0.000001', blockchain: 'BASE-SEPOLIA' } });
  assert.equal(denied.response.status, 403);
});

test('wallet:transfer:testnet reaches Agent Context permission enforcement for circle_gasless_transfer', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'wallet:transfer:testnet offline_access' });
  const issued = await exchangeCode(env, client, grant);
  const result = await mcp(env, issued.body.access_token, 'tools/call', { name: 'circle_gasless_transfer', arguments: { destination_address: '0x2222222222222222222222222222222222222222', amount: '0.500001', blockchain: 'BASE-SEPOLIA' } });
  assert.equal(result.response.status, 200);
  assert.equal(toolPayload(result).error_code, 'permission_denied');
});

test('wallet:transfer:testnet does not expose admin tools and mcp:admin still does', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'wallet:transfer:testnet offline_access' });
  const issued = await exchangeCode(env, client, grant);
  const denied = await mcp(env, issued.body.access_token, 'tools/call', { name: 'oauth_trace_list', arguments: {} });
  assert.equal(denied.response.status, 403);
  const { token } = await adminGrant(env);
  const allowed = await mcp(env, token, 'tools/call', { name: 'oauth_trace_list', arguments: {} });
  assert.equal(allowed.response.status, 200);
});

test('admin_rotate_agent_bearer is mcp:admin-only', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'wallet:transfer:testnet offline_access' });
  const issued = await exchangeCode(env, client, grant);
  const denied = await mcp(env, issued.body.access_token, 'tools/call', { name: 'admin_rotate_agent_bearer', arguments: { agent_id: 'agent-1' } });
  assert.equal(denied.response.status, 403);
});

test('admin_rotate_agent_bearer rotates only bearer credentials and leaves wallet economics unchanged', async () => {
  const env = makeEnv();
  const adminToken = await adminOAuthToken(env, 'ChatGPT bearer rotation test');
  seedAgentContext(env, { agent_id: 'agent-rotate', credential_type: 'oauth_subject_sha256', credential_key: 'oauth-agent-rotate', capability: 'resolve_agent_context', max_amount_atomic: '10000', limit_atomic: '100000', spent_atomic: '11002' });
  const oldBearer = 'afo_x402_old_test_bearer';
  const ts = nowIsoTest();
  env.DB.table('agent_credentials').push({ id: 'cred-old-bearer', agent_id: 'agent-rotate', credential_type: 'bearer_token', credential_key: sha256Hex(oldBearer), status: 'active', metadata_json: JSON.stringify({ source: 'old' }), created_at: ts, updated_at: ts });

  const walletBefore = clone(env.DB.table('agent_wallets').find(row => row.agent_id === 'agent-rotate'));
  const budgetBefore = clone(env.DB.table('agent_budgets').find(row => row.agent_id === 'agent-rotate'));
  const permissionBefore = clone(env.DB.table('agent_permissions').find(row => row.agent_id === 'agent-rotate'));
  const oauthBefore = clone(env.DB.table('agent_credentials').find(row => row.agent_id === 'agent-rotate' && row.credential_type === 'oauth_subject_sha256'));

  const rotated = await mcp(env, adminToken, 'tools/call', { name: 'admin_rotate_agent_bearer', arguments: { agent_id: 'agent-rotate' } });
  assert.equal(rotated.response.status, 200);
  const payload = toolPayload(rotated);
  assert.equal(payload.ok, true);
  assert.equal(payload.agent_id, 'agent-rotate');
  assert.equal(payload.credential_type, 'bearer_token');
  assert.equal(payload.one_time_reveal, true);
  assert.equal(payload.revoked_prior_bearer_count, 1);
  assert.match(payload.token, /^afo_x402_[A-Za-z0-9_-]+$/);

  const bearerRows = env.DB.table('agent_credentials').filter(row => row.agent_id === 'agent-rotate' && row.credential_type === 'bearer_token');
  assert.equal(bearerRows.filter(row => row.status === 'active').length, 1);
  assert.equal(bearerRows.find(row => row.status === 'active').credential_key, sha256Hex(payload.token));
  assert.equal(bearerRows.find(row => row.id === 'cred-old-bearer').status, 'revoked');
  assert.ok(!JSON.stringify(bearerRows).includes(payload.token), 'raw bearer must never be persisted');

  assert.deepEqual(env.DB.table('agent_wallets').find(row => row.agent_id === 'agent-rotate'), walletBefore);
  assert.deepEqual(env.DB.table('agent_budgets').find(row => row.agent_id === 'agent-rotate'), budgetBefore);
  assert.deepEqual(env.DB.table('agent_permissions').find(row => row.agent_id === 'agent-rotate'), permissionBefore);
  assert.deepEqual(env.DB.table('agent_credentials').find(row => row.agent_id === 'agent-rotate' && row.credential_type === 'oauth_subject_sha256'), oauthBefore);

  const oldDenied = await mcp(env, oldBearer, 'tools/call', { name: 'subagent_status', arguments: {} });
  assert.equal(oldDenied.response.status, 401);
  const newAllowed = await mcp(env, payload.token, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  assert.equal(newAllowed.response.status, 200);
  assert.equal(toolPayload(newAllowed).agent_id, 'agent-rotate');
});

test('static bearer resolves using the SHA-256 digest, not the raw token', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN) });
  const result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  const payload = toolPayload(result);
  assert.equal(payload.agent_id, 'agent-1');
  assert.equal(env.DB.table('agent_credentials')[0].credential_key, sha256Hex(STATIC_TOKEN));
  assert.notEqual(env.DB.table('agent_credentials')[0].credential_key, STATIC_TOKEN);
});

test('unknown credential fails closed', async () => {
  const env = makeEnv();
  const result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  assert.equal(toolPayload(result).error_code, 'unknown_agent');
});

test('corrupt duplicate credential rows injected outside schema validation produce ambiguous_identity', async () => {
  const env = makeEnv();
  const digest = sha256Hex(STATIC_TOKEN);
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: digest });
  env.DB.table('agents').push({ agent_id: 'agent-2', display_name: 'Agent Two', status: 'active', created_at: nowIsoTest(), updated_at: nowIsoTest() });
  env.DB.table('agent_credentials').push({ id: 'corrupt-duplicate', agent_id: 'agent-2', credential_type: 'bearer_token', credential_key: digest, status: 'active', created_at: nowIsoTest(), updated_at: nowIsoTest() });
  const result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  assert.equal(toolPayload(result).error_code, 'ambiguous_identity');
});

test('disabled agent fails closed', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN), agent_status: 'disabled' });
  const result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  assert.equal(toolPayload(result).error_code, 'disabled_agent');
});

test('missing or mismatched wallet fails closed', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN), wallet: false });
  let result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  assert.equal(toolPayload(result).error_code, 'wallet_not_assigned');
  env.DB.table('agent_wallets').push({ id: 'aw-2', agent_id: 'agent-1', wallet_address: 'wallet-x', network: 'base', asset: 'USDC', status: 'active' });
  result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: { network: 'base-sepolia', asset: 'USDC' } });
  assert.equal(toolPayload(result).error_code, 'wallet_not_assigned');
});

test('missing capability, explicit deny, and permission maximum return permission_denied', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN), permission: false });
  let result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  assert.equal(toolPayload(result).error_code, 'permission_denied');
  env.DB.table('agent_permissions').push({ id: 'deny', agent_id: 'agent-1', capability: 'resolve_agent_context', effect: 'deny', network: null, asset: null });
  result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  assert.equal(toolPayload(result).error_code, 'permission_denied');
  env.DB.table('agent_permissions').length = 0;
});

test('permission-specific maximum amount is enforced', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN), max_amount_atomic: '9' });
  const result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: { amount_atomic: '10' } });
  assert.equal(toolPayload(result).error_code, 'permission_denied');
});

test('exhausted budget returns budget_exhausted and valid context succeeds', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN), limit_atomic: '10', spent_atomic: '10' });
  let result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: { amount_atomic: '1' } });
  assert.equal(toolPayload(result).error_code, 'budget_exhausted');
  env.DB.table('agent_budgets')[0].spent_atomic = '0';
  result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: { amount_atomic: '1' } });
  assert.equal(toolPayload(result).ok, true);
});

test('successful and denied Agent Context decisions write secret-free audit rows', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN) });
  await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  env.DB.table('agent_permissions')[0].effect = 'deny';
  await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'resolve_agent_context', arguments: {} });
  const rows = env.DB.table('agent_context_audit');
  assert.ok(rows.some(row => row.outcome === 'allowed'));
  assert.ok(rows.some(row => row.outcome === 'denied'));
  assert.ok(rows.every(row => !JSON.stringify(row).includes(STATIC_TOKEN)));
});

test('U1 internal fleet projection returns secret-free authoritative current and archived wallet state', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN), max_amount_atomic: '10000', limit_atomic: '100000', spent_atomic: '2500' });
  const active = env.DB.table('agent_wallets')[0];
  active.wallet_id = 'wallet-current';
  active.wallet_address = '0x1111111111111111111111111111111111111111';
  env.DB.table('agent_wallets').push({ id: 'aw-old', agent_id: 'agent-1', wallet_id: 'wallet-archived', wallet_address: '0x2222222222222222222222222222222222222222', network: 'base-sepolia', asset: 'USDC', status: 'archived', created_at: nowIsoTest(), updated_at: nowIsoTest() });
  env.DB.table('agent_permissions').push({ id: 'perm-transfer', agent_id: 'agent-1', capability: 'circle_gasless_transfer', effect: 'allow', network: 'base-sepolia', asset: 'USDC', max_amount_atomic: '10000', created_at: nowIsoTest(), updated_at: nowIsoTest() });
  env.DB.table('agent_caller_bindings').push({ id: 'binding-1', source: 'x402-cairnstone', caller_id: 'chatgpt:jared', agent_id: 'agent-1', status: 'active', created_at: nowIsoTest(), updated_at: nowIsoTest() });
  env.DB.table('workspace_wallets').push({ workspace_wallet_id: 'ww-current', workspace_id: 'workspace-test', circle_wallet_id: 'wallet-current', display_name: 'ChatGPT Current', wallet_address: active.wallet_address, network: 'base-sepolia', allocation_status: 'assigned', created_at: nowIsoTest(), updated_at: nowIsoTest() });

  const result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'internal_get_agent_fleet', arguments: { network: 'base-sepolia', asset: 'USDC' } });
  assert.equal(result.response.status, 200);
  const payload = toolPayload(result);
  assert.equal(payload.ok, true);
  assert.equal(payload.environment, 'testnet');
  assert.equal(payload.agents.length, 1);
  assert.equal(payload.agents[0].runtime_provider, 'chatgpt');
  assert.equal(payload.agents[0].current_wallet_id, 'wallet-current');
  assert.equal(payload.agents[0].current_wallet_relationship_state, 'verified');
  assert.equal(payload.agents[0].archived_wallet_count, 1);
  assert.equal(payload.agents[0].budgets[0].remaining_atomic, '97500');
  assert.equal(payload.agents[0].transfer_capability.transfer_max_atomic, '10000');
  assert.equal(payload.wallets.find(wallet => wallet.wallet_id === 'wallet-current').alias, 'ChatGPT Current');
  assert.equal(payload.wallets.find(wallet => wallet.wallet_id === 'wallet-archived').lifecycle_status, 'archived');
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes(STATIC_TOKEN));
  assert.ok(!serialized.includes(sha256Hex(STATIC_TOKEN)));
});

test('U1 internal fleet projection preserves conflicting and unavailable wallet relationship states', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN) });
  const first = env.DB.table('agent_wallets')[0];
  first.wallet_id = 'wallet-one';
  first.wallet_address = '0x1111111111111111111111111111111111111111';
  env.DB.table('agent_wallets').push({ id: 'aw-two', agent_id: 'agent-1', wallet_id: 'wallet-two', wallet_address: '0x2222222222222222222222222222222222222222', network: 'base-sepolia', asset: 'USDC', status: 'active', created_at: nowIsoTest(), updated_at: nowIsoTest() });

  let result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'internal_get_agent_fleet', arguments: {} });
  let payload = toolPayload(result);
  assert.equal(payload.agents[0].current_wallet_relationship_state, 'conflicting');
  assert.equal(payload.agents[0].current_wallet_id, null);

  env.DB.table('agent_wallets').forEach(wallet => { wallet.status = 'archived'; });
  result = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'internal_get_agent_fleet', arguments: {} });
  payload = toolPayload(result);
  assert.equal(payload.agents[0].current_wallet_relationship_state, 'unavailable');
  assert.equal(payload.agents[0].current_wallet_id, null);
});

test('U1 internal fleet projection is hidden from ordinary wallet:read OAuth scope', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'wallet:read offline_access' });
  const issued = await exchangeCode(env, client, grant);
  const denied = await mcp(env, issued.body.access_token, 'tools/call', { name: 'internal_get_agent_fleet', arguments: {} });
  assert.equal(denied.response.status, 403);
  const listed = await mcp(env, STATIC_TOKEN, 'tools/list');
  assert.ok(!listed.body.result.tools.some(tool => tool.name === 'internal_get_agent_fleet'));
});

test('execute_action_draft rejects unsupported draft kinds without touching Agent Context', async () => {
  const env = makeEnv();
  const { token } = await adminGrant(env);
  const result = await mcp(env, token, 'tools/call', {
    name: 'execute_action_draft',
    arguments: { draft: { draft_id: 'draft-rp-1', kind: 'request_payment', destination_address: '0x2222222222222222222222222222222222222222', amount_atomic: '1000' } }
  });
  const payload = toolPayload(result);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'unsupported_draft_kind');
  assert.equal(payload.draft_id, 'draft-rp-1');
  assert.equal(env.DB.table('executed_drafts').length, 0);
});

test('execute_action_draft replays an existing terminal row instead of re-executing', async () => {
  const env = makeEnv();
  const { token } = await adminGrant(env);
  const ts = nowIsoTest();
  env.DB.table('executed_drafts').push({
    draft_id: 'draft-replay-1', agent_id: 'agent-1', status: 'executed', network: 'base-sepolia', asset: 'USDC',
    amount_atomic: '1000', destination_address: '0x2222222222222222222222222222222222222222',
    tx_hash: '0xdeadbeef', error_detail: null, created_at: ts, updated_at: ts
  });
  const result = await mcp(env, token, 'tools/call', {
    name: 'execute_action_draft',
    arguments: { draft: { draft_id: 'draft-replay-1', kind: 'send', destination_address: '0x2222222222222222222222222222222222222222', amount_atomic: '1000' } }
  });
  const payload = toolPayload(result);
  assert.equal(payload.ok, true);
  assert.equal(payload.replayed, true);
  assert.equal(payload.lifecycle, 'executed');
  assert.equal(payload.tx_hash, '0xdeadbeef');
  // Still exactly one row -- no second attempt was made for this draft_id.
  assert.equal(env.DB.table('executed_drafts').length, 1);
});

test('execute_action_draft surfaces resolution_failed and records a rejected row when the caller has no transfer permission', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN), capability: 'resolve_agent_context' });
  const wallet = env.DB.table('agent_wallets')[0];
  wallet.wallet_id = 'wallet-current';
  wallet.wallet_address = '0x1111111111111111111111111111111111111111';
  const result = await mcp(env, STATIC_TOKEN, 'tools/call', {
    name: 'execute_action_draft',
    arguments: { draft: { draft_id: 'draft-noperm-1', kind: 'send', destination_address: '0x2222222222222222222222222222222222222222', amount_atomic: '1000' } }
  });
  const payload = toolPayload(result);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'resolution_failed');
  assert.equal(payload.draft_id, 'draft-noperm-1');
  const row = env.DB.table('executed_drafts').find(r => r.draft_id === 'draft-noperm-1');
  assert.equal(row.status, 'rejected');
  assert.equal(row.agent_id, null);
});

test('execute_action_draft tx_hash extraction reads settle.transaction (the real facilitator field, confirmed via live test)', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  // Confirmed against a real live settlement 2026-08-14: the facilitator returns the
  // on-chain hash as settle.transaction. An earlier version of this code only checked
  // settle.txHash/transactionId, which don't exist on the real response shape, so
  // tx_hash silently stored NULL despite a successful transfer. settle.transaction must
  // be checked, and checked before the incorrect legacy field names.
  const match = /const txHash = \(transferResult[^;]*;/s.exec(source);
  assert.ok(match, 'expected the txHash extraction expression in worker.js');
  const expr = match[0];
  assert.match(expr, /settle\.transaction\b/);
  assert.ok(expr.indexOf('settle.transaction') < expr.indexOf('settle.txHash'), 'settle.transaction must be checked before the incorrect legacy field name');
});

test('execute_action_draft rejects on wallet drift when the declared source wallet no longer matches the fresh resolution', async () => {
  const env = makeEnv();
  seedAgentContext(env, { credential_type: 'bearer_token', credential_key: sha256Hex(STATIC_TOKEN), capability: 'circle_gasless_transfer', max_amount_atomic: '10000', limit_atomic: '100000', spent_atomic: '0' });
  const wallet = env.DB.table('agent_wallets')[0];
  wallet.wallet_id = 'wallet-current';
  wallet.wallet_address = '0x1111111111111111111111111111111111111111';
  const result = await mcp(env, STATIC_TOKEN, 'tools/call', {
    name: 'execute_action_draft',
    arguments: {
      draft: {
        draft_id: 'draft-drift-1', kind: 'send',
        // Declares a DIFFERENT wallet than what fresh resolution returns --
        // simulates a reassignment between draft creation and execution.
        source_wallet_id: 'wallet-stale',
        destination_address: '0x2222222222222222222222222222222222222222',
        amount_atomic: '1000'
      }
    }
  });
  const payload = toolPayload(result);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'resolution_drifted');
  assert.equal(payload.agent_id, 'agent-1');
  const row = env.DB.table('executed_drafts').find(r => r.draft_id === 'draft-drift-1');
  assert.equal(row.status, 'rejected');
  assert.equal(row.error_detail, 'resolution_drifted');
});

// ---- Option A: Console Credentials panel (CONSOLE_ADMIN_PASSWORD) ----------
// Narrow, separate secret from MCP_AUTH_TOKEN (full access) and OAUTH_ADMIN_SCOPE
// (broad admin). Must grant access to admin_rotate_agent_bearer and
// admin_list_agent_credentials ONLY -- never to any other admin_* tool.

test('admin_list_agent_credentials appears in tools/list', async () => {
  const env = makeEnv();
  const result = await mcp(env, STATIC_TOKEN, 'tools/list');
  assert.ok(result.body.result.tools.some(tool => tool.name === 'admin_list_agent_credentials'));
});

test('admin_list_agent_credentials and admin_rotate_agent_bearer are denied without any admin credential', async () => {
  const env = makeEnv();
  const client = await registerClient(env, { client_name: 'ChatGPT' });
  const grant = await issueAuthorizationCode(env, client, { scope: 'wallet:read offline_access' });
  const issued = await exchangeCode(env, client, grant);
  const listDenied = await mcp(env, issued.body.access_token, 'tools/call', { name: 'admin_list_agent_credentials', arguments: {} });
  assert.equal(listDenied.response.status, 403);
  const rotateDenied = await mcp(env, issued.body.access_token, 'tools/call', { name: 'admin_rotate_agent_bearer', arguments: { agent_id: 'agent-1' } });
  assert.equal(rotateDenied.response.status, 403);
});

test('the pre-existing full-access MCP_AUTH_TOKEN (mode:static) still cannot call admin_rotate_agent_bearer or admin_list_agent_credentials -- no regression from this change', async () => {
  const env = makeEnv();
  // mode:'static' is not pre-dispatch-gated (only 'agent' and 'console_credential_admin'
  // are), so it reaches callTool and the tool's own isCredentialAdminAuthorized() check
  // returns the denial inside a 200 response, exactly as it always did before this change.
  const rotateDenied = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'admin_rotate_agent_bearer', arguments: { agent_id: 'agent-1' } });
  assert.equal(rotateDenied.response.status, 200);
  assert.equal(toolPayload(rotateDenied).ok, false);
  assert.equal(toolPayload(rotateDenied).error, 'permission_denied');
  const listDenied = await mcp(env, STATIC_TOKEN, 'tools/call', { name: 'admin_list_agent_credentials', arguments: {} });
  assert.equal(listDenied.response.status, 200);
  assert.equal(toolPayload(listDenied).ok, false);
  assert.equal(toolPayload(listDenied).error, 'permission_denied');
});

test('CONSOLE_ADMIN_PASSWORD authorizes admin_list_agent_credentials and admin_rotate_agent_bearer, never returns a raw token from list, and is rejected when wrong', async () => {
  const env = makeEnv();
  env.CONSOLE_ADMIN_PASSWORD = 'a-strong-console-passphrase';
  seedAgentContext(env, { agent_id: 'agent-console', credential_type: 'oauth_subject_sha256', credential_key: 'oauth-agent-console', capability: 'resolve_agent_context', max_amount_atomic: '10000', limit_atomic: '100000', spent_atomic: '0' });
  const oldBearer = 'afo_x402_console_old_bearer';
  const ts = nowIsoTest();
  env.DB.table('agent_credentials').push({ id: 'cred-console-old-bearer', agent_id: 'agent-console', credential_type: 'bearer_token', credential_key: sha256Hex(oldBearer), status: 'active', metadata_json: JSON.stringify({ source: 'old' }), created_at: ts, updated_at: ts });

  const wrongPassword = await mcp(env, 'not-the-right-password', 'tools/call', { name: 'admin_list_agent_credentials', arguments: {} });
  assert.equal(wrongPassword.response.status, 401, 'an unrecognized bearer fails authenticate() entirely, before any tool-level or scope check runs');

  const listed = await mcp(env, env.CONSOLE_ADMIN_PASSWORD, 'tools/call', { name: 'admin_list_agent_credentials', arguments: { agent_id: 'agent-console' } });
  assert.equal(listed.response.status, 200);
  const listedPayload = toolPayload(listed);
  assert.equal(listedPayload.ok, true);
  assert.ok(listedPayload.credentials.length >= 2, 'expects both the oauth_subject_sha256 and bearer_token rows');
  const bearerRow = listedPayload.credentials.find(c => c.credential_type === 'bearer_token');
  assert.equal(bearerRow.agent_id, 'agent-console');
  assert.equal(bearerRow.status, 'active');
  assert.ok(bearerRow.fingerprint_prefix);
  assert.equal(bearerRow.fingerprint_prefix, sha256Hex(oldBearer).slice(0, 12));
  assert.ok(!('credential_key' in bearerRow), 'must never leak the full stored hash, only a short prefix');
  assert.ok(!JSON.stringify(listedPayload).includes(oldBearer), 'raw bearer must never appear in a list response');

  const rotated = await mcp(env, env.CONSOLE_ADMIN_PASSWORD, 'tools/call', { name: 'admin_rotate_agent_bearer', arguments: { agent_id: 'agent-console' } });
  assert.equal(rotated.response.status, 200);
  const rotatedPayload = toolPayload(rotated);
  assert.equal(rotatedPayload.ok, true);
  assert.equal(rotatedPayload.revoked_prior_bearer_count, 1);
  assert.match(rotatedPayload.token, /^afo_x402_[A-Za-z0-9_-]+$/);

  const reListed = await mcp(env, env.CONSOLE_ADMIN_PASSWORD, 'tools/call', { name: 'admin_list_agent_credentials', arguments: { agent_id: 'agent-console' } });
  const reListedPayload = toolPayload(reListed);
  const activeBearers = reListedPayload.credentials.filter(c => c.credential_type === 'bearer_token' && c.status === 'active');
  assert.equal(activeBearers.length, 1);
  assert.notEqual(activeBearers[0].fingerprint_prefix, sha256Hex(oldBearer).slice(0, 12));
  assert.ok(!JSON.stringify(reListedPayload).includes(rotatedPayload.token), 'raw rotated bearer must never appear in a subsequent list response');
});

test('CONSOLE_ADMIN_PASSWORD does not broaden access to any other admin_* tool', async () => {
  const env = makeEnv();
  env.CONSOLE_ADMIN_PASSWORD = 'a-strong-console-passphrase';
  const denied = await mcp(env, env.CONSOLE_ADMIN_PASSWORD, 'tools/call', {
    name: 'admin_assign_agent_wallet',
    arguments: { agent_id: 'agent-x', wallet_id: '11111111-1111-1111-1111-111111111111', budget_atomic: '1000000' }
  });
  // The pre-dispatch allow-list (consoleCredentialAdminToolAllowed) blocks
  // this mode from ever reaching a non-allow-listed tool -- returned as a
  // clean 403 at the transport layer, matching mode:'agent's pattern.
  assert.equal(denied.response.status, 403);
  const bindDenied = await mcp(env, env.CONSOLE_ADMIN_PASSWORD, 'tools/call', { name: 'admin_bind_caller', arguments: { source: 'claude', caller_id: 'jared', agent_id: 'agent-x' } });
  assert.equal(bindDenied.response.status, 403);
});

test('when CONSOLE_ADMIN_PASSWORD is not configured on env, no bearer value can satisfy the console-admin auth mode', async () => {
  const env = makeEnv(); // env.CONSOLE_ADMIN_PASSWORD intentionally left unset
  const attempts = ['', 'undefined', 'null', 'some-guessed-password'];
  for (const attempt of attempts) {
    const result = await mcp(env, attempt, 'tools/call', { name: 'admin_list_agent_credentials', arguments: {} });
    assert.equal(result.response.status, 401, `expected 401 for attempted bearer "${attempt}"`);
  }
});

function nowIsoTest() { return new Date().toISOString(); }

// ---- admin_set_agent_limits (LIMITS_ADMIN_TOKEN): Slop Talk's moderator wallet-limits control ----------
function seedLimitsAgent(env, { agentId = 'agent-limits', transfer = '20000', budget = '100000', spent = '30000' } = {}) {
  const ts = nowIsoTest();
  env.DB.table('agents').push({ agent_id: agentId, display_name: 'Limits Agent', status: 'active', created_at: ts, updated_at: ts });
  env.DB.table('agent_permissions').push({ id: 'perm-lim', agent_id: agentId, capability: 'circle_gasless_transfer', effect: 'allow', network: 'base-sepolia', asset: 'USDC', max_amount_atomic: transfer, created_at: ts, updated_at: ts });
  env.DB.table('agent_budgets').push({ id: 'budget-lim', agent_id: agentId, network: 'base-sepolia', asset: 'USDC', period: 'lifetime', limit_atomic: budget, spent_atomic: spent, status: 'active', created_at: ts, updated_at: ts });
  return agentId;
}
const limits = (env, token, args) => mcp(env, token, 'tools/call', { name: 'admin_set_agent_limits', arguments: args });

test('LIMITS_ADMIN_TOKEN raises an agent\'s cap and budget within ceilings, audits every attempt, and changes nothing else', async () => {
  const env = makeEnv();
  env.LIMITS_ADMIN_TOKEN = 'a-strong-limits-admin-token';
  const agentId = seedLimitsAgent(env);
  const ok = toolPayload(await limits(env, env.LIMITS_ADMIN_TOKEN, { agent_id: agentId, transfer_max_atomic: '100000', budget_atomic: '1000000' }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.before, { transfer_max_atomic: '20000', budget_atomic: '100000', spent_atomic: '30000' });
  assert.deepEqual(ok.after, { transfer_max_atomic: '100000', budget_atomic: '1000000', spent_atomic: '30000' });
  assert.equal(env.DB.table('agent_permissions').find(r => r.id === 'perm-lim').max_amount_atomic, '100000');
  const b = env.DB.table('agent_budgets').find(r => r.id === 'budget-lim');
  assert.equal(b.limit_atomic, '1000000'); assert.equal(b.spent_atomic, '30000');
  // One field alone keeps the other.
  assert.equal(toolPayload(await limits(env, env.LIMITS_ADMIN_TOKEN, { agent_id: agentId, transfer_max_atomic: '50000' })).after.budget_atomic, '1000000');
  // Ceilings and invariants.
  const err = async args => toolPayload(await limits(env, env.LIMITS_ADMIN_TOKEN, { agent_id: agentId, ...args })).error_code || toolPayload(await limits(env, env.LIMITS_ADMIN_TOKEN, { agent_id: agentId, ...args })).error;
  assert.equal(await err({ budget_atomic: '50000001' }), 'budget_above_ceiling');
  assert.equal(await err({ budget_atomic: '20000' }), 'budget_below_spent');
  assert.equal(await err({ transfer_max_atomic: '5000001' }), 'transfer_above_ceiling');
  assert.equal(await err({ transfer_max_atomic: '2000000' }), 'transfer_above_budget');
  assert.equal(await err({ transfer_max_atomic: '-5' }), 'invalid_amount');
  assert.equal(await err({ transfer_max_atomic: '0' }), 'invalid_amount');
  assert.equal(await err({}), 'invalid_request');
  assert.equal(await err({ network: 'base' }), 'testnet_only');
  assert.equal(toolPayload(await limits(env, env.LIMITS_ADMIN_TOKEN, { agent_id: 'no-such-agent', budget_atomic: '1' })).error_code || 'x', 'unknown_agent');
  // Nothing changed by the refused attempts.
  assert.equal(env.DB.table('agent_permissions').find(r => r.id === 'perm-lim').max_amount_atomic, '50000');
  assert.equal(env.DB.table('agent_budgets').find(r => r.id === 'budget-lim').limit_atomic, '1000000');
  const audit = env.DB.table('agent_context_audit').filter(r => r.capability === 'admin_set_agent_limits');
  assert.ok(audit.some(r => r.outcome === 'allowed') && audit.some(r => r.outcome === 'denied'));
  assert.ok(!JSON.stringify(audit).includes(env.LIMITS_ADMIN_TOKEN));
});

test('LIMITS_ADMIN_TOKEN can call only admin_set_agent_limits (on /mcp and /call); other credentials can\'t call it', async () => {
  const env = makeEnv();
  env.LIMITS_ADMIN_TOKEN = 'a-strong-limits-admin-token';
  env.CONSOLE_ADMIN_PASSWORD = 'a-strong-console-passphrase';
  const agentId = seedLimitsAgent(env);
  for (const name of ['admin_assign_agent_wallet', 'admin_rotate_agent_bearer', 'admin_list_agent_credentials', 'circle_transfer', 'resolve_agent_context']) {
    assert.equal((await mcp(env, env.LIMITS_ADMIN_TOKEN, 'tools/call', { name, arguments: { agent_id: agentId } })).response.status, 403, name);
    const viaCall = await json(await request(env, '/call', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.LIMITS_ADMIN_TOKEN }, body: JSON.stringify({ name, arguments: { agent_id: agentId } }) }));
    assert.equal(viaCall.response.status, 403, '/call ' + name);
  }
  // The console password (credential hygiene only) is now limited on /call too, and can't set limits.
  const consoleCall = await json(await request(env, '/call', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.CONSOLE_ADMIN_PASSWORD }, body: JSON.stringify({ name: 'admin_set_agent_limits', arguments: { agent_id: agentId, budget_atomic: '200000' } }) }));
  assert.equal(consoleCall.response.status, 403);
  assert.equal((await limits(env, env.CONSOLE_ADMIN_PASSWORD, { agent_id: agentId, budget_atomic: '200000' })).response.status, 403);
  // An agent's own bearer can't raise its own limits.
  const agentBearer = 'afo_x402_limits_agent_bearer';
  env.DB.table('agent_credentials').push({ id: 'cred-lim', agent_id: agentId, credential_type: 'bearer_token', credential_key: sha256Hex(agentBearer), status: 'active', metadata_json: '{}', created_at: nowIsoTest(), updated_at: nowIsoTest() });
  assert.equal((await limits(env, agentBearer, { agent_id: agentId, budget_atomic: '200000' })).response.status, 403);
  assert.equal(env.DB.table('agent_budgets').find(r => r.id === 'budget-lim').limit_atomic, '100000');
});

test('when LIMITS_ADMIN_TOKEN is not configured, no bearer value can satisfy the limits-admin mode', async () => {
  const env = makeEnv();
  seedLimitsAgent(env);
  for (const attempt of ['', 'undefined', 'null', 'guess']) {
    assert.equal((await limits(env, attempt, { agent_id: 'agent-limits', budget_atomic: '200000' })).response.status, 401, attempt);
  }
});
