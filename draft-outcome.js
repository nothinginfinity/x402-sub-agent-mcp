// Classify a failed circleGaslessTransfer result for execute_action_draft, so callers (e.g. Slop Talk) can tell
// "nothing was sent" (safe to treat as failed) from "money may have moved" (keep open, check the chain).
//
// Only the facilitator's /settle call can move money. So a failure is "nothing_sent" when:
//  - the transfer was refused before anything was signed (facilitator preflight, agent context, wallet, budget);
//  - /verify failed (/settle is never called after a failed verify);
//  - /settle answered with an explicit success:false, an HTTP status below 500, and no transaction hash.
// Everything else is "settle_uncertain": a network error or 5xx on /settle, a non-JSON reply, or any reply that
// carries a transaction hash (a mined or reverted transaction must be read from the chain, not assumed).

const txOf = s => (s && (s.transaction || s.txHash || s.transactionId)) || null;

export function classifyTransferFailure(r) {
  if (!r || typeof r !== 'object') return { stage: 'unknown', nothing_sent: false, reason: null };
  if (r.settle === undefined && r.verify === undefined) {
    return { stage: 'refused_before_signing', nothing_sent: true, reason: String(r.error_code || r.error || 'refused').slice(0, 200) };
  }
  if (r.settle === undefined) {
    return { stage: 'verify_refused', nothing_sent: true, reason: String((r.verify && (r.verify.invalidReason || r.verify.error)) || r.error || 'verify_failed').slice(0, 200) };
  }
  const s = r.settle && typeof r.settle === 'object' ? r.settle : null;
  const http = Number(r.settle_http);
  if (s && s.success === false && !txOf(s) && http >= 200 && http < 500) {
    return { stage: 'settle_refused', nothing_sent: true, reason: String(s.errorReason || s.error || s.message || 'settle_refused').slice(0, 200) };
  }
  return { stage: 'settle_uncertain', nothing_sent: false, reason: s ? String(s.errorReason || s.error || s.raw || '').slice(0, 200) || null : null };
}

// What to store in executed_drafts.error_detail for a failed draft: the classification plus the facilitator's
// own answers (settle first: it is the step that decides), capped to fit.
export function failureDetail(r, cls) {
  const o = { stage: cls.stage, nothing_sent: cls.nothing_sent, reason: cls.reason };
  if (r && r.settle !== undefined) o.settle = r.settle;
  if (r && r.settle_http !== undefined) o.settle_http = r.settle_http;
  if (r && r.verify !== undefined) o.verify = r.verify;
  if (r && r.error !== undefined) o.error = r.error;
  let s = JSON.stringify(o);
  if (s.length > 1500) s = JSON.stringify({ stage: o.stage, nothing_sent: o.nothing_sent, reason: o.reason, truncated: true });
  return s;
}

// The classification of a stored failed draft (for replays). Rows written before this change hold other text and
// give no classification, so callers keep treating them as uncertain.
export function outcomeFromDetail(detail) {
  try {
    const o = JSON.parse(String(detail || ''));
    if (o && typeof o === 'object' && typeof o.stage === 'string' && typeof o.nothing_sent === 'boolean') {
      return { failure_stage: o.stage, nothing_sent: o.nothing_sent, reason: o.reason || null };
    }
  } catch {}
  return {};
}
