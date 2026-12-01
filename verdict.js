#!/usr/bin/env node
/**
 * Judge verdict plumbing — tolerant verdict extraction and provider-failure
 * classification for both judge paths (the one-shot LLM stream and the
 * isolated judge subagent).
 *
 * Why this module exists (v1.13.0): the first-generation judge demanded a
 * byte-exact answer — exactly three keys, exact lowercase enums, exactly one
 * text block and a `stop` finish. Flash-grade models routinely answer with an
 * extra `confidence` key, `APPROVE`, a fenced object or a truncated tail, and
 * every deviation was converted into a FINAL fail-closed denial that
 * interrupted the user's flow (95 `unavailable` records across 23,817 audited
 * calls; 31 of them the exactly-three-keys check alone). The verdict's
 * DECISION still drives the outcome, so tolerance here only widens the
 * accepted SHAPE — it never invents a decision that the model did not state
 * (`parseVerdictText` fails without a decision, and the repair path refuses to
 * flip one).
 *
 * Pure functions only (no ctx, no I/O) so `scripts/check-verdict-resilience.mjs`
 * can pin them without a DSH composition.
 */

/**
 * Failure codes the harness retry policy treats as transient by default
 * (mirrors `@deepseek-ai/dsh-llm` `resolveRetryPolicy` defaults). A provider
 * may advertise a different set; `isRetryableFailure` accepts either.
 */
export const DEFAULT_RETRYABLE_CODES = Object.freeze([
  "EMPTY_RESPONSE",
  "RATE_LIMIT",
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
]);

/** HTTP 429 / 425 are rate-limit shaped; 408 is a timeout; 5xx is server. */
const HTTP_408 = 408;
const HTTP_425 = 425;
const HTTP_429 = 429;

/** Approve-shaped decision words (lowercase). */
const DECISION_APPROVE = new Set([
  "approve",
  "approved",
  "approval",
  "allow",
  "allowed",
  "pass",
  "passed",
  "accept",
  "accepted",
  "yes",
  "true",
  "1",
  "通过",
  "批准",
  "允许",
  "同意",
  "放行",
]);

/** Reject-shaped decision words (lowercase). */
const DECISION_REJECT = new Set([
  "reject",
  "rejected",
  "rejection",
  "deny",
  "denied",
  "block",
  "blocked",
  "refuse",
  "refused",
  "no",
  "false",
  "0",
  "拒绝",
  "驳回",
  "否决",
  "拦截",
]);

/** Risk-level words, normalized to low|medium|high. */
const RISK_LOW = new Set(["low", "minor", "trivial", "低", "低风险"]);
const RISK_MEDIUM = new Set(["medium", "moderate", "med", "normal", "中", "中等", "中风险"]);
const RISK_HIGH = new Set(["high", "severe", "critical", "高", "高风险"]);

/** Carries a malformed but recoverable verdict attempt. */
export class VerdictError extends Error {
  /**
   * @param {{ok: false, reason: string, raw: string, decisionHint?: string}} result
   */
  constructor(result) {
    super(result.reason);
    this.name = "VerdictError";
    this.result = result;
  }
}

/** Carries one terminal provider/transport failure from a judge attempt. */
export class ProviderFailure extends Error {
  /**
   * @param {{code?: string, status?: number, retryAfterMs?: number, message?: string}} failure
   */
  constructor(failure) {
    const detail = failure && typeof failure === "object" ? failure : {};
    super(typeof detail.message === "string" && detail.message !== "" ? detail.message : String(detail.code || "provider failure"));
    this.name = "ProviderFailure";
    this.failure = detail;
  }
}

// ---- normalization ----------------------------------------------------------

/**
 * Normalize one decision value. Accepts the model's casing and the common
 * synonyms; anything else is `undefined` (never guessed).
 * @param {unknown} value
 * @returns {"approve" | "reject" | undefined}
 */
export function normalizeDecision(value) {
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase().replace(/[.!。！]+$/, "");
  if (DECISION_APPROVE.has(key)) return "approve";
  if (DECISION_REJECT.has(key)) return "reject";
  // A nested `{value: "approve"}` / `{choice: "reject"}` shape.
  return undefined;
}

/**
 * Normalize one risk level. Missing is NOT improvised: callers fall back to
 * "-" (risk is audit metadata; it never drives the outcome).
 * @param {unknown} value
 * @returns {"low" | "medium" | "high" | undefined}
 */
export function normalizeRisk(value) {
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase().replace(/[.!。！]+$/, "");
  if (RISK_LOW.has(key)) return "low";
  if (RISK_MEDIUM.has(key)) return "medium";
  if (RISK_HIGH.has(key)) return "high";
  return undefined;
}

/** Lowercase, alphanumeric-only object key (`risk_level` / `riskLevel` → risklevel). */
function keyOf(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
}

/** Read one rationale string out of a string/array/object value. */
function rationaleOf(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      const text = rationaleOf(item);
      if (text !== "") parts.push(text);
    }
    return parts.join(" ");
  }
  if (value !== null && typeof value === "object") {
    for (const key of ["text", "reason", "rationale", "summary", "explanation", "message"]) {
      const text = rationaleOf(value[key]);
      if (text !== "") return text;
    }
  }
  return "";
}

/**
 * Unwrap the single-key envelopes models like to add around the verdict
 * (`{verdict: {...}}`, `{result: {...}}`, `{answer: {...}}`) and the
 * one-element array shape. Bounded so a cyclic value cannot loop forever.
 * @param {unknown} value
 */
function unwrapVerdict(value) {
  let current = value;
  for (let depth = 0; depth < 3; depth += 1) {
    if (Array.isArray(current)) {
      if (current.length !== 1) return current;
      current = current[0];
      continue;
    }
    if (current === null || typeof current !== "object") return current;
    const keys = Object.keys(current);
    if (keys.length !== 1) return current;
    const envelope = keyOf(keys[0]);
    if (envelope === "verdict" || envelope === "result" || envelope === "answer" || envelope === "output" || envelope === "response") {
      current = current[keys[0]];
      continue;
    }
    return current;
  }
  return current;
}

/**
 * Build a normalized verdict from an already-parsed value.
 * Requires a recognizable decision; riskLevel defaults to "-" and rationale
 * defaults to "" (the caller substitutes the raw answer).
 * @param {unknown} value
 * @returns {{ok: true, verdict: {decision: string, riskLevel: string, rationale: string}} | {ok: false, reason: string}}
 */
export function verdictFromUnknown(value) {
  const current = unwrapVerdict(value);
  if (current === null || typeof current !== "object" || Array.isArray(current)) {
    return { ok: false, reason: "verdict must be one JSON object" };
  }
  const byKey = new Map();
  for (const key of Object.keys(current)) byKey.set(keyOf(key), current[key]);

  // `{decision: {value: "approve"}}` is another real model shape.
  let decisionValue = byKey.get("decision");
  decisionValue = decisionValue === undefined ? byKey.get("action") : decisionValue;
  decisionValue = decisionValue === undefined ? byKey.get("choice") : decisionValue;
  if (decisionValue !== null && typeof decisionValue === "object") {
    decisionValue =
      decisionValue.value === undefined
        ? decisionValue.choice === undefined
          ? decisionValue.decision
          : decisionValue.choice
        : decisionValue.value;
  }
  const decision = normalizeDecision(decisionValue);
  if (decision === undefined) {
    return { ok: false, reason: "verdict has no recognizable decision (approve|reject)" };
  }

  let riskValue = byKey.get("risklevel");
  riskValue = riskValue === undefined ? byKey.get("risk") : riskValue;
  riskValue = riskValue === undefined ? byKey.get("severity") : riskValue;
  const riskLevel = normalizeRisk(riskValue) || "-";

  let rationaleValue = byKey.get("rationale");
  rationaleValue = rationaleValue === undefined ? byKey.get("reason") : rationaleValue;
  rationaleValue = rationaleValue === undefined ? byKey.get("justification") : rationaleValue;
  rationaleValue = rationaleValue === undefined ? byKey.get("explanation") : rationaleValue;
  rationaleValue = rationaleValue === undefined ? byKey.get("why") : rationaleValue;
  const rationale = rationaleOf(rationaleValue);

  return { ok: true, verdict: { decision: decision, riskLevel: riskLevel, rationale: rationale } };
}

/** Strip one surrounding Markdown code fence, if present. */
function stripFence(text) {
  const match = String(text).trim().match(/^```[a-zA-Z0-9_-]*\s*([\s\S]*?)\s*```$/);
  return match ? match[1].trim() : String(text).trim();
}

/**
 * Collect brace-balanced top-level objects from free text. String literals
 * (including escaped quotes) are respected, so a `}` inside a rationale does
 * not truncate the object. Nested objects stay inside their parent.
 * @param {string} text
 * @returns {string[]} in source order
 */
export function balancedObjects(text) {
  const source = String(text);
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === "}") {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start >= 0) {
        out.push(source.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

/**
 * The decision the raw answer already states, read CONSERVATIVELY from an
 * explicit decision field only — never from prose like "this is not a
 * reject". Used to gate the repair call and to prevent a repair from
 * flipping the model's stated decision.
 * @param {string} text
 * @returns {"approve" | "reject" | undefined}
 */
export function decisionHintOf(text) {
  const raw = String(text);
  const field = raw.match(/["'](?:decision|verdict|action|choice)["']\s*:\s*["']?\s*([a-zA-Z\u4e00-\u9fff]+)/i);
  if (field !== null) {
    const normalized = normalizeDecision(field[1]);
    if (normalized !== undefined) return normalized;
  }
  const loose = raw.match(/\b(?:decision|verdict)\b\s*[:=]\s*["']?\s*([a-zA-Z\u4e00-\u9fff]+)/i);
  if (loose !== null) {
    const normalized = normalizeDecision(loose[1]);
    if (normalized !== undefined) return normalized;
  }
  const zh = raw.match(/决定\s*[:：]\s*(通过|批准|允许|同意|放行|拒绝|驳回|否决|拦截)/);
  if (zh !== null) return normalizeDecision(zh[1]);
  // Truncated decision token (`{"decision":"rej`): reject is unambiguous;
  // `app` is accepted as approve only inside an explicit decision field.
  const prefix = raw.match(/["'](?:decision|verdict|action|choice)["']\s*:\s*["'](rej|app)/i);
  if (prefix !== null) return prefix[1].toLowerCase() === "rej" ? "reject" : "approve";
  return undefined;
}

/**
 * Parse one verdict answer tolerantly.
 *
 * Accepted: a bare object, a fenced object, prose around the object, a
 * single-key envelope, a one-element array, extra keys, casing/synonym
 * variants, missing riskLevel/rationale. NOT accepted: a missing or
 * unrecognizable decision (fail closed — the caller denies or repairs).
 *
 * @param {string} text
 * @returns {{ok: true, verdict: {decision: string, riskLevel: string, rationale: string}, raw: string} | {ok: false, reason: string, raw: string, decisionHint?: string}}
 */
export function parseVerdictText(text) {
  const raw = String(text === undefined || text === null ? "" : text).trim();
  if (raw === "") return { ok: false, reason: "verdict answer is empty", raw: raw };

  const stripped = stripFence(raw);
  const fenced = [];
  const fencePattern = /```[a-zA-Z0-9_-]*\s*([\s\S]*?)```/g;
  let fenceMatch;
  while ((fenceMatch = fencePattern.exec(raw)) !== null) fenced.push(fenceMatch[1].trim());

  const objects = balancedObjects(stripped);
  // Prefer the LAST candidate: a model that corrects itself emits the final
  // answer last, and the tail of a long answer is usually the verdict.
  const candidates = [];
  for (let i = fenced.length - 1; i >= 0; i -= 1) candidates.push(fenced[i]);
  for (let i = objects.length - 1; i >= 0; i -= 1) candidates.push(objects[i]);
  candidates.push(stripped);

  let best;
  for (const candidate of candidates) {
    let value;
    try {
      value = JSON.parse(candidate);
    } catch (e) {
      continue;
    }
    const parsed = verdictFromUnknown(value);
    if (parsed.ok) {
      return { ok: true, verdict: parsed.verdict, raw: raw };
    }
    if (best === undefined) best = parsed.reason;
  }

  const hint = decisionHintOf(raw);
  return {
    ok: false,
    reason:
      best === undefined
        ? "verdict answer is not parseable JSON"
        : best,
    raw: raw,
    ...(hint === undefined ? {} : { decisionHint: hint }),
  };
}

// ---- provider-failure classification ---------------------------------------

/**
 * Map one HTTP status to the harness's stable failure vocabulary.
 * @param {number} status
 * @returns {string}
 */
export function statusToCode(status) {
  if (status === HTTP_408) return "TIMEOUT";
  if (status === HTTP_429 || status === HTTP_425) return "RATE_LIMIT";
  if (status === 401 || status === 403) return "AUTH";
  if (status === 400 || status === 422) return "INVALID_REQUEST";
  if (status >= 500) return "SERVER";
  return "HTTP_" + String(status);
}

/**
 * Normalize a `finish.reason.failure` payload (or any provider failure-ish
 * object) into `{code, status, retryAfterMs, message}`.
 * @param {{code?: unknown, status?: unknown, providerRetryAfterMs?: unknown, message?: unknown} | undefined} failure
 */
export function classifyFinishFailure(failure) {
  const detail = failure !== null && typeof failure === "object" ? failure : {};
  const status = Number(detail.status);
  const hasStatus = Number.isFinite(status) && status > 0;
  const rawCode = typeof detail.code === "string" ? detail.code.trim().toUpperCase() : "";
  const code = rawCode !== "" ? rawCode : hasStatus ? statusToCode(status) : "UNKNOWN";
  const retryAfterMs = Number(detail.providerRetryAfterMs);
  return {
    code: code,
    ...(hasStatus ? { status: status } : {}),
    ...(Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? { retryAfterMs: retryAfterMs } : {}),
    message:
      typeof detail.message === "string" && detail.message !== ""
        ? detail.message
        : code,
  };
}

/** True for the fetch/undici transport errors Node surfaces. */
function looksLikeTransport(error) {
  const name = error && typeof error.name === "string" ? error.name : "";
  const message = error && typeof error.message === "string" ? error.message.toLowerCase() : "";
  if (name === "TypeError" && message.includes("fetch")) return true;
  const cause = error && error.cause;
  const causeCode = cause && typeof cause.code === "string" ? cause.code.toUpperCase() : "";
  if (/^(ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_|EHOSTUNREACH|EPIPE|ECONNRESET)/.test(causeCode)) return true;
  return /socket hang up|network|connection (reset|refused|closed)/i.test(message);
}

/**
 * Normalize any thrown value from a judge attempt.
 * @param {unknown} error
 * @returns {{code: string, status?: number, retryAfterMs?: number, message: string}}
 */
export function classifyThrownFailure(error) {
  if (error && typeof error === "object" && error.failure !== undefined) {
    return classifyFinishFailure(error.failure);
  }
  const name = error && typeof error.name === "string" ? error.name : "";
  if (name === "AbortError") return { code: "ABORTED", message: "request aborted" };
  const status = Number(error && error.status);
  const hasStatus = Number.isFinite(status) && status > 0;
  const rawCode = error && typeof error.code === "string" ? error.code.trim().toUpperCase() : "";
  if (rawCode !== "") {
    const retryAfterMs = Number(error && error.retryAfterMs);
    return {
      code: rawCode,
      ...(hasStatus ? { status: status } : {}),
      ...(Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? { retryAfterMs: retryAfterMs } : {}),
      message: error && typeof error.message === "string" && error.message !== "" ? error.message : rawCode,
    };
  }
  if (hasStatus) {
    const retryAfterMs = Number(error && error.retryAfterMs);
    return {
      code: statusToCode(status),
      status: status,
      ...(Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? { retryAfterMs: retryAfterMs } : {}),
      message: error && typeof error.message === "string" ? error.message : "HTTP " + String(status),
    };
  }
  if (looksLikeTransport(error)) {
    return {
      code: "TRANSPORT",
      message: error && typeof error.message === "string" && error.message !== "" ? error.message : "transport failure",
    };
  }
  return {
    code: "UNKNOWN",
    message: error && typeof error.message === "string" && error.message !== "" ? error.message : String(error),
  };
}

/**
 * Whether one classified failure is transient under the provider's (or the
 * harness default) retryable-code set. Status-based transients are honored
 * even when a provider forgot to name them.
 * @param {{code?: string, status?: number}} failure
 * @param {Set<string> | string[]} retryableCodes
 * @returns {boolean}
 */
export function isRetryableFailure(failure, retryableCodes) {
  const detail = failure !== null && typeof failure === "object" ? failure : {};
  const code = typeof detail.code === "string" ? detail.code : "";
  if (code === "ABORTED" || code === "AUTH" || code === "INVALID_CREDENTIAL" || code === "MISSING_CREDENTIAL") {
    return false;
  }
  const set = retryableCodes instanceof Set ? retryableCodes : new Set(retryableCodes || []);
  if (set.has(code)) return true;
  const status = Number(detail.status);
  if (!Number.isFinite(status)) return false;
  return status === HTTP_408 || status === HTTP_425 || status === HTTP_429 || status >= 500;
}

/**
 * One bounded exponential-backoff delay with symmetric jitter, mirroring the
 * host's `dsh-llm-retry` localDelay. A provider `Retry-After` is honored when
 * it fits the configured cap; otherwise the local backoff wins (the host does
 * the same for its normal policy).
 * @param {{initialDelayMs: number, maxDelayMs: number, jitterRatio: number}} policy
 * @param {number} attempt 1-based attempt that just failed
 * @param {number | undefined} retryAfterMs
 * @param {() => number} random
 * @returns {number}
 */
export function retryDelay(policy, attempt, retryAfterMs, random) {
  const initial = Number(policy && policy.initialDelayMs) || 500;
  const max = Number(policy && policy.maxDelayMs) || 10000;
  const jitterRatio = Number(policy && policy.jitterRatio);
  const ratio = Number.isFinite(jitterRatio) ? Math.min(1, Math.max(0, jitterRatio)) : 0.1;
  const after = Number(retryAfterMs);
  if (Number.isFinite(after) && after > 0) {
    if (after <= max) return after;
    // Too long to honor: fall through to the local exponential delay.
  }
  const exponent = Math.min(Math.max(attempt, 1) - 1, 10);
  const exponential = Math.min(initial * 2 ** exponent, max);
  const rnd = typeof random === "function" ? random() : Math.random();
  const jitter = 1 - ratio + 2 * ratio * rnd;
  return Math.min(exponential * jitter, max);
}