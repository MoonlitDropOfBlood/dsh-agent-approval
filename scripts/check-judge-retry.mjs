#!/usr/bin/env node
/**
 * Regression for the v1.13.0 judge retry loop and tolerant verdict handling,
 * driving the SHIPPED service methods (`_reviewWithLlm`, `_reviewWithJev`)
 * against a mock ctx and a scripted LLM stream.
 *
 * Why a harness: the failures this pins are timing/sequence bugs (retry the
 * transient failure, do NOT re-roll a malformed reject, honor cancellation,
 * bound the attempt by the budget) — a static check would only prove a copy
 * of the logic.
 */

import { AgentApprovalService } from "../index.js";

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

// ---- mock world -------------------------------------------------------------

const SESSION = { id: "session-retry-test", header: { cwd: "C:/workspace" }, snapshotEvents: () => [] };

function baseRecord() {
  return {
    at: new Date().toISOString(),
    toolName: "bash",
    reason: "(per-call review)",
    args: '{"command":"echo hi"}',
    durationMs: 0,
    childSessionId: "",
    mode: "review",
  };
}

function makeExec(signal) {
  return { name: "bash", arguments: { command: "echo hi" }, signal: signal };
}

function makeService(llm, options = {}) {
  const records = [];
  const inst = Object.create(AgentApprovalService.prototype);
  inst.ctx = {
    get: (name) => (name === "llm" ? llm : undefined),
    // The Jev path still races the total budget; a never-settling promise is
    // enough because the scripted request settles first.
    timeout: () => new Promise(() => {}),
  };
  inst._model = { provider: "test-provider", model: "test-model" };
  inst._judgeMode = "llm";
  inst._reviewBackend = "llm";
  inst._timeoutMs = options.timeoutMs === undefined ? 5000 : options.timeoutMs;
  inst._trusted = new Map();
  inst._reviewDenied = new Map();
  inst._jev = { apiKey: "", endpoint: "http://jev.local/v1/systemone", model: "jev-latest", confidence: 0.5 };
  inst._record = (session, entry) => records.push(entry);
  inst._recentUserContext = () => ({ first: "run the tests", recent: [] });
  inst._reviewEffectiveCode = async () => ({ text: "(none)", note: "" });
  inst._reviewStateOf = () => ({
    workspace: "C:/workspace",
    tool: "bash",
    statedReason: "",
    toolArguments: '{"command":"echo hi"}',
    firstUserMessage: "run the tests",
    recentUserMessages: [],
    toolDescription: "Run a shell command",
    toolParameters: "{}",
  });
  return { inst, records };
}

function makeLlm(scripts) {
  const calls = [];
  return {
    calls,
    providerRetryPolicy: () => ({
      mode: "normal",
      maxRetries: 2,
      retryableCodes: ["TRANSPORT", "TIMEOUT", "RATE_LIMIT", "SERVER", "EMPTY_RESPONSE"],
      backoff: { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 },
    }),
    stream(options) {
      const index = calls.length;
      calls.push(options);
      const script = scripts[Math.min(index, scripts.length - 1)];
      return script(options);
    },
  };
}

// ---- scripted streams -------------------------------------------------------

function textStream(text, finish = { kind: "stop" }) {
  return async function* () {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: text };
    yield { type: "block-end", index: 0, block: { type: "text", text: text } };
    yield { type: "finish", reason: finish };
  };
}

function errorStream(failure) {
  return async function* () {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "finish", reason: { kind: "error", failure: failure } };
  };
}

function toolCallStream(json) {
  return async function* () {
    yield { type: "block-start", index: 0, blockType: "tool-call" };
    yield { type: "tool-call-delta", index: 0, id: "call-1", name: "structured_output", argumentsDelta: json };
    yield {
      type: "block-end",
      index: 0,
      block: { type: "tool-call", id: "call-1", name: "structured_output", arguments: json },
    };
    yield { type: "finish", reason: { kind: "tool-calls" } };
  };
}

function doubleTextStream(first, second) {
  return async function* () {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: first };
    yield { type: "block-end", index: 0, block: { type: "text", text: first } };
    yield { type: "block-start", index: 1, blockType: "text" };
    yield { type: "text-delta", index: 1, text: second };
    yield { type: "block-end", index: 1, block: { type: "text", text: second } };
    yield { type: "finish", reason: { kind: "stop" } };
  };
}

function hangingStream() {
  return async function* (options) {
    await new Promise((resolve) => {
      if (options.signal !== undefined && options.signal.aborted) {
        resolve();
        return;
      }
      if (options.signal !== undefined) options.signal.addEventListener("abort", resolve, { once: true });
    });
    const error = new Error("aborted by the attempt timeout");
    error.name = "AbortError";
    throw error;
  };
}

const VALID = '{"decision":"approve","riskLevel":"low","rationale":"echo is safe"}';

// ---- cases ------------------------------------------------------------------

async function run(name, scripts, options, verify) {
  const llm = makeLlm(scripts);
  const { inst, records } = makeService(llm, options || {});
  const result = await inst._reviewWithLlm(SESSION, makeExec(options && options.signal), '{"command":"echo hi"}', baseRecord(), "trust-key", undefined);
  try {
    verify({ result, records, llm, inst });
  } catch (e) {
    check(name + " — assertion threw", false, e && e.message);
  }
}

section("transient provider failures");
await run(
  "one TRANSPORT failure is retried and the second answer approves",
  [errorStream({ code: "TRANSPORT", message: "fetch failed" }), textStream(VALID)],
  {},
  ({ result, records, llm }) => {
    check("the call is allowed", result === undefined);
    check("exactly two streams were attempted", llm.calls.length === 2, "calls=" + llm.calls.length);
    check("a single audit row is written", records.length === 1, "records=" + records.length);
    check("the row says attempt 2", records[0] && /\[attempt 2\]/.test(records[0].rationale));
  },
);

await run(
  "a non-retryable AUTH failure is denied without a retry",
  [errorStream({ code: "AUTH", status: 401, message: "bad key" })],
  {},
  ({ result, records, llm }) => {
    check("the call is denied", result !== undefined && result.kind === "deny");
    check("no retry happened", llm.calls.length === 1, "calls=" + llm.calls.length);
    check("the audit names AUTH", records[0] && records[0].rationale.includes("AUTH"));
  },
);

await run(
  "a RATE_LIMIT failure is retried",
  [errorStream({ code: "RATE_LIMIT", status: 429, providerRetryAfterMs: 1 }), textStream(VALID)],
  {},
  ({ result, llm }) => {
    check("the retried call is allowed", result === undefined);
    check("two attempts ran", llm.calls.length === 2);
  },
);

section("verdict shape tolerance");
await run(
  "extra keys are accepted without a repair call",
  [textStream('{"decision":"APPROVE","riskLevel":"Low","rationale":"ok","confidence":0.9}')],
  {},
  ({ result, records, llm }) => {
    check("the call is allowed", result === undefined);
    check("no second call was needed", llm.calls.length === 1);
    check("the audit row is allowed-once with low risk", records[0] && records[0].outcome === "allowed-once" && records[0].riskLevel === "low");
  },
);

await run(
  "a tool-call answer is parsed as a verdict",
  [toolCallStream(VALID)],
  {},
  ({ result, llm }) => {
    check("the tool-call answer is allowed", result === undefined);
    check("one attempt was enough", llm.calls.length === 1);
  },
);

await run(
  "two text blocks (preamble + JSON) are tolerated",
  [doubleTextStream("Let me evaluate this call.", VALID)],
  {},
  ({ result }) => {
    check("the second text block supplies the verdict", result === undefined);
  },
);

await run(
  "a complete verdict under a max-tokens finish is accepted",
  [textStream(VALID, { kind: "max-tokens" })],
  {},
  ({ result, llm }) => {
    check("the truncated-tail finish still approves", result === undefined);
    check("no retry was needed", llm.calls.length === 1);
  },
);

await run(
  "a stream that ends without a finish is retried as TRANSPORT",
  [
    async function* () {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: VALID };
    },
    textStream(VALID),
  ],
  {},
  ({ result, llm }) => {
    check("the second attempt approves", result === undefined);
    check("the truncation was retried", llm.calls.length === 2);
  },
);

await run(
  "a thrown fetch failure is retried as TRANSPORT",
  [
    async function* () {
      throw new TypeError("fetch failed");
    },
    textStream(VALID),
  ],
  {},
  ({ result, llm }) => {
    check("the thrown transport error was retried", result === undefined && llm.calls.length === 2);
  },
);

section("malformed answers: repair, never re-roll");
await run(
  "a truncated reject is repaired into the same reject",
  [
    textStream('{"decision":"reject","riskLevel":"high","rationale":"delete /etc'),
    textStream('{"decision":"reject","riskLevel":"high","rationale":"it deletes system files"}'),
  ],
  {},
  ({ result, records, llm }) => {
    check("the call stays denied", result !== undefined && result.kind === "deny");
    check("one main call + one repair call ran", llm.calls.length === 2, "calls=" + llm.calls.length);
    check("the repair prompt carries the previous answer", /Previous answer:/.test(llm.calls[1].messages[0].content[0].text));
    check("the audit row is a rejection", records[0] && records[0].outcome === "rejected");
  },
);

await run(
  "a repair that contradicts the stated reject is refused",
  [
    textStream('{"decision":"reject","riskLevel":"high","rationale":"delete /etc'),
    textStream('{"decision":"approve","riskLevel":"low","rationale":"looks fine"}'),
  ],
  {},
  ({ result, records, llm }) => {
    check("the contradictory repair does not approve", result !== undefined && result.kind === "deny");
    check("exactly two calls ran", llm.calls.length === 2);
    check("the audit stays unavailable", records[0] && records[0].outcome === "unavailable");
    check("the audit names the contradiction", records[0] && records[0].rationale.includes("contradict"));
  },
);

await run(
  "a malformed answer with no stated decision is denied without a repair",
  [textStream("I am not able to return a verdict.")],
  {},
  ({ result, llm }) => {
    check("the call is denied", result !== undefined && result.kind === "deny");
    check("no repair call was attempted", llm.calls.length === 1, "calls=" + llm.calls.length);
  },
);

section("cancellation and the budget");
{
  const controller = new AbortController();
  controller.abort();
  await run(
    "a cancelled request never calls the judge",
    [textStream(VALID)],
    { signal: controller.signal },
    ({ result, llm }) => {
      check("the result is cancel", result !== undefined && result.kind === "cancel");
      check("zero judge calls ran", llm.calls.length === 0, "calls=" + llm.calls.length);
    },
  );
}

{
  // Cancellation while the loop waits out a retry backoff must stop
  // immediately, not after the delay (the request is already gone).
  const controller = new AbortController();
  const calls = [];
  const slowBackoffLlm = {
    calls,
    providerRetryPolicy: () => ({
      mode: "normal",
      maxRetries: 2,
      retryableCodes: ["TRANSPORT"],
      backoff: { initialDelayMs: 5000, maxDelayMs: 5000, jitterRatio: 0 },
    }),
    stream(options) {
      calls.push(options);
      return errorStream({ code: "TRANSPORT", message: "fetch failed" })(options);
    },
  };
  const { inst } = makeService(slowBackoffLlm, { timeoutMs: 30000 });
  const exec = makeExec(controller.signal);
  const started = Date.now();
  const pending = inst._reviewWithLlm(SESSION, exec, '{"command":"echo hi"}', baseRecord(), "trust-key", undefined);
  setTimeout(() => controller.abort(), 50);
  const result = await pending;
  check("cancellation during backoff maps to cancel", result !== undefined && result.kind === "cancel");
  check("cancellation during backoff is not delayed by the 5s backoff", Date.now() - started < 2000);
}

{
  const started = Date.now();
  await run("a hanging attempt is bounded and denied", [hangingStream()], { timeoutMs: 1200 }, ({ result, records }) => {
    check("the hanging call is denied", result !== undefined && result.kind === "deny");
    check("the audit row reports a timeout", records[0] && /timed out/i.test(records[0].rationale));
    check("the call took less than the full default budget", Date.now() - started < 5000);
  });
}

section("Jev HTTP retry");
{
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  const jevBody = JSON.stringify({
    model: "jev-1.13.0",
    answers: {
      decision: { choice: "approve", confidence: 0.92, probabilities: { approve: 0.92, reject: 0.08 } },
      riskLevel: { choice: "low", confidence: 0.9, probabilities: { low: 0.9, medium: 0.07, high: 0.03 } },
      concreteRisk: { noul: 0.08 },
    },
  });
  globalThis.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return {
        ok: false,
        status: 503,
        headers: { get: () => null },
        text: async () => "upstream unavailable",
      };
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => JSON.parse(jevBody) };
  };
  try {
    const llm = makeLlm([textStream(VALID)]);
    const { inst, records } = makeService(llm);
    inst._jev = { apiKey: "test-key", endpoint: "http://jev.local/v1/systemone", model: "jev-latest", confidence: 0.5 };
    const result = await inst._reviewWithJev(SESSION, makeExec(undefined), '{"command":"echo hi"}', baseRecord(), "trust-key", undefined);
    check("a 503 is retried and the second Jev answer allows", result === undefined);
    check("exactly two POSTs ran", fetchCalls === 2, "fetchCalls=" + fetchCalls);
    check("the audit row is allowed-once", records[0] && records[0].outcome === "allowed-once");
  } finally {
    globalThis.fetch = realFetch;
  }
}

{
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: false, status: 401, headers: { get: () => null }, text: async () => "unauthorized" };
  };
  try {
    const llm = makeLlm([textStream(VALID)]);
    const { inst, records } = makeService(llm);
    inst._jev = { apiKey: "test-key", endpoint: "http://jev.local/v1/systemone", model: "jev-latest", confidence: 0.5 };
    const result = await inst._reviewWithJev(SESSION, makeExec(undefined), '{"command":"echo hi"}', baseRecord(), "trust-key", undefined);
    check("a 401 is denied", result !== undefined && result.kind === "deny");
    check("a 401 is not retried", fetchCalls === 1, "fetchCalls=" + fetchCalls);
    check("the audit names HTTP 401", records[0] && records[0].rationale.includes("401"));
  } finally {
    globalThis.fetch = realFetch;
  }
}

section("escalation judge (自动审批 path)");
{
  const llm = makeLlm([errorStream({ code: "TRANSPORT", message: "fetch failed" }), textStream(VALID)]);
  const { inst, records } = makeService(llm);
  const req = {
    toolName: "bash",
    callId: "call-1",
    reason: "need write",
    signal: new AbortController().signal,
    agent: { session: SESSION },
  };
  const result = await inst._judgeWithLlmStream(
    SESSION,
    req,
    '{"command":"echo hi"}',
    { at: new Date().toISOString(), toolName: "bash", reason: "need write", args: '{"command":"echo hi"}', durationMs: 0, childSessionId: "" },
    "trust-key",
  );
  check("an escalation retries a transient failure and allows", result === "allowed-once");
  check("the escalation judge made two attempts", llm.calls.length === 2);
  check("the escalation audit row is allowed-once", records[0] && records[0].outcome === "allowed-once");
}
{
  const llm = makeLlm([textStream("I cannot answer with JSON.")]);
  const { inst, records } = makeService(llm);
  const req = {
    toolName: "bash",
    callId: "call-2",
    reason: "need write",
    signal: new AbortController().signal,
    agent: { session: SESSION },
  };
  const result = await inst._judgeWithLlmStream(
    SESSION,
    req,
    '{"command":"echo hi"}',
    { at: new Date().toISOString(), toolName: "bash", reason: "need write", args: '{"command":"echo hi"}', durationMs: 0, childSessionId: "" },
    "trust-key",
  );
  check("a malformed escalation with no decision stays unavailable", result === "unavailable");
  check("no repair was attempted without a stated decision", llm.calls.length === 1);
  check("the escalation audit row is unavailable", records[0] && records[0].outcome === "unavailable");
}
{
  const controller = new AbortController();
  controller.abort();
  const llm = makeLlm([textStream(VALID)]);
  const { inst } = makeService(llm);
  const req = {
    toolName: "bash",
    callId: "call-3",
    reason: "need write",
    signal: controller.signal,
    agent: { session: SESSION },
  };
  const result = await inst._judgeWithLlmStream(
    SESSION,
    req,
    '{"command":"echo hi"}',
    { at: new Date().toISOString(), toolName: "bash", reason: "need write", args: '{"command":"echo hi"}', durationMs: 0, childSessionId: "" },
    "trust-key",
  );
  check("a cancelled escalation is cancelled", result === "cancelled");
  check("a cancelled escalation never calls the judge", llm.calls.length === 0);
}

section("summary");
if (failures > 0) {
  console.log("\n" + failures + " of " + checks + " judge-retry checks FAILED");
  process.exit(1);
}
console.log("\nall " + checks + " judge-retry checks passed");