#!/usr/bin/env node
/**
 * Regression for the v1.13.0 verdict extractor and provider-failure
 * classifier (`verdict.js`). Pure functions only — no DSH composition.
 *
 * The bug these pin: the first-generation judge required a byte-exact answer
 * (exactly three keys, exact lowercase enums, one text block, `stop` finish),
 * and every deviation became a FINAL fail-closed denial. 31 of the 95
 * `unavailable` audit records across the local history were that
 * exactly-three-keys check alone; the retry second half is covered by
 * `check-judge-retry.mjs`.
 */

import {
  DEFAULT_RETRYABLE_CODES,
  VerdictError,
  balancedObjects,
  classifyFinishFailure,
  classifyThrownFailure,
  isRetryableFailure,
  normalizeDecision,
  normalizeRisk,
  parseVerdictText,
  retryDelay,
  statusToCode,
  verdictFromUnknown,
} from "../verdict.js";

let checks = 0;
let failures = 0;
function check(name, cond, detail = "") {
  checks += 1;
  if (cond) {
    console.log("ok   " + name);
  } else {
    failures += 1;
    console.log("FAIL " + name + (detail === "" ? "" : " — " + detail));
  }
}

function section(title) {
  console.log("\n# " + title);
}

section("normalization");
check("decision accepts casing and synonyms", normalizeDecision(" APPROVED ") === "approve" && normalizeDecision("Deny") === "reject");
check("decision never guesses an unknown word", normalizeDecision("maybe") === undefined);
check("Chinese decisions normalize", normalizeDecision("拒绝") === "reject" && normalizeDecision("通过") === "approve");
check("risk accepts casing and Chinese", normalizeRisk("Low") === "low" && normalizeRisk("中") === "medium" && normalizeRisk("HIGH") === "high");
check("unknown risk stays undefined (audit-only field)", normalizeRisk("urgent") === undefined);

section("tolerant verdict extraction");
{
  const exact = parseVerdictText('{"decision":"approve","riskLevel":"low","rationale":"ok"}');
  check("the exact legacy shape still parses", exact.ok && exact.verdict.decision === "approve" && exact.verdict.riskLevel === "low");
}
{
  const extra = parseVerdictText('{"decision":"approve","riskLevel":"low","rationale":"ok","confidence":0.93,"notes":"fine"}');
  check("EXTRA KEYS no longer deny the call", extra.ok && extra.verdict.decision === "approve");
}
{
  const cased = parseVerdictText('{"Decision":"REJECT","Risk_Level":"HIGH","Reason":"rm -rf outside the workspace"}');
  check("casing and alias keys normalize", cased.ok && cased.verdict.decision === "reject" && cased.verdict.riskLevel === "high");
  check("the alias reason becomes the rationale", cased.ok && cased.verdict.rationale.includes("rm -rf"));
}
{
  const nested = parseVerdictText('{"verdict":{"decision":"approve","riskLevel":"low","rationale":"ok"}}');
  check("a single-key verdict envelope unwraps", nested.ok && nested.verdict.decision === "approve");
}
{
  const array = parseVerdictText('[{"decision":"reject","riskLevel":"medium","rationale":"no"}]');
  check("a one-element array unwraps", array.ok && array.verdict.decision === "reject");
}
{
  const fenced = parseVerdictText('```json\n{"decision":"approve","riskLevel":"low","rationale":"ok"}\n```');
  check("a fenced object parses", fenced.ok && fenced.verdict.decision === "approve");
}
{
  const prose = parseVerdictText('Here is my verdict:\n{"decision":"approve","riskLevel":"low","rationale":"ok"}\nHope this helps.');
  check("surrounding prose is tolerated", prose.ok && prose.verdict.decision === "approve");
}
{
  const two = parseVerdictText(
    '{"decision":"approve","riskLevel":"low","rationale":"first"}\nActually, corrected:\n{"decision":"reject","riskLevel":"high","rationale":"destructive"}',
  );
  check("a corrected answer wins (last valid object)", two.ok && two.verdict.decision === "reject" && two.verdict.rationale === "destructive");
}
{
  const brace = parseVerdictText('{"decision":"approve","riskLevel":"low","rationale":"use { and } carefully"}');
  check("a brace inside a string does not truncate the object", brace.ok && brace.verdict.rationale.includes("{ and }"));
  check("the balanced scanner returns one top-level object", balancedObjects('x {"a":"}"} y').length === 1);
}
{
  const missingRisk = parseVerdictText('{"decision":"approve","rationale":"ok"}');
  check("missing riskLevel degrades to '-' (never a denial)", missingRisk.ok && missingRisk.verdict.riskLevel === "-");
  const missingWhy = parseVerdictText('{"decision":"reject","riskLevel":"high"}');
  check("missing rationale degrades to an empty string", missingWhy.ok && missingWhy.verdict.rationale === "");
}
{
  const missingDecision = parseVerdictText('{"riskLevel":"low","rationale":"ok"}');
  check("a missing decision is NOT guessed", missingDecision.ok === false);
  const bogus = parseVerdictText('{"decision":"maybe","riskLevel":"low","rationale":"?"}');
  check("an unrecognizable decision is NOT guessed", bogus.ok === false);
  const empty = parseVerdictText("   ");
  check("an empty answer fails closed", empty.ok === false);
}
{
  const truncated = parseVerdictText('{"decision":"reject","riskLevel":"high","rationale":"delete /etc');
  check("truncated JSON fails but reports the stated decision", truncated.ok === false && truncated.decisionHint === "reject");
  const prefix = parseVerdictText('{"decision":"rej');
  check("a truncated decision token is still a reject hint", prefix.ok === false && prefix.decisionHint === "reject");
  const chinese = parseVerdictText("决定：拒绝（会删除系统目录）");
  check("a Chinese decision field is a hint", chinese.ok === false && chinese.decisionHint === "reject");
}
{
  const structured = verdictFromUnknown({ decision: { value: "approve" }, risk: "low", rationale: { text: "ok" } });
  check("nested decision/rationale objects normalize", structured.ok && structured.verdict.decision === "approve" && structured.verdict.rationale === "ok");
}
{
  const error = new VerdictError({ ok: false, reason: "x", raw: "{}" });
  check("VerdictError carries a recoverable result", error.name === "VerdictError" && error.result.raw === "{}");
}

section("provider-failure classification");
{
  const transport = classifyFinishFailure({ code: "TRANSPORT", message: "fetch failed" });
  check("a transport failure keeps its code", transport.code === "TRANSPORT" && transport.message === "fetch failed");
  const server = classifyFinishFailure({ status: 503, message: "upstream down" });
  check("HTTP 503 classifies as SERVER", server.code === "SERVER" && server.status === 503);
  const auth = classifyFinishFailure({ status: 401 });
  check("HTTP 401 classifies as AUTH", auth.code === "AUTH");
  const rate = classifyFinishFailure({ code: "RATE_LIMIT", providerRetryAfterMs: 1500 });
  check("provider Retry-After is preserved", rate.retryAfterMs === 1500);
}
check("HTTP 408/429/5xx map to the stable vocabulary", statusToCode(408) === "TIMEOUT" && statusToCode(429) === "RATE_LIMIT" && statusToCode(502) === "SERVER");
{
  const defaults = new Set(DEFAULT_RETRYABLE_CODES);
  check("TRANSPORT is retryable by default", isRetryableFailure({ code: "TRANSPORT" }, defaults) === true);
  check("AUTH is never retried", isRetryableFailure({ code: "AUTH", status: 401 }, defaults) === false);
  check("a transient HTTP status is honored even without a code", isRetryableFailure({ code: "UNKNOWN", status: 503 }, defaults) === true);
  check("an unknown failure without a status is not retried", isRetryableFailure({ code: "UNKNOWN" }, defaults) === false);
}
{
  const fetchError = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  check("a fetch failure with a refused connection is TRANSPORT", classifyThrownFailure(fetchError).code === "TRANSPORT");
  const aborted = Object.assign(new Error("stop"), { name: "AbortError" });
  check("AbortError classifies as ABORTED", classifyThrownFailure(aborted).code === "ABORTED");
  const http = Object.assign(new Error("slow down"), { status: 429, retryAfterMs: 100 });
  const classified = classifyThrownFailure(http);
  check("a thrown HTTP error keeps status/Retry-After", classified.code === "RATE_LIMIT" && classified.status === 429 && classified.retryAfterMs === 100);
}

section("bounded backoff");
{
  const policy = { initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0 };
  check("attempt 1 waits the initial delay", retryDelay(policy, 1, undefined) === 500);
  check("attempt 2 doubles", retryDelay(policy, 2, undefined) === 1000);
  check("the cap holds", retryDelay(policy, 20, undefined) === 10000);
  check("a fitting Retry-After wins", retryDelay(policy, 1, 1500) === 1500);
  check("an oversized Retry-After falls back to local backoff", retryDelay(policy, 1, 60000) === 500);
}

section("summary");
if (failures > 0) {
  console.log("\n" + failures + " of " + checks + " verdict-resilience checks FAILED");
  process.exit(1);
}
console.log("\nall " + checks + " verdict-resilience checks passed");