import assert from "node:assert/strict";
import { test, mock } from "node:test";

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";
// Don't wait between multi-bubble sends in the tests.
process.env.WA_BUBBLE_DELAY_MS = "0";

// processNextBatch() wiring: which guard runs when, what a retry keeps, and
// where the turn's reservation ends up. Every collaborator is faked; the
// database is an in-memory fake that honors the filters, so a status guard or
// a workspace scope that is wrong makes the write miss, as it would for real.

type Row = Record<string, unknown>;

// ── in-memory tables ─────────────────────────────────────────────────────────

const tables: Record<string, Row[]> = {};
/** Every UPDATE that matched a row, per table: { patch, rows }. */
const updates: Array<{ table: string; patch: Row; matched: number }> = [];
const calls: string[] = [];
/** Return an error for an UPDATE of `table` whose patch passes the test. */
let failUpdate: (table: string, patch: Row) => boolean = () => false;

function get(row: Row, path: string): unknown {
  return path.split(".").reduce<unknown>(
    (v, key) => (v && typeof v === "object" ? (v as Row)[key] : undefined),
    row,
  );
}

function contains(value: unknown, subset: Row): boolean {
  const obj = (value ?? {}) as Row;
  return Object.entries(subset).every(([k, v]) => obj[k] === v);
}

function query(table: string, mode: "select" | "update" | "delete", patch?: Row) {
  const filters: Array<(r: Row) => boolean> = [];
  let limit = Infinity;
  const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
  const run = () => {
    if (mode === "update") {
      if (failUpdate(table, patch!)) return { data: null, error: { message: "update failed" } };
      const hit = rows();
      hit.forEach((r) => Object.assign(r, structuredClone(patch)));
      updates.push({ table, patch: structuredClone(patch!), matched: hit.length });
      return { data: hit.map((r) => ({ id: r.id })), error: null };
    }
    if (mode === "delete") {
      const hit = new Set(rows());
      tables[table] = (tables[table] ?? []).filter((r) => !hit.has(r));
      return { data: null, error: null };
    }
    return { data: rows().slice(0, limit), error: null };
  };
  const b: any = {
    select: () => b,
    eq: (c: string, v: unknown) => (filters.push((r) => get(r, c) === v), b),
    is: (c: string, v: unknown) => (filters.push((r) => (get(r, c) ?? null) === v), b),
    gt: (c: string, v: string) => (filters.push((r) => String(get(r, c)) > v), b),
    lt: (c: string, v: string) => (filters.push((r) => String(get(r, c)) < v), b),
    lte: (c: string, v: string) => (filters.push((r) => String(get(r, c)) <= v), b),
    contains: (c: string, v: Row) => (filters.push((r) => contains(get(r, c), v)), b),
    not: (c: string, op: string, v: string) => {
      assert.equal(op, "cs", "the fake only knows not.cs");
      filters.push((r) => !contains(get(r, c), JSON.parse(v)));
      return b;
    },
    order: () => b,
    limit: (n: number) => ((limit = n), b),
    single: async () => {
      const r = rows();
      return r.length === 1
        ? { data: r[0], error: null }
        : { data: null, error: { message: `expected 1 row, got ${r.length}` } };
    },
    maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
    then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
      try {
        resolve(run());
      } catch (e) {
        reject?.(e);
      }
    },
  };
  return b;
}

let upsertRpc: (args: Row) => { data: unknown; error: unknown } = () => ({
  data: "batch_new",
  error: null,
});
const rpcCalls: Array<{ fn: string; args: unknown }> = [];

const fakeSvc = {
  rpc: async (fn: string, args: Row) => {
    calls.push(`rpc:${fn}`);
    rpcCalls.push({ fn, args });
    if (fn === "claim_next_batch") {
      const b = tables.message_batches?.find((r) => r.id === "batch_1");
      return { data: b ? [structuredClone(b)] : [], error: null };
    }
    if (fn === "cancel_batch") {
      const b = tables.message_batches?.find((r) => r.id === args.p_batch_id);
      if (b && b.status === "processing") b.status = "cancelled";
      return { data: null, error: null };
    }
    if (fn === "upsert_batch_and_link_message") return upsertRpc(args);
    return { data: null, error: null };
  },
  from: (table: string) => ({
    select: () => query(table, "select"),
    update: (patch: Row) => {
      if (table === "message_batches" && !patch.status && (patch.meta as Row | undefined)?.pending_reply) {
        calls.push("checkpoint:pending_reply");
      }
      if (table === "message_batches" && !patch.status && (patch.meta as Row | undefined)?.jev_verdict) {
        calls.push("checkpoint:jev_verdict");
      }
      return query(table, "update", patch);
    },
    delete: () => query(table, "delete"),
    insert: (row: Row) => {
      const stored = { id: `${table}_${(tables[table] ?? []).length + 1}`, ...structuredClone(row) };
      (tables[table] ??= []).push(stored);
      const done = { data: stored, error: null };
      return {
        select: () => ({ single: async () => done }),
        then: (resolve: (v: unknown) => void) => resolve({ error: null }),
      };
    },
  }),
};
mock.module("@supabase/supabase-js", { exports: { createClient: () => fakeSvc } });

// ── collaborators ────────────────────────────────────────────────────────────

let decideResult: Row | Error = {
  decision: "respond",
  reason: "normal",
  availableTools: [],
  reservationId: "res_1",
};
const decideArgs: Row[] = [];
const transitions: Array<{ to: string; trigger: unknown }> = [];
/** Set to make applyTransition throw this error. */
let transitionError: Error | null = null;
/** How many of the next applyTransition calls fail with transitionError. */
let transitionFailures = Number.POSITIVE_INFINITY;
mock.module("./decision-engine.ts", {
  exports: {
    decide: async (opts: Row) => {
      decideArgs.push(opts);
      calls.push("decide");
      if (decideResult instanceof Error) throw decideResult;
      return decideResult;
    },
    applyTransition: async (_conv: string, to: string, opts: Row = {}) => {
      calls.push("transition");
      if (transitionError && transitionFailures > 0) {
        transitionFailures--;
        throw transitionError;
      }
      transitions.push({ to, trigger: opts.trigger });
    },
  },
});

let costPolicy: Row | Error = { policy: "allow", reason: "within_budget" };
mock.module("./cost-enforcer.ts", {
  exports: {
    enforceCostPolicy: async () => {
      calls.push("enforceCostPolicy");
      if (costPolicy instanceof Error) throw costPolicy;
      return costPolicy;
    },
    buildCostAwareSystemPrompt: async (_ws: string, prompt: string, policy: string) =>
      policy === "degrade" ? { systemPrompt: prompt, model: "openai/gpt-4o-mini" } : { systemPrompt: prompt },
  },
});

const usageRecords: Row[] = [];
let rateAllowed = true;
mock.module("./cost-tracker.ts", {
  exports: {
    recordLlmUsage: async (opts: Row) => {
      calls.push("recordLlmUsage");
      usageRecords.push(opts);
    },
    checkRateLimits: async () => ({ allowed: rateAllowed }),
  },
});

let whatsappSettings: Row | null = { provider: "ycloud", config: {} };
mock.module("./whatsapp-provider.ts", {
  exports: {
    loadWhatsAppSettings: async () => {
      calls.push("loadWhatsAppSettings");
      return whatsappSettings;
    },
    WHATSAPP_NOT_CONNECTED: "WHATSAPP_NOT_CONNECTED",
  },
});

let jevVerdict = { suppressReply: false, ownsStage: false };
mock.module("@/features/jev-judge/apply.ts", {
  exports: {
    applyJevToBatch: async (
      _sb: unknown,
      _input: unknown,
      hooks: { onVerdict?: (v: unknown) => Promise<void> } = {},
    ) => {
      calls.push("jev");
      await hooks.onVerdict?.(jevVerdict);
      calls.push("jev:side_effects");
      return jevVerdict;
    },
  },
});

let modelPolicy = (model: string) => model;
const modelPolicyArgs: unknown[][] = [];
mock.module("./model-policy.ts", {
  exports: {
    enforceModelPolicy: async (_sb: unknown, ws: string, model: string, source: string) => {
      modelPolicyArgs.push([ws, model, source]);
      return modelPolicy(model);
    },
  },
});

/** ok "running": the tool started and was still running when the turn ended. */
type Execution = {
  name: string;
  sensitivity: string;
  ok: boolean | null | "running";
  output?: unknown;
};
const generateArgs: Row[] = [];
/** Tools that actually ran (their start hook let them). */
const toolsRun: string[] = [];
/** The model's turn: the tools it runs, then its text — or a throw. */
let generated: {
  text: string;
  tools?: Execution[];
  throwAfterTools?: Error;
  toolResults?: Array<{ toolName: string; output: unknown }>;
} = {
  text: "¡Hola!",
};
type Hooks = {
  onToolStart?: (s: Row) => Promise<void>;
  onToolExecuted?: (e: Row) => Promise<void>;
};
mock.module("./openrouter.ts", {
  exports: {
    generateWithTools: async (opts: Row & Hooks) => {
      calls.push("generate");
      generateArgs.push(opts);
      // Like the registry: start hook (a throw stops the tool and the turn),
      // the tool, then its outcome.
      let n = 0;
      for (const tool of generated.tools ?? []) {
        const callId = `call_${++n}`;
        await opts.onToolStart?.({ callId, name: tool.name, sensitivity: tool.sensitivity });
        toolsRun.push(tool.name);
        if (tool.ok === "running") continue;
        await opts.onToolExecuted?.({
          callId,
          name: tool.name,
          sensitivity: tool.sensitivity,
          ok: tool.ok,
          ...(tool.output !== undefined ? { output: tool.output } : {}),
        });
      }
      if (generated.throwAfterTools) throw generated.throwAfterTools;
      return {
        text: generated.text,
        inputTokens: 120,
        outputTokens: 30,
        toolCallsExecuted: generated.tools?.length ?? 0,
        toolResults: generated.toolResults ?? [],
      };
    },
    getWorkspaceModel: async () => "openai/gpt-4.1",
  },
});

let dispatchError: Error | null = null;
let dispatchResult: Row = { ok: true };
/** Per-call override: (args, zero-based call index) → the result for that send. */
let dispatchResultFor: ((opts: Row, index: number) => Row) | null = null;
const dispatchArgs: Row[] = [];
mock.module("./dispatch.ts", {
  exports: {
    dispatchText: async (opts: Row) => {
      const index = dispatchArgs.length;
      calls.push("dispatch");
      dispatchArgs.push(opts);
      if (dispatchError) throw dispatchError;
      return dispatchResultFor ? dispatchResultFor(opts, index) : dispatchResult;
    },
    dispatchTemplate: async () => ({ ok: true }),
  },
});

let kbError: Error | null = null;
mock.module("./kb-service.ts", {
  exports: {
    searchKb: async () => {
      calls.push("searchKb");
      if (kbError) throw kbError;
      return [];
    },
    formatKbContext: () => "",
    listKbSourceLinks: async () => [],
    formatKbReferenceLinks: () => "",
  },
});
mock.module("./prompt-resolver.ts", { exports: { resolveSystemPrompt: async () => null } });
mock.module("./prompt-builder.ts", { exports: { buildSystemPrompt: () => "SYSTEM PROMPT" } });
mock.module("@/features/agents/services/active-agent.ts", { exports: { getActiveAgent: async () => null } });
mock.module("@/features/agents/services/auto-tagging.ts", { exports: { maybeAutoProcess: async () => undefined } });
mock.module("./business-info.ts", {
  exports: {
    getBusinessInfo: async () => null,
    buildBusinessInfoContext: () => "",
    buildNowContext: () => "",
  },
});
const historyArgs: Row[] = [];
mock.module("./conversation-history.ts", {
  exports: {
    getConversationHistory: async (_conv: string, opts: Row) => {
      historyArgs.push(opts);
      return [];
    },
  },
});
mock.module("./setter.ts", { exports: { getSetterConfig: async () => null, evaluateLead: async () => null } });
mock.module("./hubspot-client.ts", { exports: { createHubSpotDeal: async () => null } });
mock.module("./crm-sync.ts", { exports: { crmStatus: async () => "inactive" } });
mock.module("./highlevel-client.ts", {
  exports: {
    syncContactToHL: async () => undefined,
    createHLOpportunity: async () => undefined,
    hlConfiguredTimeZone: async () => null,
  },
});

const { processNextBatch, upsertBatch, reconcileOrphanedMessages, hasTimeToClaim, splitIntoBubbles } =
  await import("./buffer.ts");

// ── fixtures ─────────────────────────────────────────────────────────────────

function batchRow(): Row {
  return tables.message_batches.find((r) => r.id === "batch_1")!;
}
function batchUpdates(): Row[] {
  return updates.filter((u) => u.table === "message_batches" && u.matched > 0).map((u) => u.patch);
}
function notes(): Row[] {
  return (tables.messages ?? []).filter((m) => m.type === "system" && (m.meta as Row)?.internal);
}

function reset(meta: Row = {}) {
  for (const key of Object.keys(tables)) delete tables[key];
  tables.message_batches = [
    { id: "batch_1", workspace_id: "ws_1", conversation_id: "conv_1", status: "processing", meta },
    // Another workspace's batch with the same conversation id: scoping must skip it.
    { id: "batch_1", workspace_id: "ws_other", conversation_id: "conv_1", status: "processing", meta: {} },
  ];
  tables.conversations = [
    {
      id: "conv_1",
      workspace_id: "ws_1",
      contact_id: "contact_1",
      ai_enabled: true,
      summary: null,
      state: "ai_active",
    },
  ];
  tables.messages = [
    {
      id: "m1",
      workspace_id: "ws_1",
      conversation_id: "conv_1",
      batch_id: "batch_1",
      direction: "in",
      type: "text",
      body: "hola",
      meta: {},
      created_at: "2026-09-26T12:00:05Z",
    },
  ];
  tables.events = [];
  updates.length = 0;
  calls.length = 0;
  decideArgs.length = 0;
  usageRecords.length = 0;
  generateArgs.length = 0;
  historyArgs.length = 0;
  decideResult = { decision: "respond", reason: "normal", availableTools: [], reservationId: "res_1" };
  costPolicy = { policy: "allow", reason: "within_budget" };
  whatsappSettings = { provider: "ycloud", config: {} };
  jevVerdict = { suppressReply: false, ownsStage: false };
  modelPolicy = (model: string) => model;
  modelPolicyArgs.length = 0;
  dispatchError = null;
  dispatchResult = { ok: true };
  dispatchResultFor = null;
  dispatchArgs.length = 0;
  generated = { text: "¡Hola!" };
  toolsRun.length = 0;
  kbError = null;
  transitions.length = 0;
  transitionError = null;
  transitionFailures = Number.POSITIVE_INFINITY;
  rpcCalls.length = 0;
  rateAllowed = true;
  failUpdate = () => false;
  upsertRpc = () => ({ data: "batch_new", error: null });
}

// ── the turn ─────────────────────────────────────────────────────────────────

test("the turn's reservation reaches recordLlmUsage, so the turn counts once", async () => {
  reset();
  const result = await processNextBatch();
  assert.deepEqual(result, { processed: true, conversationId: "conv_1", batchId: "batch_1" });
  assert.equal(usageRecords.length, 1);
  assert.equal(usageRecords[0].reservationId, "res_1");
  assert.equal(usageRecords[0].promptTokens, 120);
  assert.equal(batchRow().status, "processed");
  const other = tables.message_batches.find((r) => r.workspace_id === "ws_other")!;
  assert.equal(other.status, "processing", "another workspace's batch is never touched");
});

test("order: decide → Jev → WhatsApp provider → budget → KB search → model", async () => {
  reset();
  await processNextBatch();
  const order = ["decide", "jev", "loadWhatsAppSettings", "enforceCostPolicy", "searchKb", "generate"];
  const positions = order.map((c) => calls.indexOf(c));
  assert.ok(positions.every((p) => p >= 0), calls.join(" → "));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, calls.join(" → "));
});

test("the history stops at this batch's last message", async () => {
  reset();
  await processNextBatch();
  assert.equal(historyArgs[0].until, "2026-09-26T12:00:05Z");
  assert.equal(historyArgs[0].workspaceId, "ws_1");
  assert.equal(historyArgs[0].excludeBatchId, "batch_1");
});

test("on a cut day Jev still runs (it can hand off to a person), but not the KB or the model", async () => {
  reset();
  costPolicy = { policy: "cut", reason: "daily_hard_limit" };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.ok(calls.includes("jev"));
  for (const skipped of ["searchKb", "generate", "dispatch"]) {
    assert.ok(!calls.includes(skipped), `${skipped} must not run on cut`);
  }
  assert.equal(batchRow().status, "processed");
});

test("a reply Jev suppresses is processed even without a WhatsApp provider", async () => {
  reset();
  jevVerdict = { suppressReply: true, ownsStage: false };
  whatsappSettings = null;
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.equal(batchRow().status, "processed");
  assert.ok(!calls.includes("enforceCostPolicy"));
});

test("Jev's verdict is saved on the batch before its side effects run", async () => {
  reset();
  await processNextBatch();
  const saved = calls.indexOf("checkpoint:jev_verdict");
  const sideEffects = calls.indexOf("jev:side_effects");
  assert.ok(saved >= 0 && saved < sideEffects, calls.join(" → "));
});

test("a retry reuses the Jev verdict of its first attempt instead of judging again", async () => {
  reset({ retry_count: 1, jev_verdict: { suppressReply: false, ownsStage: true } });
  await processNextBatch();
  assert.ok(!calls.includes("jev"));
  assert.ok(calls.includes("generate"));
});

test("a budget read error retries the batch — it is not marked processed — keeping the reservation and the Jev verdict", async () => {
  reset();
  costPolicy = new Error("sum_daily_llm_tokens failed: timeout");
  const result = await processNextBatch();
  assert.equal(result.processed, false);
  assert.notEqual(batchRow().status, "processed");
  assert.ok(!calls.includes("generate"));
  const retry = batchUpdates().at(-1)!;
  assert.equal(retry.status, "buffering");
  const meta = retry.meta as Row;
  assert.equal(meta.retry_count, 1);
  assert.equal(meta.llm_reservation_id, "res_1");
  assert.deepEqual(meta.jev_verdict, { suppressReply: false, ownsStage: false });
  // Its reply is half-decided: new messages must open their own batch.
  assert.equal(meta.isolated, true);
});

test("a batch re-queued before any checkpoint stays open to new messages", async () => {
  reset();
  decideResult = new Error("decide failed");
  await processNextBatch();
  const retry = batchUpdates().at(-1)!;
  assert.equal(retry.status, "buffering");
  assert.equal((retry.meta as Row).isolated, undefined);
});

test("once the reply exists, a later failure keeps the reply and drops the spent reservation", async () => {
  reset();
  dispatchError = new Error("provider down");
  const result = await processNextBatch();
  assert.equal(result.processed, false);
  assert.equal(usageRecords[0].reservationId, "res_1");
  const meta = batchUpdates().at(-1)!.meta as Row;
  // Reusing res_1 would overwrite the tokens this attempt already spent.
  assert.equal("llm_reservation_id" in meta, false);
  assert.equal(meta.pending_reply, "¡Hola!");
  assert.equal(meta.isolated, true);
});

test("the spent reservation is dropped from the saved checkpoint right after recording usage", async () => {
  reset();
  await processNextBatch();
  const recordedAt = calls.indexOf("recordLlmUsage");
  const firstWithoutReservation = updates.findIndex(
    (u) =>
      u.table === "message_batches" &&
      !u.patch.status &&
      (u.patch.meta as Row).jev_verdict &&
      !("llm_reservation_id" in (u.patch.meta as Row)) &&
      !(u.patch.meta as Row).pending_reply,
  );
  assert.ok(recordedAt >= 0);
  assert.ok(firstWithoutReservation >= 0, "a checkpoint without the reservation is saved before the reply");
});

test("a KB search that fails (its embedding timed out) doesn't fail the turn", async () => {
  reset();
  kbError = new Error("The operation was aborted due to timeout");
  const original = console.warn;
  console.warn = () => {};
  try {
    const result = await processNextBatch();
    assert.equal(result.processed, true);
  } finally {
    console.warn = original;
  }
  assert.ok(calls.includes("generate"));
  assert.equal(dispatchArgs.length, 1);
});

test("the model goes through the catalog policy before the call", async () => {
  reset();
  modelPolicy = () => "openai/gpt-4o-mini";
  await processNextBatch();
  assert.deepEqual(modelPolicyArgs[0], ["ws_1", "openai/gpt-4.1", "agent_turn"]);
  assert.equal(generateArgs[0].model, "openai/gpt-4o-mini");
  assert.equal(usageRecords[0].model, "openai/gpt-4o-mini");
});

test("a retry hands its earlier reservation to decide instead of taking a new slot", async () => {
  reset({ retry_count: 1, llm_reservation_id: "res_prev" });
  decideResult = { decision: "respond", reason: "normal", availableTools: [], reservationId: "res_prev" };
  await processNextBatch();
  assert.equal(decideArgs[0].reservationId, "res_prev");
  assert.equal(usageRecords[0].reservationId, "res_prev");
});

test("without a WhatsApp provider the batch retries before the budget, the KB or the model", async () => {
  reset();
  whatsappSettings = null;
  const result = await processNextBatch();
  assert.equal(result.processed, false);
  for (const skipped of ["enforceCostPolicy", "searchKb", "generate"]) {
    assert.ok(!calls.includes(skipped), skipped);
  }
});

test("a degraded budget keeps the full prompt and only switches the model", async () => {
  reset();
  costPolicy = { policy: "degrade", reason: "daily_warn_threshold", fallbackModel: "openai/gpt-4o-mini" };
  await processNextBatch();
  assert.equal(generateArgs[0].systemPrompt, "SYSTEM PROMPT");
  assert.equal(generateArgs[0].model, "openai/gpt-4o-mini");
});

// ── pending reply: a retry re-sends, it never regenerates ─────────────────────

test("a retry with a saved reply only delivers it: no decide, Jev, model or tools", async () => {
  reset({ retry_count: 1, pending_reply: "Tu cita quedó el martes." });
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  for (const skipped of ["decide", "jev", "enforceCostPolicy", "searchKb", "generate"]) {
    assert.ok(!calls.includes(skipped), `${skipped} must not run on a resend`);
  }
  assert.equal(dispatchArgs[0].body, "Tu cita quedó el martes.");
  assert.equal(usageRecords.length, 0);
  assert.equal(batchRow().status, "processed");
});

test("the reply is saved on the batch before it is sent, and the send carries the batch id", async () => {
  reset();
  await processNextBatch();
  const checkpointAt = calls.indexOf("checkpoint:pending_reply");
  const dispatchAt = calls.indexOf("dispatch");
  assert.ok(checkpointAt > 0, calls.join(" → "));
  assert.ok(checkpointAt < dispatchAt, "saved before the send, so a crash can't lose it");
  assert.deepEqual(dispatchArgs[0].meta, { batch_id: "batch_1" });
  assert.equal(dispatchArgs[0].noteWhenBlocked, true);
});

test("a reply an earlier attempt already sent is not sent again", async () => {
  reset({ retry_count: 1, pending_reply: "¡Hola!" });
  tables.messages.push({
    id: "out_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "sent",
    meta: { batch_id: "batch_1" },
  });
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.ok(!calls.includes("dispatch"));
  assert.equal(batchRow().status, "processed");
});

test("a send an earlier attempt left 'queued' is marked unconfirmed, never re-sent", async () => {
  reset({ retry_count: 1, pending_reply: "¡Hola!" });
  const row: Row = {
    id: "out_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "queued",
    meta: { batch_id: "batch_1" },
  };
  tables.messages.push(row);
  await processNextBatch();
  assert.ok(!calls.includes("dispatch"));
  assert.equal(row.status, "failed");
  assert.match(String(row.error_message), /confirmar el envío/);
});

test("any retry checks for an earlier send first, even one whose reply checkpoint was lost", async () => {
  reset({ retry_count: 1 });
  tables.messages.push({
    id: "out_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "sent",
    meta: { batch_id: "batch_1" },
  });
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  for (const skipped of ["decide", "generate", "dispatch"]) {
    assert.ok(!calls.includes(skipped), skipped);
  }
  assert.equal(batchRow().status, "processed");
});

test("a row WhatsApp didn't accept, or the batch's own note, is no earlier send", async () => {
  reset({ retry_count: 1, pending_reply: "¡Hola!" });
  tables.messages.push(
    {
      id: "out_1",
      workspace_id: "ws_1",
      conversation_id: "conv_1",
      direction: "out",
      status: "failed",
      meta: { batch_id: "batch_1", not_accepted: true },
    },
    {
      id: "note_1",
      workspace_id: "ws_1",
      conversation_id: "conv_1",
      direction: "out",
      type: "system",
      status: "sent",
      meta: { internal: true, batch_id: "batch_1", reason: "handoff_failed" },
    },
  );
  await processNextBatch();
  assert.equal(dispatchArgs.length, 1, "the reply is sent again");
});

test("a reply is never sent unless its checkpoint was saved", async () => {
  reset();
  failUpdate = (table, patch) =>
    table === "message_batches" && !patch.status && Boolean((patch.meta as Row)?.pending_reply);
  const original = console.error;
  console.error = () => {};
  try {
    const result = await processNextBatch();
    assert.equal(result.processed, false);
  } finally {
    console.error = original;
  }
  assert.ok(!calls.includes("dispatch"));
});

test("a reply sent on the last attempt whose batch can't be closed is not dead-lettered", async () => {
  reset({ retry_count: 3 });
  failUpdate = (table, patch) => table === "message_batches" && patch.status === "processed";
  const original = console.error;
  console.error = () => {};
  try {
    await processNextBatch();
  } finally {
    console.error = original;
  }
  assert.equal(dispatchArgs.length, 1);
  assert.ok(!rpcCalls.some((c) => c.fn === "cancel_batch"), "no dead letter");
  assert.deepEqual(transitions, []);
  assert.deepEqual(notes(), [], "no 'the AI couldn't answer' note: it did");
  const retry = batchUpdates().at(-1)!;
  assert.equal(retry.status, "buffering");
  assert.equal((retry.meta as Row).retry_count, 3, "closing isn't another failed attempt");

  // The next attempt finds the send and only closes the batch.
  failUpdate = () => false;
  tables.messages.push({
    id: "out_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "sent",
    meta: { batch_id: "batch_1" },
  });
  batchRow().status = "processing";
  calls.length = 0;
  await processNextBatch();
  assert.ok(!calls.includes("dispatch"));
  assert.equal(batchRow().status, "processed");
});

test("an earlier send found on the last attempt is closed, never dead-lettered, even if closing fails", async () => {
  reset({ retry_count: 3, pending_reply: "¡Hola!" });
  tables.messages.push({
    id: "out_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "sent",
    meta: { batch_id: "batch_1" },
  });
  failUpdate = (table, patch) => table === "message_batches" && patch.status === "processed";
  const original = console.error;
  console.error = () => {};
  try {
    await processNextBatch();
  } finally {
    console.error = original;
  }
  assert.ok(!rpcCalls.some((c) => c.fn === "cancel_batch"));
  assert.deepEqual(notes(), []);
  assert.equal(batchUpdates().at(-1)!.status, "buffering");
});

test("a batch that can't be closed after its reply is re-queued with the reply, not re-generated", async () => {
  reset();
  failUpdate = (table, patch) => table === "message_batches" && patch.status === "processed";
  const original = console.error;
  console.error = () => {};
  try {
    const result = await processNextBatch();
    assert.equal(result.processed, false);
  } finally {
    console.error = original;
  }
  const retry = batchUpdates().at(-1)!;
  assert.equal(retry.status, "buffering");
  assert.equal((retry.meta as Row).pending_reply, "¡Hola!");
});

test("a send WhatsApp didn't accept is retried with the same text, without a failed row", async () => {
  reset();
  dispatchResult = { ok: false, retryable: true, errorCode: "SEND_FAILED" };
  const result = await processNextBatch();
  assert.equal(result.processed, false);
  assert.equal(dispatchArgs[0].recordRetryableFailure, false);
  const retry = batchUpdates().at(-1)!;
  assert.equal(retry.status, "buffering");
  assert.equal((retry.meta as Row).pending_reply, "¡Hola!");
});

test("on the last attempt the failure is recorded for the team and the batch closes", async () => {
  reset({ retry_count: 3, pending_reply: "¡Hola!" });
  dispatchResult = { ok: false, retryable: true, errorCode: "SEND_FAILED" };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.equal(dispatchArgs[0].recordRetryableFailure, true);
  assert.equal(batchRow().status, "processed");
});

test("a failure the message may have survived is not retried", async () => {
  reset();
  dispatchResult = { ok: false, retryable: false, errorCode: "SEND_FAILED" };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.equal(batchRow().status, "processed");
});

test("if a person took the conversation during the turn, the reply is not sent", async () => {
  reset();
  tables.conversations[0].state = "human_active";
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.ok(!calls.includes("dispatch"));
  assert.equal(batchRow().status, "processed");
});

// ── write tools: never run twice ──────────────────────────────────────────────

test("a model failure after a write went through hands off instead of re-running it", async () => {
  reset();
  generated = {
    text: "",
    tools: [{ name: "schedule_highlevel", sensitivity: "write", ok: true }],
    throwAfterTools: new Error("provider 500 on step 3"),
  };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "write_tool_unfinished" }]);
  assert.match(String(notes()[0]?.body), /schedule_highlevel/);
  assert.equal(batchRow().status, "processed");
});

test("a reclaimed batch whose write already ran hands off without running the turn", async () => {
  reset({ retry_count: 1, write_tools_ran: [{ name: "schedule_highlevel", ok: true }] });
  await processNextBatch();
  for (const skipped of ["decide", "jev", "generate", "dispatch"]) {
    assert.ok(!calls.includes(skipped), skipped);
  }
  assert.equal(transitions[0]?.trigger, "write_tool_unfinished");
});

test("each write is on record before it runs, then with its outcome", async () => {
  reset();
  generated = {
    text: "Listo",
    tools: [{ name: "schedule_highlevel", sensitivity: "write", ok: true }],
  };
  await processNextBatch();
  const saved = batchUpdates()
    .map((u) => (u.meta as Row | undefined)?.write_tools_ran)
    .filter(Array.isArray);
  assert.deepEqual(saved[0], [{ id: "call_1", name: "schedule_highlevel", ok: null }], "before it ran");
  assert.deepEqual(saved[1], [{ id: "call_1", name: "schedule_highlevel", ok: true }], "after it returned");
});

test("a write whose record can't be saved never runs, and the turn is retried", async () => {
  reset();
  generated = {
    text: "Listo",
    tools: [{ name: "schedule_highlevel", sensitivity: "write", ok: true }],
  };
  failUpdate = (table, patch) =>
    table === "message_batches" && !patch.status && Array.isArray((patch.meta as Row)?.write_tools_ran);
  const original = console.error;
  console.error = () => {};
  try {
    const result = await processNextBatch();
    assert.equal(result.processed, false);
  } finally {
    console.error = original;
  }
  assert.deepEqual(toolsRun, []);
  assert.deepEqual(transitions, [], "nothing was written: no handoff");
  const retry = batchUpdates().at(-1)!;
  assert.equal(retry.status, "buffering");
  assert.equal((retry.meta as Row).write_tools_ran, undefined);
});

test("a write still running when the turn times out counts as done: a person takes over", async () => {
  reset();
  generated = {
    text: "",
    tools: [{ name: "schedule_highlevel", sensitivity: "write", ok: "running" }],
    throwAfterTools: new Error("The operation was aborted due to timeout"),
  };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "write_tool_unfinished" }]);
  assert.equal(batchRow().status, "processed");
});

test("a write the tool reported as failed, or a read, is not counted", async () => {
  reset();
  generated = {
    text: "",
    tools: [
      { name: "check_availability", sensitivity: "read", ok: true },
      { name: "schedule_highlevel", sensitivity: "write", ok: false },
    ],
  };
  const result = await processNextBatch();
  assert.equal(result.processed, false, "nothing was written: the turn is regenerated");
  assert.deepEqual(transitions, []);
  assert.equal(batchUpdates().at(-1)!.status, "buffering");
});

// ── empty replies, the budget cut and dead letters ────────────────────────────

test("an empty reply with no write done is regenerated on retry", async () => {
  reset();
  generated = { text: "  " };
  const result = await processNextBatch();
  assert.equal(result.processed, false);
  assert.ok(!calls.includes("dispatch"));
  assert.equal(batchUpdates().at(-1)!.status, "buffering");
});

test("an empty reply after a write went through hands off instead of running it again", async () => {
  reset();
  generated = { text: "", tools: [{ name: "schedule_highlevel", sensitivity: "write", ok: true }] };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "empty_reply" }]);
  assert.match(String(notes()[0]?.body), /schedule_highlevel/);
  assert.ok(!calls.includes("dispatch"));
  assert.equal(batchRow().status, "processed");
});

test("an empty reply after a write that timed out hands off too (it may have happened)", async () => {
  reset();
  generated = { text: "", tools: [{ name: "schedule_highlevel", sensitivity: "write", ok: null }] };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  // Nothing was sent: the contact gets the generic acknowledgement.
  assert.equal(transitions[0]?.trigger, "tool_unsent:tool_failed");
  const note = notes().find((n) => (n.meta as Row).reason === "write_tool_unfinished");
  assert.match(String(note?.body), /schedule_highlevel/);
  assert.equal(batchRow().status, "processed");
});

test("the budget cut hands off to a person only when the workspace opted in", async () => {
  reset();
  costPolicy = { policy: "cut", reason: "daily_hard_limit" };
  await processNextBatch();
  assert.deepEqual(transitions, []);

  reset();
  costPolicy = { policy: "cut", reason: "daily_hard_limit" };
  whatsappSettings = { provider: "ycloud", config: { cost_cut_handoff: true } };
  await processNextBatch();
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "cost_cut" }]);
});

test("transient failures back off 1, 5 and 15 minutes; deterministic ones 30 s per retry", async () => {
  const waits: number[] = [];
  for (const retry of [0, 1, 2]) {
    reset({ retry_count: retry });
    decideResult = new Error("fetch failed");
    const before = Date.now();
    await processNextBatch();
    const flushAt = Date.parse(String(batchUpdates().at(-1)!.flush_at));
    waits.push(Math.round((flushAt - before) / 60_000));
  }
  assert.deepEqual(waits, [1, 5, 15]);

  reset({ retry_count: 1 });
  whatsappSettings = null;
  const before = Date.now();
  await processNextBatch();
  const flushAt = Date.parse(String(batchUpdates().at(-1)!.flush_at));
  assert.equal(Math.round((flushAt - before) / 1000), 60, "WhatsApp not connected: 30 s × 2");
});

test("a batch's first transient failure is an event right away; later ones and deterministic ones aren't", async () => {
  const retryEvents = () => tables.events.filter((e) => e.type === "batch_retry_transient");
  reset();
  decideResult = new Error("fetch failed");
  await processNextBatch();
  assert.equal(retryEvents().length, 1);
  assert.equal((retryEvents()[0].payload as Row).batch_id, "batch_1");

  reset({ retry_count: 1 });
  decideResult = new Error("fetch failed");
  await processNextBatch();
  assert.equal(retryEvents().length, 0, "only the first");

  reset();
  whatsappSettings = null;
  await processNextBatch();
  assert.equal(retryEvents().length, 0, "not for a deterministic failure");
});

test("a batch reclaimed past its retries is dead-lettered without running the turn", async () => {
  reset({ retry_count: 4, last_error: "stale lease reclaimed by claim_next_batch" });
  const result = await processNextBatch();
  assert.equal(result.processed, false);
  for (const skipped of ["decide", "jev", "generate", "dispatch"]) {
    assert.ok(!calls.includes(skipped), skipped);
  }
  assert.equal(batchRow().status, "cancelled");
  // Through applyTransition, like a keyword handoff: acknowledgement and notification.
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "batch_dead_letter" }]);
  assert.equal((notes()[0]?.meta as Row).reason, "batch_dead_letter");
});

test("a handoff that fails is left visible: an error event and a note in the thread", async () => {
  reset({ retry_count: 3 });
  generated = { text: "" };
  transitionError = new Error("conversations update timed out");
  const original = console.error;
  console.error = () => {};
  try {
    await processNextBatch();
  } finally {
    console.error = original;
  }
  assert.ok(tables.events.some((e) => e.type === "handoff_failed" && e.level === "error"));
  assert.ok(notes().some((n) => (n.meta as Row).reason === "handoff_failed"));
});

test("a conversation a person already has is not a failed handoff", async () => {
  reset({ retry_count: 3 });
  generated = { text: "" };
  transitionError = Object.assign(new Error("Invalid transition: human_active → handoff_pending"), {
    name: "TransitionError",
  });
  const original = console.error;
  console.error = () => {};
  try {
    await processNextBatch();
  } finally {
    console.error = original;
  }
  assert.ok(!tables.events.some((e) => e.type === "handoff_failed"));
});

test("an attempt that runs again doesn't repeat its note", async () => {
  reset({ retry_count: 1, write_tools_ran: [{ name: "schedule_highlevel", ok: true }] });
  tables.messages.push({
    id: "note_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    type: "system",
    status: "sent",
    meta: { internal: true, batch_id: "batch_1", reason: "write_tool_unfinished" },
  });
  await processNextBatch();
  assert.equal(notes().length, 1);
});

test("out of retries, a person takes over and the thread says why", async () => {
  reset({ retry_count: 3 });
  generated = { text: "" };
  const original = console.error;
  console.error = () => {};
  try {
    const result = await processNextBatch();
    assert.equal(result.processed, false);
  } finally {
    console.error = original;
  }
  assert.ok(rpcCalls.some((c) => c.fn === "cancel_batch"));
  assert.equal(batchRow().status, "cancelled");
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "batch_dead_letter" }]);
  assert.ok(
    calls.indexOf("transition") < calls.indexOf("rpc:cancel_batch"),
    "handed off before the batch is cancelled",
  );
  assert.equal((notes()[0]?.meta as Row).reason, "batch_dead_letter");
  assert.ok(tables.events.some((e) => e.type === "batch_dead_letter"));
});

// ── upsertBatch, the orphan reconciler and the time budget ────────────────────

test("upsertBatch links through the atomic RPC", async () => {
  reset();
  const id = await upsertBatch({ workspaceId: "ws_1", conversationId: "conv_1", messageId: "m1" });
  assert.equal(id, "batch_new");
  assert.equal(rpcCalls[0].fn, "upsert_batch_and_link_message");
  assert.equal((rpcCalls[0].args as Row).p_force_new_batch, false);
});

test("before db-push, upsertBatch keeps batching the old way — never into an isolated batch", async () => {
  reset();
  tables.message_batches = [
    { id: "retry", workspace_id: "ws_1", conversation_id: "conv_2", status: "buffering", message_count: 1, meta: { isolated: true } },
  ];
  tables.messages.push({ id: "m9", workspace_id: "ws_1", conversation_id: "conv_2", direction: "in", meta: {} });
  upsertRpc = () => ({
    data: null,
    error: {
      code: "PGRST202",
      message: "Could not find the function",
      // #9's 4-parameter version is installed.
      hint: "Perhaps you meant to call the function public.upsert_batch_and_link_message(p_conversation_id, p_message_id, p_silence_ms, p_workspace_id)",
    },
  });
  const original = console.error;
  console.error = () => {};
  try {
    const id = await upsertBatch({ workspaceId: "ws_1", conversationId: "conv_2", messageId: "m9" });
    assert.notEqual(id, "retry");
  } finally {
    console.error = original;
  }
  assert.equal(tables.message_batches.length, 2, "a new batch, not the isolated one");
  assert.equal(tables.messages.find((m) => m.id === "m9")!.batch_id, tables.message_batches[1].id);
});

test("upsertBatch throws after its retries on a real database error", async () => {
  reset();
  upsertRpc = () => ({ data: null, error: { code: "57014", message: "timeout" } });
  const original = console.error;
  console.error = () => {};
  try {
    await assert.rejects(
      upsertBatch(
        { workspaceId: "ws_1", conversationId: "conv_1", messageId: "m1" },
        { attempts: 2, sleep: async () => {} },
      ),
      /Failed to upsert batch/,
    );
  } finally {
    console.error = original;
  }
  assert.equal(rpcCalls.length, 2);
});

test("an orphan gets an isolated batch flushed now; AI-off or rate-limited ones don't", async () => {
  reset();
  const now = Date.now();
  const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString();
  tables.messages = [
    { id: "o1", workspace_id: "ws_1", conversation_id: "conv_1", batch_id: null, direction: "in", created_at: minutesAgo(5), conversations: { ai_enabled: true, contact_id: "c1" } },
    { id: "o2", workspace_id: "ws_1", conversation_id: "conv_2", batch_id: null, direction: "in", created_at: minutesAgo(5), conversations: { ai_enabled: false, contact_id: "c2" } },
    { id: "o3", workspace_id: "ws_1", conversation_id: "conv_3", batch_id: null, direction: "in", created_at: minutesAgo(40), conversations: { ai_enabled: true, contact_id: "c3" } },
  ];
  assert.deepEqual(await reconcileOrphanedMessages(), { recovered: 1 });
  const args = rpcCalls.find((c) => c.fn === "upsert_batch_and_link_message")!.args as Row;
  assert.equal(args.p_message_id, "o1");
  assert.equal(args.p_force_new_batch, true);
  assert.equal(args.p_silence_ms, 0);

  reset();
  tables.messages = [
    { id: "o1", workspace_id: "ws_1", conversation_id: "conv_1", batch_id: null, direction: "in", created_at: minutesAgo(5), conversations: { ai_enabled: true, contact_id: "c1" } },
  ];
  rateAllowed = false;
  assert.deepEqual(await reconcileOrphanedMessages(), { recovered: 0 });
});

test("a reaction is never revived as an orphan: it isn't for answering", async () => {
  reset();
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  tables.messages = [
    {
      id: "r1",
      workspace_id: "ws_1",
      conversation_id: "conv_1",
      batch_id: null,
      direction: "in",
      meta: { no_reply: true },
      created_at: fiveMinutesAgo,
      conversations: { ai_enabled: true, contact_id: "c1" },
    },
  ];
  assert.deepEqual(await reconcileOrphanedMessages(), { recovered: 0 });
  assert.ok(!rpcCalls.some((c) => c.fn === "upsert_batch_and_link_message"));
});

test("a batch is claimed only with 180 s of the function's time left (a whole worst-case turn)", () => {
  const start = 1_000_000;
  assert.equal(hasTimeToClaim(start, 300, start + 110_000), true);
  assert.equal(hasTimeToClaim(start, 300, start + 121_000), false);
  assert.equal(hasTimeToClaim(start, 120, start), false);
});

// ── handoff_human: the agent asks for a person ──────────────────────────────

const HANDOFF_RESULT = {
  toolName: "handoff_human",
  output: { ok: true, output: { handoff: true, reason: "customer_request" } },
};

test("handoff_human: the farewell is sent first, then the conversation goes to a person", async () => {
  reset();
  generated = { text: "Te paso con una persona del equipo.", toolResults: [HANDOFF_RESULT] };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.equal(dispatchArgs[0].body, "Te paso con una persona del equipo.");
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool:customer_request" }]);
  assert.ok(calls.indexOf("dispatch") < calls.indexOf("transition"), calls.join(" → "));
  assert.equal(batchRow().status, "processed");
});

test("handoff_human with no farewell hands off at once, and the contact gets the acknowledgement", async () => {
  reset();
  generated = { text: "   ", toolResults: [HANDOFF_RESULT] };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.equal(dispatchArgs.length, 0);
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool_unsent:customer_request" }]);
  assert.equal(batchRow().status, "processed");
  assert.ok(!(batchRow().meta as Row).retry_count, "no retry, no regenerated turn");
});

test("handoff_human whose farewell fails for good still hands off, with the acknowledgement", async () => {
  reset();
  generated = { text: "Te paso con una persona.", toolResults: [HANDOFF_RESULT] };
  dispatchResult = { ok: false, retryable: false, errorCode: "WINDOW_EXPIRED" };
  await processNextBatch();
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool_unsent:customer_request" }]);
});

test("the handoff travels with the saved reply: a retry re-sends it and hands off", async () => {
  reset({ retry_count: 1, pending_reply: "Te paso con una persona.", pending_handoff: "agent_stuck" });
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.ok(!calls.includes("generate"));
  assert.equal(dispatchArgs[0].body, "Te paso con una persona.");
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool:agent_stuck" }]);
});

test("a farewell already sent by a dead worker is not repeated; its handoff skips the generic acknowledgement", async () => {
  reset({ retry_count: 1, pending_reply: "Te paso con una persona.", pending_handoff: "customer_request" });
  tables.messages.push({
    id: "out_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "sent",
    meta: { batch_id: "batch_1" },
  });
  await processNextBatch();
  assert.ok(!calls.includes("dispatch"));
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool:customer_request" }]);
});

test("a farewell left 'queued' by a dead worker may not have arrived: the acknowledgement goes out", async () => {
  reset({ retry_count: 1, pending_reply: "Te paso con una persona.", pending_handoff: "customer_request" });
  tables.messages.push({
    id: "out_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "queued",
    meta: { batch_id: "batch_1" },
  });
  await processNextBatch();
  assert.ok(!calls.includes("dispatch"));
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool_unsent:customer_request" }]);
});

test("the handoff reason is saved with the reply before the send", async () => {
  reset();
  generated = { text: "Te paso con una persona.", toolResults: [HANDOFF_RESULT] };
  dispatchError = new Error("network down before the send");
  await processNextBatch();
  const meta = batchRow().meta as Row;
  assert.equal(meta.pending_reply, "Te paso con una persona.");
  assert.equal(meta.pending_handoff, "customer_request");
  assert.equal(transitions.length, 0, "no handoff until the farewell is settled");
});

test("only handoff_human's own result hands off: another tool returning the same shape doesn't", async () => {
  reset();
  generated = {
    text: "Listo.",
    toolResults: [
      { toolName: "n8n_lookup", output: { ok: true, output: { handoff: true, reason: "customer_request" } } },
      { toolName: "handoff_human", output: { ok: true, output: { handoff: true, reason: "made_up" } } },
    ],
  };
  await processNextBatch();
  assert.equal(transitions.length, 0);
});

test("a person who took the conversation during the turn keeps it: no farewell, no handoff", async () => {
  reset();
  generated = { text: "Te paso con una persona.", toolResults: [HANDOFF_RESULT] };
  tables.conversations[0].state = "human_active";
  await processNextBatch();
  assert.equal(dispatchArgs.length, 0);
  assert.equal(transitions.length, 0);
});

test("a write whose outcome is unknown, followed by a reply, leaves a note for the team", async () => {
  reset();
  generated = {
    text: "No pude confirmar si tu cita se canceló; una persona del equipo lo revisará.",
    tools: [{ name: "cancel_highlevel", sensitivity: "write", ok: null }],
  };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.equal(dispatchArgs.length, 1);
  const note = notes().find((n) => (n.meta as Row).reason === "write_tool_unfinished");
  assert.ok(note, "a person is told to check");
  assert.match(String(note!.body), /cancel_highlevel/);
  // The reply promised a person: one gets the conversation, after it.
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool:tool_failed" }]);
  assert.ok(calls.indexOf("dispatch") < calls.indexOf("transition"), calls.join(" → "));
});

test("a confirmed write followed by a reply leaves no note", async () => {
  reset();
  generated = {
    text: "Listo, cancelé tu cita.",
    tools: [{ name: "cancel_highlevel", sensitivity: "write", ok: true }],
  };
  await processNextBatch();
  assert.equal(notes().length, 0);
});

test("handoff_human is checkpointed when it runs: a turn that then fails hands off, not re-queued", async () => {
  reset();
  generated = {
    text: "",
    tools: [
      {
        name: "handoff_human",
        sensitivity: "read",
        ok: true,
        output: { handoff: true, reason: "customer_request" },
      },
    ],
    throwAfterTools: new Error("model timed out"),
  };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool_unsent:customer_request" }]);
  assert.equal(batchRow().status, "processed");
  assert.ok(
    batchUpdates().some((u) => (u.meta as Row | undefined)?.pending_handoff === "customer_request"),
    "the intent was saved on the batch when the tool ran",
  );
});

test("a retry that finds only the saved handoff intent hands off without running the turn", async () => {
  reset({ retry_count: 1, pending_handoff: "agent_stuck" });
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.ok(!calls.includes("generate"));
  assert.ok(!calls.includes("decide"));
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool_unsent:agent_stuck" }]);
});

test("a handoff that fails once is retried", async () => {
  reset();
  generated = { text: "Te paso con una persona.", toolResults: [HANDOFF_RESULT] };
  transitionError = new Error("db blip");
  transitionFailures = 1;
  await processNextBatch();
  assert.equal(calls.filter((c) => c === "transition").length, 2);
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool:customer_request" }]);
  assert.equal(notes().length, 0);
});

/** The reply this batch sent, as dispatchText would have stored it. */
function sentReply() {
  tables.messages.push({
    id: "out_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "sent",
    meta: { batch_id: "batch_1" },
  });
}

test("a handoff that keeps failing is re-queued with backoff; the retry hands off without sending twice", async () => {
  reset();
  generated = { text: "Te paso con una persona.", toolResults: [HANDOFF_RESULT] };
  transitionError = new Error("db down");
  const before = Date.now();
  const result = await processNextBatch();
  assert.equal(result.processed, false);
  assert.equal(dispatchArgs.length, 1);
  const row = batchRow();
  const meta = row.meta as Row;
  assert.equal(row.status, "buffering");
  assert.equal(meta.pending_handoff, "customer_request");
  assert.equal(meta.pending_reply, "Te paso con una persona.");
  assert.equal(meta.handoff_attempts, 1);
  assert.equal(meta.isolated, true);
  assert.equal(Math.round((Date.parse(String(row.flush_at)) - before) / 60_000), 1);
  // Not reported yet: it will be tried again.
  assert.ok(!tables.events.some((e) => e.type === "handoff_failed"));
  assert.equal(notes().length, 0);

  // The next attempt: the reply is found sent, and only the handoff runs.
  sentReply();
  row.status = "processing";
  transitionError = null;
  const retry = await processNextBatch();
  assert.equal(retry.processed, true);
  assert.equal(dispatchArgs.length, 1, "never sent twice");
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool:customer_request" }]);
  assert.equal(batchRow().status, "processed");
});

test("a handoff still failing on its last attempt is made visible: event and internal note", async () => {
  reset({
    retry_count: 1,
    pending_reply: "Te paso con una persona.",
    pending_handoff: "customer_request",
    handoff_attempts: 3,
  });
  sentReply();
  transitionError = new Error("db down");
  await processNextBatch();
  assert.equal(calls.filter((c) => c === "transition").length, 2);
  assert.ok(tables.events.some((e) => e.type === "handoff_failed"));
  assert.ok(notes().some((n) => (n.meta as Row).reason === "handoff_failed"));
  assert.equal(batchRow().status, "processed");
});

test("a handoff refused because the conversation left the AI is settled, not re-queued", async () => {
  reset();
  generated = { text: "Te paso con una persona.", toolResults: [HANDOFF_RESULT] };
  transitionError = Object.assign(new Error("already with a person"), { name: "TransitionError" });
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.equal(batchRow().status, "processed");
  assert.equal(calls.filter((c) => c === "transition").length, 1);
});

test("an owed handoff with no reply is re-queued too when it fails, and the next attempt hands off", async () => {
  reset({ retry_count: 1, pending_handoff: "agent_stuck" });
  transitionError = new Error("db down");
  const result = await processNextBatch();
  assert.equal(result.processed, false);
  assert.equal(batchRow().status, "buffering");
  assert.equal((batchRow().meta as Row).handoff_attempts, 1);
  assert.ok(!calls.includes("generate"));

  batchRow().status = "processing";
  transitionError = null;
  await processNextBatch();
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool_unsent:agent_stuck" }]);
  assert.ok(!calls.includes("generate"));
});

test("a blocked reply whose handoff is re-queued is never dispatched again", async () => {
  reset();
  generated = { text: "Te paso con una persona.", toolResults: [HANDOFF_RESULT] };
  dispatchResult = { ok: false, retryable: false, errorCode: "WINDOW_EXPIRED" };
  transitionError = new Error("db down");
  await processNextBatch();
  assert.equal(dispatchArgs.length, 1);
  assert.equal((batchRow().meta as Row).reply_settled, "unsent");
  assert.equal(batchRow().status, "buffering");

  // The retry: no send row exists (it was blocked), yet nothing is sent.
  batchRow().status = "processing";
  transitionError = null;
  dispatchResult = { ok: true };
  await processNextBatch();
  assert.equal(dispatchArgs.length, 1, "not dispatched again");
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool_unsent:customer_request" }]);
  assert.equal(batchRow().status, "processed");
});

// ── a scheduling tool that promised a person ─────────────────────────────────

test("a scheduling tool answering needs_human hands off after the reply, without the generic acknowledgement", async () => {
  reset();
  generated = {
    text: "El calendario dio un error y tu cita no se canceló; una persona del equipo lo revisará.",
    tools: [
      { name: "cancel_highlevel", sensitivity: "write", ok: false, output: { needs_human: true } },
    ],
  };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool:tool_failed" }]);
  assert.ok(calls.indexOf("dispatch") < calls.indexOf("transition"), calls.join(" → "));
  assert.ok(
    batchUpdates().some((u) => (u.meta as Row | undefined)?.pending_handoff === "tool_failed"),
    "saved when the tool answered, so a failed turn still hands off",
  );
  // It changed nothing: no write left to check.
  assert.equal(notes().length, 0);
});

test("an unconfirmed write outside scheduling hands off with a generic reason", async () => {
  reset();
  generated = {
    text: "Listo, lo registré.",
    tools: [{ name: "n8n_crear_pedido", sensitivity: "write", ok: null }],
  };
  await processNextBatch();
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool:write_unconfirmed" }]);
});

test("needs_human from a tool that isn't a scheduling tool moves nothing", async () => {
  reset();
  generated = {
    text: "Listo.",
    tools: [{ name: "n8n_lookup", sensitivity: "read", ok: false, output: { needs_human: true } }],
  };
  await processNextBatch();
  assert.equal(transitions.length, 0);
});

test("handoff_human's reason wins over tool_failed in the same turn", async () => {
  reset();
  generated = {
    text: "Te paso con una persona.",
    tools: [{ name: "reschedule_highlevel", sensitivity: "write", ok: false, output: { needs_human: true } }],
    toolResults: [HANDOFF_RESULT],
  };
  await processNextBatch();
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool:customer_request" }]);
});

test("a retry owing a handoff after a write still tells the team to check the write", async () => {
  reset({
    retry_count: 1,
    pending_handoff: "agent_stuck",
    write_tools_ran: [{ id: "call_1", name: "schedule_highlevel", ok: true }],
  });
  await processNextBatch();
  assert.deepEqual(transitions, [{ to: "handoff_pending", trigger: "tool_unsent:agent_stuck" }]);
  const note = notes().find((n) => (n.meta as Row).reason === "write_tool_unfinished");
  assert.match(String(note?.body), /schedule_highlevel/);
});

// ── multi-bubble replies ──────────────────────────────────────────────────────

test("splitIntoBubbles splits on blank lines, trims, drops empties and caps at 4", () => {
  // No blank line: one bubble, the ORIGINAL text, untouched (byte-for-byte).
  assert.deepEqual(splitIntoBubbles("  hola\ncomo estas  "), ["  hola\ncomo estas  "]);
  // Blank line(s) between thoughts → separate, trimmed bubbles; empties dropped.
  assert.deepEqual(splitIntoBubbles("uno\n\ndos\n\n   \n\ntres"), ["uno", "dos", "tres"]);
  // A line of only whitespace still counts as a blank-line break.
  assert.deepEqual(splitIntoBubbles("a\n \nb"), ["a", "b"]);
  // More than 4 thoughts: the overflow folds back onto the 4th (no text lost).
  assert.deepEqual(splitIntoBubbles("1\n\n2\n\n3\n\n4\n\n5\n\n6"), ["1", "2", "3", "4\n\n5\n\n6"]);
});

test("(a) a blank-line reply is sent as N separate messages, in order, each tagged", async () => {
  reset();
  generated = { text: "Hola, buenas.\n\nTe miro el hueco.\n\nAhora te digo." };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.equal(dispatchArgs.length, 3, "one message per bubble");
  assert.deepEqual(
    dispatchArgs.map((d) => d.body),
    ["Hola, buenas.", "Te miro el hueco.", "Ahora te digo."],
  );
  assert.deepEqual(dispatchArgs[0].meta, { batch_id: "batch_1", part_index: 0, parts_total: 3 });
  assert.deepEqual(dispatchArgs[1].meta, { batch_id: "batch_1", part_index: 1, parts_total: 3 });
  assert.deepEqual(dispatchArgs[2].meta, { batch_id: "batch_1", part_index: 2, parts_total: 3 });
  assert.equal(batchRow().status, "processed");
});

test("(c) a single-bubble reply still sends exactly one message, meta unchanged", async () => {
  reset();
  generated = { text: "Hola, una sola cosa." };
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.equal(dispatchArgs.length, 1);
  assert.equal(dispatchArgs[0].body, "Hola, una sola cosa.");
  // No part fields — byte-for-byte as before the feature.
  assert.deepEqual(dispatchArgs[0].meta, { batch_id: "batch_1" });
});

test("(b) a retry after a partial send resumes only the missing bubbles — no duplicates", async () => {
  // Bubble 0 of a 3-bubble reply already went out before the worker died.
  reset({ retry_count: 1, pending_reply: "uno\n\ndos\n\ntres" });
  tables.messages.push({
    id: "out_0",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "sent",
    meta: { batch_id: "batch_1", part_index: 0, parts_total: 3 },
  });
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  // The model is never called again; only the two missing bubbles go out.
  assert.ok(!calls.includes("generate"));
  assert.equal(dispatchArgs.length, 2, "only the missing bubbles");
  assert.deepEqual(
    dispatchArgs.map((d) => d.body),
    ["dos", "tres"],
  );
  assert.deepEqual(dispatchArgs[0].meta, { batch_id: "batch_1", part_index: 1, parts_total: 3 });
  assert.deepEqual(dispatchArgs[1].meta, { batch_id: "batch_1", part_index: 2, parts_total: 3 });
  assert.equal(batchRow().status, "processed");
});

test("all bubbles already on record: a retry sends nothing and just closes the batch", async () => {
  reset({ retry_count: 1, pending_reply: "uno\n\ndos" });
  for (const i of [0, 1]) {
    tables.messages.push({
      id: `out_${i}`,
      workspace_id: "ws_1",
      conversation_id: "conv_1",
      direction: "out",
      status: "sent",
      meta: { batch_id: "batch_1", part_index: i, parts_total: 2 },
    });
  }
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  assert.ok(!calls.includes("dispatch"), "nothing re-sent");
  assert.equal(batchRow().status, "processed");
});

test("a bubble left 'queued' by a dead worker is marked unconfirmed and never re-sent", async () => {
  reset({ retry_count: 1, pending_reply: "uno\n\ndos\n\ntres" });
  const queuedRow: Row = {
    id: "out_1",
    workspace_id: "ws_1",
    conversation_id: "conv_1",
    direction: "out",
    status: "queued",
    meta: { batch_id: "batch_1", part_index: 1, parts_total: 3 },
  };
  tables.messages.push(
    {
      id: "out_0",
      workspace_id: "ws_1",
      conversation_id: "conv_1",
      direction: "out",
      status: "sent",
      meta: { batch_id: "batch_1", part_index: 0, parts_total: 3 },
    },
    queuedRow,
  );
  const result = await processNextBatch();
  assert.equal(result.processed, true);
  // Bubble 1 may have left: it's marked unconfirmed, not sent again. Only
  // bubble 2 (never attempted) goes out.
  assert.equal(queuedRow.status, "failed");
  assert.match(String(queuedRow.error_message), /confirmar el envío/);
  assert.deepEqual(
    dispatchArgs.map((d) => d.body),
    ["tres"],
  );
});

test("a retryable failure mid-reply re-queues with the text; the retry skips the sent bubbles", async () => {
  reset();
  generated = { text: "uno\n\ndos\n\ntres" };
  // Bubble 0 goes out; bubble 1 is refused for a reason that clears (a rate
  // limit): nothing left for it, so the batch is re-queued to resume.
  dispatchResultFor = (_opts, index) =>
    index === 0 ? { ok: true } : { ok: false, retryable: true, errorCode: "SEND_FAILED" };
  const result = await processNextBatch();
  assert.equal(result.processed, false, "re-queued, not a dead letter");
  assert.equal(dispatchArgs.length, 2, "bubble 0 sent, bubble 1 refused — bubble 2 not attempted");
  assert.equal(dispatchArgs[1].recordRetryableFailure, false, "not the last attempt: left re-sendable");
  const retry = batchUpdates().at(-1)!;
  assert.equal(retry.status, "buffering");
  assert.equal((retry.meta as Row).pending_reply, "uno\n\ndos\n\ntres", "text kept for the resume");
});
