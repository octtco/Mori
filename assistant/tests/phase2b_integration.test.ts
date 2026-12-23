import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildConversationItems,
  buildStaticInstructions,
  COMPANION_ONLY_TOOLS,
  createWorkingStateContextContributor,
  EXCLUDE_CLEAR_TOOLS,
  formatContextBudgetHint,
  PRIVATE_SCOPE_TOOLS,
  toolAllowedInSession,
  type ContextMessage,
} from "../src/agent/core/context_builder.ts";
import { SegmentedContextStore } from "../src/agent/core/segmented_context.ts";
import { createSegmentedContextTools } from "../src/agent/tools/context_tools.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { IdentityStore } from "../src/agent/identity/identity_store.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { type BootstrappedAssistant, bootstrapAssistant, loadConfig } from "../src/main.ts";
import type {
  ModelConversationItem,
  ModelProvider,
  ModelProviderRequest,
  ModelStreamChunk,
  ModelToolCall,
} from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeCaptureProvider(
  requests: ModelProviderRequest[],
  handler?: (req: ModelProviderRequest, callIndex: number) => { text: string; toolCalls?: ModelToolCall[] },
): ModelProvider {
  let callIndex = 0;
  return {
    name: "mock-capture",
    model: "mock-p2b-1",
    isMock: true,
    async *stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
      requests.push(request);
      const current = callIndex;
      callIndex += 1;
      const out = handler ? handler(request, current) : { text: `ack-${current + 1}` };
      yield {
        type: "completed",
        text: out.text,
        toolCalls: out.toolCalls,
        usage: { inputTokens: 40, cachedTokens: 20, outputTokens: 10, estimatedCostUsd: 0 },
      };
    },
  };
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${route}`, init);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function createBootstrappedApp(opts: {
  provider?: ModelProvider;
  withHttpServer?: boolean;
} = {}): BootstrappedAssistant<any> {
  const dataDir = makeTempDir("pa-p2b-app-");
  const config = {
    ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}),
    migrationsDir: MIGRATIONS_DIR,
  };
  const baseOverrides = {
    provider: opts.provider,
    pimBackend: new InMemoryPimBackend(),
    secretStore: new LocalFileSecretStore(dataDir),
    disableBackgroundTimers: true,
  };
  const app = opts.withHttpServer
    ? bootstrapAssistant(config, { ...baseOverrides, disableHttpServer: false })
    : bootstrapAssistant(config, { ...baseOverrides, disableHttpServer: true });
  cleanups.push(async () => {
    await app.shutdownGracefully(1000);
  });
  return app;
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 2B — Context Builder Gating, Working State & Budget Hint", () => {
  test("segmented context tools are private-scoped, companion-only, and read-backs/outlines are excluded from tool-clear", () => {
    const allTools = ["compress_context", "working_state_update", "context_outline", "context_read_range"] as const;
    for (const name of allTools) {
      expect(PRIVATE_SCOPE_TOOLS.has(name)).toBe(true);
      expect(COMPANION_ONLY_TOOLS.has(name)).toBe(true);
      expect(toolAllowedInSession(name, "bot")).toBe(true);
      expect(toolAllowedInSession(name, "work")).toBe(false);
    }
    expect(EXCLUDE_CLEAR_TOOLS.has("context_read_range")).toBe(true);
    expect(EXCLUDE_CLEAR_TOOLS.has("context_outline")).toBe(true);
    expect(EXCLUDE_CLEAR_TOOLS.has("compress_context")).toBe(false);
    expect(EXCLUDE_CLEAR_TOOLS.has("working_state_update")).toBe(false);
  });

  test("formatContextBudgetHint returns null below 80% or with 0 uncompressed messages, and a 1-line hint at >= 80%", () => {
    expect(formatContextBudgetHint(0, 10)).toBeNull();
    expect(formatContextBudgetHint(0.799, 10)).toBeNull();
    expect(formatContextBudgetHint(NaN, 10)).toBeNull();
    expect(formatContextBudgetHint(0.85, 0)).toBeNull();

    const hint80 = formatContextBudgetHint(0.80, 12);
    expect(hint80).not.toBeNull();
    expect(hint80).not.toContain("\n");
    expect(hint80).toContain("80%");
    expect(hint80).toContain("12");
    expect(hint80).toContain("context_outline");
    expect(hint80).toContain("compress_context");
  });

  test("createWorkingStateContextContributor respects bot/public_only/restricted boundaries and A06 session isolation", () => {
    const dataDir = makeTempDir("pa-p2b-ws-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());

    const store = new SegmentedContextStore({ db });
    const contributor = createWorkingStateContextContributor(store);

    const mainSession = db.getOrCreatePrimaryBotSession();
    const sideSession = db.createSession({ kind: "bot", channel: "web_sidechat", title: "Side Chat" });
    const restrictedSession = db.createSession({ kind: "bot", channel: "native", title: "Restricted", dataClass: "restricted" });
    const workSession = db.createSession({ kind: "work", title: "Work" });

    store.updateWorkingState(mainSession.id, {
      goal: "Ship Phase 2B context wiring",
      notes: ["Keep static instructions hash invariant"],
      todos: [{ id: "t1", text: "Wire turn_loop projection", status: "in_progress" }],
    });
    store.updateWorkingState(sideSession.id, {
      goal: "SIDE_CHAT_ONLY_GOAL_MARKER",
    });
    expect(() =>
      store.updateWorkingState(restrictedSession.id, {
        goal: "RESTRICTED_WORKING_GOAL",
      }),
    ).toThrow(/restricted/i);
    store.updateWorkingState(
      restrictedSession.id,
      { goal: "RESTRICTED_WORKING_GOAL" },
      { allowRestricted: true, dataClass: "restricted" },
    );

    // Public-only scope gets nothing.
    expect(contributor.contribute({ session: mainSession, userQuery: "hi", scope: "public_only", allowRestricted: false })).toBeNull();
    // Work session gets nothing.
    expect(contributor.contribute({ session: workSession, userQuery: "hi", scope: "full_trust", allowRestricted: false })).toBeNull();

    // Main session sees ONLY main working state, never side chat state.
    const mainContrib = contributor.contribute({ session: mainSession, userQuery: "hi", scope: "full_trust", allowRestricted: false });
    expect(mainContrib).not.toBeNull();
    expect(mainContrib!.dataClass).toBe("personal");
    expect(mainContrib!.text).toContain("[WORKING STATE");
    expect(mainContrib!.text).toContain("Ship Phase 2B context wiring");
    expect(mainContrib!.text).toContain("[/WORKING STATE]");
    expect(mainContrib!.text).not.toContain("SIDE_CHAT_ONLY_GOAL_MARKER");

    // Side session sees ONLY side chat working state, never main state.
    const sideContrib = contributor.contribute({ session: sideSession, userQuery: "hi", scope: "full_trust", allowRestricted: false });
    expect(sideContrib).not.toBeNull();
    expect(sideContrib!.text).toContain("SIDE_CHAT_ONLY_GOAL_MARKER");
    expect(sideContrib!.text).not.toContain("Ship Phase 2B context wiring");

    // Restricted session working state is hidden unless allowRestricted is true, and never downgraded.
    expect(
      contributor.contribute({ session: restrictedSession, userQuery: "hi", scope: "full_trust", allowRestricted: false }),
    ).toBeNull();
    const resContrib = contributor.contribute({
      session: restrictedSession,
      userQuery: "hi",
      scope: "full_trust",
      allowRestricted: true,
    });
    expect(resContrib).not.toBeNull();
    expect(resContrib!.dataClass).toBe("restricted");
    expect(resContrib!.text).toContain("RESTRICTED_WORKING_GOAL");
  });

  test("buildConversationItems keeps context_read_range and context_outline outputs intact past tool-clear watermark", () => {
    const dataDir = makeTempDir("pa-p2b-clear-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());

    const session = db.getOrCreatePrimaryBotSession();
    // Create 6 assistant turns with tool traces so the earliest ones cross RECENT_TOOL_TRACE_MESSAGES (4).
    const history: ContextMessage[] = [];
    for (let i = 0; i < 6; i += 1) {
      const u = db.insertMessage({ sessionId: session.id, role: "user", content: `turn-${i}`, dataClass: "personal" });
      const toolName = i === 0 ? "context_read_range" : i === 1 ? "context_outline" : "workspace_read";
      const a = db.insertMessage({
        sessionId: session.id,
        role: "assistant",
        content: `reply-${i}`,
        dataClass: "personal",
        metadata: {
          toolTrace: [
            {
              callId: `c_${i}`,
              toolName,
              argsPreview: "{}",
              argumentsJson: "{}",
              status: "completed",
              outputPreview: `PRESERVED_OUTPUT_${i}_${toolName}`,
              dataClass: "personal",
            },
          ],
        },
      });
      history.push({ ...u, role: "user" }, { ...a, role: "assistant" });
    }

    const refreshed = db.getSession(session.id)!;
    const itemMessageIds = new Map<ModelConversationItem, string>();
    const items = buildConversationItems({
      db,
      session: refreshed,
      history,
      scope: "full_trust",
      availableTools: new Set(["context_read_range", "context_outline", "workspace_read"]),
      itemMessageIds,
    });

    const outputs = items.filter((it): it is Extract<ModelConversationItem, { type: "function_call_output" }> => it.type === "function_call_output");
    expect(outputs).toHaveLength(6);
    expect(outputs[0]!.output).toContain("PRESERVED_OUTPUT_0_context_read_range");
    expect(outputs[1]!.output).toContain("PRESERVED_OUTPUT_1_context_outline");
  });
});

describe("Phase 2B — End-to-End Turn Projection, Prompt Cache Invariance & Budget Hint", () => {
  test("active compression block projects <compressed_segment> to model while keeping raw SQLite rows untouched, and 0 blocks stays identical", async () => {
    const requests: ModelProviderRequest[] = [];
    const app = createBootstrappedApp({
      provider: makeCaptureProvider(requests, (_req, idx) => ({ text: `assistant-reply-${idx + 1}` })),
    });
    const session = app.db.getOrCreatePrimaryBotSession();

    // Seed 3 historical exchanges (m00001..m00006) including a tool trace on m00002 to verify wire-edge safety.
    const m1 = app.db.insertMessage({
      sessionId: session.id,
      role: "user",
      content: "RAW_ALPHA_SECRET_PLAN_1: Migrate payment service to Rust",
      dataClass: "personal",
    });
    const m2 = app.db.insertMessage({
      sessionId: session.id,
      role: "assistant",
      content: "RAW_ALPHA_REPLY_2: Checked Cargo workspace and latency baseline",
      dataClass: "personal",
      metadata: {
        toolTrace: [
          {
            callId: "call_hist_1",
            toolName: "workspace_read",
            argsPreview: '{"path":"Cargo.toml"}',
            argumentsJson: '{"path":"Cargo.toml"}',
            status: "completed",
            outputPreview: "RAW_TOOL_OUTPUT_SHOULD_FOLD_CLEANLY",
            dataClass: "personal",
          },
        ],
      },
    });
    const m3 = app.db.insertMessage({
      sessionId: session.id,
      role: "user",
      content: "RAW_BETA_3: Keep p99 under 20ms",
      dataClass: "personal",
    });
    const m4 = app.db.insertMessage({
      sessionId: session.id,
      role: "assistant",
      content: "RAW_BETA_REPLY_4: Noted p99 <= 20ms constraint",
      dataClass: "personal",
    });
    const m5 = app.db.insertMessage({
      sessionId: session.id,
      role: "user",
      content: "UNCOMPRESSED_RECENT_5: Ready for step 2?",
      dataClass: "personal",
    });
    const m6 = app.db.insertMessage({
      sessionId: session.id,
      role: "assistant",
      content: "UNCOMPRESSED_RECENT_6: Yes, ready.",
      dataClass: "personal",
    });

    // Turn with 0 active blocks: raw messages appear intact, no <compressed_segment>, no budget hint.
    await app.runtime.sendMessage({ sessionId: session.id, content: "Baseline turn check", userAuthored: true }).completion;
    expect(requests).toHaveLength(1);
    const req0Joined = requests[0]!.messages.map((m) => m.content).join("\n");
    expect(req0Joined).toContain("RAW_ALPHA_SECRET_PLAN_1");
    expect(req0Joined).toContain("RAW_BETA_REPLY_4");
    expect(req0Joined).not.toContain("<compressed_segment");
    expect(req0Joined).not.toContain("[CONTEXT BUDGET HINT]");
    const baselineInstructionsHash = sha256(requests[0]!.instructions);

    // Compress m00001..m00004 non-destructively.
    const compressed = app.segmentedContext.compressRanges(session.id, [
      {
        startRef: m1.id,
        endRef: m4.id,
        topic: "Rust migration & p99 latency target",
        state: ["Payment service migration planned", "Baseline checked"],
        decisions: ["Migrate payment service to Rust"],
        constraints: ["Keep p99 under 20ms"],
        refs: ["Cargo.toml"],
      },
    ]);
    expect(compressed.blocks).toHaveLength(1);
    expect(compressed.blocks[0]!.coveredMessageIds).toEqual([m1.id, m2.id, m3.id, m4.id]);

    // Next turn: model receives folded <compressed_segment> instead of raw m1..m4, and wire items have no orphaned tool calls.
    await app.runtime.sendMessage({ sessionId: session.id, content: "Continue from our plan", userAuthored: true }).completion;
    expect(requests).toHaveLength(2);
    const req1 = requests[1]!;
    expect(sha256(req1.instructions)).toBe(baselineInstructionsHash);

    const req1Joined = req1.messages.map((m) => m.content).join("\n");
    expect(req1Joined).toContain('<compressed_segment id="b00001" range="m00001..m00004" topic="Rust migration &amp; p99 latency target">');
    expect(req1Joined).toContain("Keep p99 under 20ms");
    expect(req1Joined).toContain("UNCOMPRESSED_RECENT_5");
    expect(req1Joined).not.toContain("RAW_ALPHA_SECRET_PLAN_1");
    expect(req1Joined).not.toContain("RAW_ALPHA_REPLY_2");
    expect(req1Joined).not.toContain("RAW_BETA_3");
    expect(req1Joined).not.toContain("RAW_BETA_REPLY_4");
    expect(JSON.stringify(req1.items ?? [])).not.toContain("RAW_TOOL_OUTPUT_SHOULD_FOLD_CLEANLY");

    // Verify wire edges: every function_call has a matching function_call_output and vice versa.
    const fcIds = new Set((req1.items ?? []).filter((i) => i.type === "function_call").map((i) => i.callId));
    const fcoIds = new Set((req1.items ?? []).filter((i) => i.type === "function_call_output").map((i) => i.callId));
    expect(fcIds).toEqual(fcoIds);

    // Raw SQLite messages MUST remain 100% untouched!
    const allRaw = app.db.listMessages(session.id);
    expect(allRaw.find((m) => m.id === m1.id)?.content).toBe("RAW_ALPHA_SECRET_PLAN_1: Migrate payment service to Rust");
    expect(allRaw.find((m) => m.id === m2.id)?.content).toBe("RAW_ALPHA_REPLY_2: Checked Cargo workspace and latency baseline");
    expect(allRaw.find((m) => m.id === m3.id)?.content).toBe("RAW_BETA_3: Keep p99 under 20ms");
    expect(allRaw.find((m) => m.id === m4.id)?.content).toBe("RAW_BETA_REPLY_4: Noted p99 <= 20ms constraint");
    expect(allRaw.find((m) => m.id === m5.id)?.content).toBe("UNCOMPRESSED_RECENT_5: Ready for step 2?");
    expect(allRaw.find((m) => m.id === m6.id)?.content).toBe("UNCOMPRESSED_RECENT_6: Yes, ready.");
  });

  test("static System Prompt prefix hash stays 100% invariant across working_state updates and tail context_read_range tool calls", async () => {
    const requests: ModelProviderRequest[] = [];
    let readTriggered = false;
    const app = createBootstrappedApp({
      provider: makeCaptureProvider(requests, (req) => {
        const lastUser = req.messages.at(-1)?.content ?? "";
        if (lastUser.includes("READ_ARCHIVE_NOW") && !readTriggered) {
          readTriggered = true;
          return {
            text: "",
            toolCalls: [
              {
                callId: "call_read_b1",
                name: "context_read_range",
                argumentsJson: JSON.stringify({ blockId: "b00001" }),
              },
            ],
          };
        }
        return { text: "Done." };
      }),
    });
    const session = app.db.getOrCreatePrimaryBotSession();

    // Seed archived segment and compress it.
    const u1 = app.db.insertMessage({
      sessionId: session.id,
      role: "user",
      content: "EXACT_ARCHIVE_PAYLOAD_42: Original draft clause alpha",
      dataClass: "personal",
    });
    const a1 = app.db.insertMessage({
      sessionId: session.id,
      role: "assistant",
      content: "Recorded clause alpha.",
      dataClass: "personal",
    });
    app.db.insertMessage({ sessionId: session.id, role: "user", content: "Anchor turn", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Anchored.", dataClass: "personal" });

    app.segmentedContext.compressRanges(session.id, [
      {
        startRef: u1.id,
        endRef: a1.id,
        topic: "Draft clause alpha",
        state: ["Drafted clause alpha"],
      },
    ]);

    const expectedHash = sha256(
      buildStaticInstructions({
        identityStore: app.identity,
        dataDir: app.config.dataDir,
        sessionKind: "bot",
        scope: "full_trust",
      }).instructions,
    );

    // Turn 1: no working state yet.
    await app.runtime.sendMessage({ sessionId: session.id, content: "Turn 1", userAuthored: true }).completion;

    // Update working state (must inject strictly inside [TURN CONTEXT], never System Prompt).
    app.segmentedContext.updateWorkingState(session.id, {
      goal: "Finalize clause alpha revision",
      notes: ["Check original wording before editing"],
      todos: [{ id: "w1", text: "Read archived block b00001", status: "in_progress" }],
    });

    // Turn 2: model invokes context_read_range(blockId="b00001") -> 2 model calls (tool call + final reply).
    const readTurn = await app.runtime.sendMessage({
      sessionId: session.id,
      content: "READ_ARCHIVE_NOW please quote clause alpha",
      userAuthored: true,
    }).completion;
    expect(readTurn.toolExecutions.some((e) => e.toolName === "context_read_range" && e.status === "completed")).toBe(true);

    // Update working state again for Turn 3.
    app.segmentedContext.updateWorkingState(session.id, {
      todos: [{ id: "w1", text: "Read archived block b00001", status: "done" }],
    });
    await app.runtime.sendMessage({ sessionId: session.id, content: "Turn 3 after update", userAuthored: true }).completion;

    // 4 model calls total: Turn 1 (1), Turn 2 step 1 & step 2 (2), Turn 3 (1).
    expect(requests).toHaveLength(4);
    for (const req of requests) {
      expect(sha256(req.instructions)).toBe(expectedHash);
      expect(req.instructions).not.toContain("[WORKING STATE");
      expect(req.instructions).not.toContain("<compressed_segment");
      expect(req.instructions).not.toContain("EXACT_ARCHIVE_PAYLOAD_42");
    }

    // Turn 1 had no working state; Turn 2 step 1 had [WORKING STATE] inside [TURN CONTEXT].
    expect(requests[0]!.messages.at(-1)!.content).not.toContain("[WORKING STATE");
    expect(requests[1]!.messages.at(-1)!.content).toContain("[TURN CONTEXT");
    expect(requests[1]!.messages.at(-1)!.content).toContain("[WORKING STATE");
    expect(requests[1]!.messages.at(-1)!.content).toContain("Finalize clause alpha revision");

    // Turn 2 step 2 received tail tool output with verbatim archived message without mutating earlier block!
    const step2Items = requests[2]!.items ?? [];
    const readOut = step2Items.find((i) => i.type === "function_call_output" && i.callId === "call_read_b1");
    expect(readOut?.type).toBe("function_call_output");
    if (readOut?.type === "function_call_output") {
      expect(readOut.output).toContain("EXACT_ARCHIVE_PAYLOAD_42");
    }
    // Block b00001 remains active and untouched (non-decompressing tail read-back!).
    expect(app.segmentedContext.listBlocks(session.id)).toHaveLength(1);
    expect(app.segmentedContext.listBlocks(session.id)[0]!.blockId).toBe("b00001");
  });

  test("turn_loop emits dynamic [CONTEXT BUDGET HINT] inside [TURN CONTEXT] ONLY when occupancy >= 80%", async () => {
    const dataDir = makeTempDir("pa-p2b-budget-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());

    const requests: ModelProviderRequest[] = [];
    const provider = makeCaptureProvider(requests);
    const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1, researchDailyLimitUsd: 1 });
    const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 2048 });
    const sideEffects = new SideEffectLedger(db);
    const toolGateway = new KernelToolGateway(db, new PermissionPolicyStore(db), sideEffects);
    const identity = new IdentityStore(db, sideEffects);
    const segmentedContext = new SegmentedContextStore({ db });
    for (const t of createSegmentedContextTools(segmentedContext)) toolGateway.registerTool(t);

    // Scale contextWindowTokens dynamically against the static prompt so Turn 1 stays well under 80%
    // and Turn 2 lands cleanly between 80% and 100% (emitting [CONTEXT BUDGET HINT] without hard compaction).
    const staticInstructions = buildStaticInstructions({ identityStore: identity, dataDir, sessionKind: "bot", scope: "full_trust" }).instructions;
    const staticHash = sha256(staticInstructions);
    const staticTokens = Math.ceil(staticInstructions.length / 4);
    const dynamicWindowTokens = Math.max(3_900, Math.ceil((staticTokens + 2_900) / 0.88));
    const runtime = new AssistantRuntime({
      db,
      gateway,
      identityStore: identity,
      toolGateway,
      segmentedContext,
      contextWindowTokens: dynamicWindowTokens,
      compactionReserveTokens: 0,
    });
    const session = db.getOrCreatePrimaryBotSession();

    // First turn (low occupancy): NO budget hint.
    await runtime.sendMessage({ sessionId: session.id, content: "Short hello", userAuthored: true }).completion;
    expect(requests).toHaveLength(1);
    expect(requests[0]!.messages.at(-1)!.content).not.toContain("[CONTEXT BUDGET HINT]");

    // Add earlier uncompressed messages to push occupancy cleanly into [82%, 95%] without exceeding 100%.
    const targetMsgTokens = Math.max(1_900, Math.floor(dynamicWindowTokens * 0.86) - staticTokens - 400);
    const halfChars = Math.max(2_200, Math.floor((targetMsgTokens * 4) / 2));
    db.insertMessage({ sessionId: session.id, role: "user", content: "A".repeat(halfChars), dataClass: "personal" });
    db.insertMessage({ sessionId: session.id, role: "assistant", content: "B".repeat(halfChars), dataClass: "personal" });

    await runtime.sendMessage({ sessionId: session.id, content: "Next question", userAuthored: true }).completion;
    expect(requests).toHaveLength(2);
    expect(sha256(requests[1]!.instructions)).toBe(staticHash);
    expect(requests[1]!.instructions).not.toContain("[CONTEXT BUDGET HINT]");
    const turn2User = requests[1]!.messages.at(-1)!.content;
    expect(turn2User).toContain("[TURN CONTEXT");
    expect(turn2User).toContain("[CONTEXT BUDGET HINT]");
    expect(turn2User).toContain("compress_context");
  });

  test("end-to-end tool call compress_context during turn folds history on the next turn without mutating raw messages", async () => {
    const requests: ModelProviderRequest[] = [];
    let didCallCompress = false;
    const app = createBootstrappedApp({
      provider: makeCaptureProvider(requests, (req) => {
        const lastUser = req.messages.at(-1)?.content ?? "";
        if (lastUser.includes("COMPRESS_NOW") && !didCallCompress) {
          didCallCompress = true;
          return {
            text: "",
            toolCalls: [
              {
                callId: "call_compress_1",
                name: "compress_context",
                argumentsJson: JSON.stringify({
                  ranges: [
                    {
                      startRef: "m00001",
                      endRef: "m00002",
                      topic: "Tool-compressed kickoff",
                      state: ["Kickoff confirmed via compress_context tool"],
                    },
                  ],
                }),
              },
            ],
          };
        }
        return { text: "Acknowledged." };
      }),
    });
    const session = app.db.getOrCreatePrimaryBotSession();
    const u1 = app.db.insertMessage({
      sessionId: session.id,
      role: "user",
      content: "TOOL_FOLD_RAW_ORIGIN_1",
      dataClass: "personal",
    });
    const a1 = app.db.insertMessage({
      sessionId: session.id,
      role: "assistant",
      content: "TOOL_FOLD_RAW_REPLY_2",
      dataClass: "personal",
    });

    // Turn 1: model invokes compress_context tool on m00001..m00002.
    const t1 = await app.runtime.sendMessage({ sessionId: session.id, content: "COMPRESS_NOW please", userAuthored: true }).completion;
    expect(t1.toolExecutions.some((e) => e.toolName === "compress_context" && e.status === "completed")).toBe(true);

    // Turn 2: model sees <compressed_segment> instead of raw m1/a1, while raw DB rows remain intact.
    await app.runtime.sendMessage({ sessionId: session.id, content: "Next follow-up", userAuthored: true }).completion;
    const lastReqJoined = requests.at(-1)!.messages.map((m) => m.content).join("\n");
    expect(lastReqJoined).toContain('<compressed_segment id="b00001" range="m00001..m00002" topic="Tool-compressed kickoff">');
    expect(lastReqJoined).not.toContain("TOOL_FOLD_RAW_ORIGIN_1");
    expect(lastReqJoined).not.toContain("TOOL_FOLD_RAW_REPLY_2");
    expect(app.db.getMessage(u1.id)?.content).toBe("TOOL_FOLD_RAW_ORIGIN_1");
    expect(app.db.getMessage(a1.id)?.content).toBe("TOOL_FOLD_RAW_REPLY_2");
  });
});

describe("Phase 2B — T5 Forget & A09 Revise Invalidation (Zero Resurrection)", () => {
  test("T5 source purge via POST /api/forget and DELETE /api/memories/:id/privacy-purge immediately scrubs compression blocks from state.json & prompt", async () => {
    const requests: ModelProviderRequest[] = [];
    const app = createBootstrappedApp({ provider: makeCaptureProvider(requests), withHttpServer: true });
    const baseUrl = app.server.url;
    const session = app.db.getOrCreatePrimaryBotSession();

    // Seed two segments: seg1 (m1..m2) for /api/forget sourceRef, seg2 (m3..m4) for privacy-purge of derived memory.
    const m1 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "FORGET_ME_ALPHA_TOKEN", dataClass: "personal" });
    const m2 = app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Ack alpha", dataClass: "personal" });
    const m3 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "FORGET_ME_BETA_TOKEN", dataClass: "personal" });
    const m4 = app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Ack beta", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "user", content: "Keep alive tail", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Tail ack", dataClass: "personal" });

    // Create a cognitive note backed by message:m3 so DELETE /api/memories/:id/privacy-purge links to m3.
    const derived = app.cognitiveIndex.upsertRuleAndSync({
      key: "beta_rule",
      body: "Derived rule referencing beta token",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      sourceRefs: [`message:${m3.id}`],
    });
    expect(derived.ok).toBe(true);
    const derivedId = derived.ok ? derived.document.id : "";

    app.segmentedContext.compressRanges(session.id, [
      { startRef: m1.id, endRef: m2.id, topic: "Alpha secret summary", state: ["ALPHA_SUMMARY_CANARY"] },
      { startRef: m3.id, endRef: m4.id, topic: "Beta secret summary", state: ["BETA_SUMMARY_CANARY"] },
    ]);
    expect(app.segmentedContext.listBlocks(session.id)).toHaveLength(2);

    // 1. T5 forget via POST /api/forget with sourceRef="message:<m1.id>"
    const forgetRes = await apiJson(baseUrl, "POST", "/api/forget", {
      sourceRef: `message:${m1.id}`,
      reason: "user_requested_t5",
    });
    expect(forgetRes.status).toBe(200);
    const afterForgetBlocks = app.segmentedContext.listBlocks(session.id, { includeInactive: true });
    expect(afterForgetBlocks).toHaveLength(1);
    expect(afterForgetBlocks[0]!.topic).toBe("Beta secret summary");
    // Verify hard-deleted from state.json on disk (zero resurrection).
    const stateTextAfter1 = fs.readFileSync(app.db.statePath, "utf8");
    expect(stateTextAfter1).not.toContain("ALPHA_SUMMARY_CANARY");

    // 2. T5 privacy purge via DELETE /api/memories/:id/privacy-purge on derived memory linked to m3
    const purgeRes = await apiJson(baseUrl, "DELETE", `/api/memories/${encodeURIComponent(derivedId)}/privacy-purge`);
    expect(purgeRes.status).toBe(200);
    expect(app.segmentedContext.listBlocks(session.id, { includeInactive: true })).toHaveLength(0);
    const stateTextAfter2 = fs.readFileSync(app.db.statePath, "utf8");
    expect(stateTextAfter2).not.toContain("BETA_SUMMARY_CANARY");

    // Next turn does NOT project either scrubbed block.
    await app.runtime.sendMessage({ sessionId: session.id, content: "Check prompt cleanliness", userAuthored: true }).completion;
    const wireJoined = requests[0]!.messages.map((m) => m.content).join("\n");
    expect(wireJoined).not.toContain("ALPHA_SUMMARY_CANARY");
    expect(wireJoined).not.toContain("BETA_SUMMARY_CANARY");
  });

  test("A09 reviseMessage edit immediately scrubs compression blocks covering superseded messages", async () => {
    const requests: ModelProviderRequest[] = [];
    const app = createBootstrappedApp({ provider: makeCaptureProvider(requests), withHttpServer: true });
    const baseUrl = app.server.url;
    const session = app.db.getOrCreatePrimaryBotSession();

    const m1 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "Original step 1", dataClass: "personal" });
    const a1 = app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Reply 1", dataClass: "personal" });
    const m2 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "Original wrong assumption", dataClass: "personal" });
    const a2 = app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Reply 2", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "user", content: "Later message", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Later reply", dataClass: "personal" });

    app.segmentedContext.compressRanges(session.id, [
      { startRef: m1.id, endRef: a2.id, topic: "Wrong assumption block", state: ["STALE_ASSUMPTION_CANARY"] },
    ]);
    expect(app.segmentedContext.listBlocks(session.id)).toHaveLength(1);

    // Edit m2 via A09 revise endpoint (sync=true completes the new turn immediately).
    const revRes = await apiJson<any>(
      baseUrl,
      "POST",
      `/api/sessions/${encodeURIComponent(session.id)}/messages/${encodeURIComponent(m2.id)}/revise?sync=true`,
      { action: "edit", content: "Corrected assumption for step 2" },
    );
    expect(revRes.status).toBe(200);
    expect(revRes.data.supersededIds).toContain(m2.id);

    // Block covering m2 MUST be gone from store, state.json, AND the regenerated turn's model input!
    expect(app.segmentedContext.listBlocks(session.id, { includeInactive: true })).toHaveLength(0);
    expect(fs.readFileSync(app.db.statePath, "utf8")).not.toContain("STALE_ASSUMPTION_CANARY");
    expect(requests).toHaveLength(1);
    const modelWire = requests[0]!.messages.map((m) => m.content).join("\n");
    expect(modelWire).not.toContain("STALE_ASSUMPTION_CANARY");
    expect(modelWire).toContain("Corrected assumption for step 2");
    expect(a1.id).toBeTruthy();
  });
});

describe("Phase 2B — REST Endpoints, Validation, V05 Restricted & A06 Side-Chat Isolation", () => {
  test("all 5 /api/sessions/:id/context/* endpoints handle happy paths, 400/403/404, secrets, restricted guards, and A06 isolation", async () => {
    const requests: ModelProviderRequest[] = [];
    const app = createBootstrappedApp({ provider: makeCaptureProvider(requests), withHttpServer: true });
    const baseUrl = app.server.url;

    const main = app.db.getOrCreatePrimaryBotSession();
    const sideChat = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "Private Side Chat" });
    const workSession = app.db.createSession({ kind: "work", title: "Background Work" });

    // Seed messages in main chat (including 1 restricted message) and side chat.
    const m1 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "Main topic 1 start", dataClass: "personal" });
    const m2 = app.db.insertMessage({ sessionId: main.id, role: "assistant", content: "Main topic 1 done", dataClass: "personal" });
    const m3Restricted = app.db.insertMessage({
      sessionId: main.id,
      role: "user",
      content: "RESTRICTED_TAX_RECORD_999",
      dataClass: "restricted",
    });
    const m4 = app.db.insertMessage({ sessionId: main.id, role: "assistant", content: "Noted tax record", dataClass: "personal" });
    app.db.insertMessage({ sessionId: main.id, role: "user", content: "Main latest user turn", dataClass: "personal" });
    app.db.insertMessage({ sessionId: main.id, role: "assistant", content: "Main latest reply", dataClass: "personal" });

    const s1 = app.db.insertMessage({ sessionId: sideChat.sessionId, role: "user", content: "SIDE_SECRET_TOPIC_1", dataClass: "personal" });
    const s2 = app.db.insertMessage({ sessionId: sideChat.sessionId, role: "assistant", content: "SIDE_REPLY_1", dataClass: "personal" });
    app.db.insertMessage({ sessionId: sideChat.sessionId, role: "user", content: "Side latest turn", dataClass: "personal" });

    // 1. Missing session -> 404 on all 5 endpoints; work session -> 400.
    expect((await apiJson(baseUrl, "GET", "/api/sessions/sess_missing_404/context/outline")).status).toBe(404);
    expect((await apiJson(baseUrl, "GET", "/api/sessions/sess_missing_404/context/working-state")).status).toBe(404);
    expect((await apiJson(baseUrl, "PUT", "/api/sessions/sess_missing_404/context/working-state", { goal: "x" })).status).toBe(404);
    expect((await apiJson(baseUrl, "POST", "/api/sessions/sess_missing_404/context/compress", { ranges: [] })).status).toBe(404);
    expect((await apiJson(baseUrl, "POST", "/api/sessions/sess_missing_404/context/read", { blockId: "b00001" })).status).toBe(404);
    expect((await apiJson(baseUrl, "GET", `/api/sessions/${workSession.id}/context/outline`)).status).toBe(400);

    // 2. GET /outline validation + restricted filtering.
    expect((await apiJson(baseUrl, "GET", `/api/sessions/${main.id}/context/outline?limit=0`)).status).toBe(400);
    expect((await apiJson(baseUrl, "GET", `/api/sessions/${main.id}/context/outline?limit=abc`)).status).toBe(400);
    expect((await apiJson(baseUrl, "GET", `/api/sessions/${main.id}/context/outline?allowRestricted=maybe`)).status).toBe(400);

    const outlineDefault = await apiJson<any>(baseUrl, "GET", `/api/sessions/${main.id}/context/outline?limit=20`);
    expect(outlineDefault.status).toBe(200);
    expect(JSON.stringify(outlineDefault.data)).not.toContain("RESTRICTED_TAX_RECORD_999");

    const outlineOptIn = await apiJson<any>(baseUrl, "GET", `/api/sessions/${main.id}/context/outline?allowRestricted=true`);
    expect(outlineOptIn.status).toBe(200);
    expect(JSON.stringify(outlineOptIn.data)).toContain("RESTRICTED_TAX_RECORD_999");

    // 3. GET/PUT /working-state validation, secret rejection, and A06 isolation.
    const wsEmpty = await apiJson<any>(baseUrl, "GET", `/api/sessions/${main.id}/context/working-state`);
    expect(wsEmpty.status).toBe(200);
    expect(wsEmpty.data.workingState.goal).toBe("");

    expect((await apiJson(baseUrl, "PUT", `/api/sessions/${main.id}/context/working-state`, {})).status).toBe(400);
    expect((await apiJson(baseUrl, "PUT", `/api/sessions/${main.id}/context/working-state`, { goal: 123 })).status).toBe(400);
    expect(
      (await apiJson(baseUrl, "PUT", `/api/sessions/${main.id}/context/working-state`, {
        todos: [{ text: "x", status: "bogus" }],
      })).status,
    ).toBe(400);
    const wsSecret = await apiJson<any>(baseUrl, "PUT", `/api/sessions/${main.id}/context/working-state`, {
      goal: "Use sk-proj-1234567890abcdefghijklmnop in prod",
    });
    expect(wsSecret.status).toBe(400);
    expect(JSON.stringify(wsSecret.data)).not.toContain("sk-proj-1234567890abcdefghijklmnop");

    // Cross-session sessionId in body rejected with 403.
    const wsCross = await apiJson<any>(baseUrl, "PUT", `/api/sessions/${sideChat.sessionId}/context/working-state`, {
      sessionId: main.id,
      goal: "Hijack main",
    });
    expect(wsCross.status).toBe(403);
    expect(wsCross.data.code).toBe("A06_CROSS_SESSION_DENIED");

    const wsPut = await apiJson<any>(baseUrl, "PUT", `/api/sessions/${main.id}/context/working-state`, {
      goal: "Finish Phase 2B REST tests",
      notes: ["All 5 endpoints verified"],
      todos: [{ id: "t1", text: "Check isolation", status: "in_progress" }],
    });
    expect(wsPut.status).toBe(200);
    expect(wsPut.data.workingState.goal).toBe("Finish Phase 2B REST tests");
    expect(wsPut.data.workingState.todos).toHaveLength(1);

    // Side chat working state stays completely empty/isolated.
    const sideWs = await apiJson<any>(baseUrl, "GET", `/api/sessions/${sideChat.sessionId}/context/working-state`);
    expect(sideWs.status).toBe(200);
    expect(sideWs.data.workingState.goal).toBe("");

    // 4. POST /compress validation, secret rejection, V05 restricted guard, and partial-overlap suggestion.
    expect((await apiJson(baseUrl, "POST", `/api/sessions/${main.id}/context/compress`, { ranges: [] })).status).toBe(400);
    expect(
      (await apiJson(baseUrl, "POST", `/api/sessions/${main.id}/context/compress`, {
        ranges: [{ startRef: m1.id, endRef: m2.id, topic: "Secret", state: ["token sk-proj-1234567890abcdefghijklmnop"] }],
      })).status,
    ).toBe(400);

    // Restricted range without allowRestricted -> 403 RESTRICTED_DENIED.
    const compRestrictedBlocked = await apiJson<any>(baseUrl, "POST", `/api/sessions/${main.id}/context/compress`, {
      ranges: [{ startRef: m3Restricted.id, endRef: m4.id, topic: "Taxes", state: ["Tax notes"] }],
    });
    expect(compRestrictedBlocked.status).toBe(403);
    expect(compRestrictedBlocked.data.code).toBe("RESTRICTED_DENIED");

    // Valid compression on personal m1..m2 succeeds.
    const compOk = await apiJson<any>(baseUrl, "POST", `/api/sessions/${main.id}/context/compress`, {
      ranges: [{ startRef: m1.id, endRef: m2.id, topic: "Main topic 1", state: ["Completed topic 1"] }],
    });
    expect(compOk.status).toBe(200);
    expect(compOk.data.blocks).toHaveLength(1);
    const mainBlockId = compOk.data.blocks[0].blockId as string;

    // Valid compression on restricted range WITH allowRestricted: true preserves restricted dataClass.
    const compRestrictedOk = await apiJson<any>(baseUrl, "POST", `/api/sessions/${main.id}/context/compress`, {
      allowRestricted: true,
      ranges: [{ startRef: m3Restricted.id, endRef: m4.id, topic: "Tax summary", state: ["Tax record archived"] }],
    });
    expect(compRestrictedOk.status).toBe(200);
    expect(compRestrictedOk.data.blocks[0].dataClass).toBe("restricted");

    // Partial overlap with existing b00001 returns 400 with suggestedStartRef/suggestedEndRef.
    const compOverlap = await apiJson<any>(baseUrl, "POST", `/api/sessions/${main.id}/context/compress`, {
      allowRestricted: true,
      ranges: [{ startRef: m2.id, endRef: m4.id, topic: "Partial", state: ["Should fail"] }],
    });
    expect(compOverlap.status).toBe(400);
    expect(compOverlap.data.code).toBe("PARTIAL_BLOCK_OVERLAP");
    expect(compOverlap.data.suggestedStartRef).toBe("m00001");
    expect(compOverlap.data.suggestedEndRef).toBe("m00004");

    // 5. POST /read validation, happy path, restricted filtering, and A06 side-chat isolation!
    expect((await apiJson(baseUrl, "POST", `/api/sessions/${main.id}/context/read`, {})).status).toBe(400);
    expect(
      (await apiJson(baseUrl, "POST", `/api/sessions/${main.id}/context/read`, {
        blockId: mainBlockId,
        startRef: "m00001",
      })).status,
    ).toBe(400);
    expect(
      (await apiJson(baseUrl, "POST", `/api/sessions/${main.id}/context/read`, {
        blockId: mainBlockId,
        maxChars: 99_999,
      })).status,
    ).toBe(400);

    const readMain = await apiJson<any>(baseUrl, "POST", `/api/sessions/${main.id}/context/read`, {
      blockId: mainBlockId,
    });
    expect(readMain.status).toBe(200);
    expect(readMain.data.items).toHaveLength(2);
    expect(readMain.data.items[0].content).toBe("Main topic 1 start");

    // Reading restricted range without allowRestricted hides restricted message.
    const readRestrictedHidden = await apiJson<any>(baseUrl, "POST", `/api/sessions/${main.id}/context/read`, {
      startRef: m3Restricted.id,
      endRef: m4.id,
    });
    expect(readRestrictedHidden.status).toBe(200);
    expect(JSON.stringify(readRestrictedHidden.data)).not.toContain("RESTRICTED_TAX_RECORD_999");

    // A06 Side-chat isolation on REST routes: side chat CANNOT read or compress main chat's blockId or message IDs!
    const crossReadBlock = await apiJson<any>(baseUrl, "POST", `/api/sessions/${sideChat.sessionId}/context/read`, {
      blockId: mainBlockId,
    });
    expect(crossReadBlock.status).toBe(404);
    expect(crossReadBlock.data.code).toBe("REF_NOT_FOUND");

    const crossReadMsg = await apiJson<any>(baseUrl, "POST", `/api/sessions/${sideChat.sessionId}/context/read`, {
      startRef: m1.id,
      endRef: m2.id,
    });
    expect(crossReadMsg.status).toBe(404);
    expect(crossReadMsg.data.code).toBe("REF_NOT_FOUND");

    const crossCompress = await apiJson<any>(baseUrl, "POST", `/api/sessions/${sideChat.sessionId}/context/compress`, {
      ranges: [{ startRef: m1.id, endRef: m2.id, topic: "Cross", state: ["Nope"] }],
    });
    expect(crossCompress.status).toBe(404);
    expect(crossCompress.data.code).toBe("REF_NOT_FOUND");

    // Side chat CAN compress and read its OWN messages, while main chat CANNOT read side chat's block!
    const sideComp = await apiJson<any>(baseUrl, "POST", `/api/sessions/${sideChat.sessionId}/context/compress`, {
      ranges: [{ startRef: s1.id, endRef: s2.id, topic: "Side topic", state: ["Side note"] }],
    });
    expect(sideComp.status).toBe(200);
    const mainCrossSideRead = await apiJson<any>(baseUrl, "POST", `/api/sessions/${main.id}/context/read`, {
      startRef: s1.id,
    });
    expect(mainCrossSideRead.status).toBe(404);

    // A06 Tool-level isolation: invoking context_read_range from side chat with main's msg ID or foreign sessionId fails!
    const toolCrossMsg = await app.toolGateway.invoke(
      "context_read_range",
      { startRef: m1.id },
      { sessionId: sideChat.sessionId, channel: "web_sidechat", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(toolCrossMsg.execution.status).toBe("failed");

    const toolForeignSessionArg = await app.toolGateway.invoke(
      "working_state_update",
      { sessionId: main.id, goal: "Should be rejected by schema" },
      { sessionId: sideChat.sessionId, channel: "web_sidechat", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(toolForeignSessionArg.execution.status).toBe("failed");

    // Verify main working state did NOT leak into side chat turn, and side chat working state stays isolated.
    await app.runtime.sendMessage({ sessionId: sideChat.sessionId, content: "Side chat check", userAuthored: true }).completion;
    expect(requests).toHaveLength(1);
    expect(requests[0]!.messages.at(-1)!.content).not.toContain("Finish Phase 2B REST tests");
  });

  test("regression #1: A09 retry/regenerate invalidates block ending on trigger user message and preserves [TURN CONTEXT]", async () => {
    const requests: ModelProviderRequest[] = [];
    const app = createBootstrappedApp({ provider: makeCaptureProvider(requests), withHttpServer: true });
    const baseUrl = app.server.url;
    const session = app.db.getOrCreatePrimaryBotSession();

    const m1 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "First question", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "First reply", dataClass: "personal" });
    // Set working state during Turn 1 (predating m2/a2/m3) so [TURN CONTEXT] MUST remain on the regenerated turn.
    app.segmentedContext.updateWorkingState(session.id, {
      goal: "MUST_KEEP_TURN_CONTEXT_ON_REGEN",
    });
    const m2 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "RETRY_TARGET_PROMPT_2", dataClass: "personal" });
    const a2 = app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Old reply 2", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "user", content: "Later turn 3", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Later reply 3", dataClass: "personal" });

    // Compress m1..m2 (ending on user message m2; valid because a2 has no toolTrace and m3 is latest user).
    app.segmentedContext.compressRanges(session.id, [
      { startRef: m1.id, endRef: m2.id, topic: "Prefix ending on m2", state: ["BLOCK_ENDING_ON_M2_CANARY"] },
    ]);

    // Regenerate a2: supersedes [a2, m3, a3], making m2 the latest user turn!
    const regenRes = await apiJson<any>(
      baseUrl,
      "POST",
      `/api/sessions/${encodeURIComponent(session.id)}/messages/${encodeURIComponent(a2.id)}/revise?sync=true`,
      { action: "regenerate" },
    );
    expect(regenRes.status).toBe(200);
    // Block covering m2 MUST be scrubbed immediately from store & state.json.
    expect(app.segmentedContext.listBlocks(session.id, { includeInactive: true })).toHaveLength(0);
    expect(fs.readFileSync(app.db.statePath, "utf8")).not.toContain("BLOCK_ENDING_ON_M2_CANARY");

    // Retried turn MUST send m2 verbatim AND preserve [TURN CONTEXT] + [WORKING STATE]!
    expect(requests).toHaveLength(1);
    const tailUser = requests[0]!.messages.at(-1)!.content;
    expect(tailUser).toContain("RETRY_TARGET_PROMPT_2");
    expect(tailUser).toContain("[TURN CONTEXT");
    expect(tailUser).toContain("MUST_KEEP_TURN_CONTEXT_ON_REGEN");
    expect(requests[0]!.messages.map((m) => m.content).join("\n")).not.toContain("BLOCK_ENDING_ON_M2_CANARY");
  });

  test("regression #2: V05 restricted working_state in personal session never leaks or downgrades across turns, tools, or REST", async () => {
    const requests: ModelProviderRequest[] = [];
    let wroteRestrictedState = false;
    const app = createBootstrappedApp({
      provider: makeCaptureProvider(requests, (req) => {
        const lastUser = req.messages.at(-1)?.content ?? "";
        if (lastUser.includes("SAVE_RESTRICTED_WS") && !wroteRestrictedState) {
          wroteRestrictedState = true;
          return {
            text: "",
            toolCalls: [
              {
                callId: "call_ws_restricted",
                name: "working_state_update",
                argumentsJson: JSON.stringify({
                  goal: "RESTRICTED_CROSS_TURN_GOAL_CANARY",
                  notes: ["Private medical detail"],
                }),
              },
            ],
          };
        }
        return { text: "ok" };
      }),
      withHttpServer: true,
    });
    const baseUrl = app.server.url;
    const session = app.db.getOrCreatePrimaryBotSession();

    // Turn 1: restricted turn inside a personal session invokes working_state_update -> persisted with dataClass="restricted".
    const restrictedTurn = await app.runtime.sendMessage({
      sessionId: session.id,
      content: "SAVE_RESTRICTED_WS",
      dataClass: "restricted",
      allowRestrictedModelEgress: true,
      userAuthored: true,
    }).completion;
    expect(restrictedTurn.toolExecutions.some((e) => e.toolName === "working_state_update" && e.status === "completed")).toBe(true);
    expect(app.segmentedContext.getWorkingState(session.id).dataClass).toBe("restricted");

    // Turn 2: subsequent non-restricted turn MUST NOT receive the restricted working_state in [TURN CONTEXT].
    await app.runtime.sendMessage({
      sessionId: session.id,
      content: "Normal casual follow-up",
      dataClass: "personal",
      userAuthored: true,
    }).completion;
    const casualReqJoined = requests.at(-1)!.messages.map((m) => m.content).join("\n");
    expect(casualReqJoined).not.toContain("RESTRICTED_CROSS_TURN_GOAL_CANARY");

    // REST GET/PUT working-state without allowRestricted MUST fail with 403 RESTRICTED_DENIED.
    const restGetBlocked = await apiJson<any>(baseUrl, "GET", `/api/sessions/${session.id}/context/working-state`);
    expect(restGetBlocked.status).toBe(403);
    expect(restGetBlocked.data.code).toBe("RESTRICTED_DENIED");
    expect(JSON.stringify(restGetBlocked.data)).not.toContain("RESTRICTED_CROSS_TURN_GOAL_CANARY");

    const restPutBlocked = await apiJson<any>(baseUrl, "PUT", `/api/sessions/${session.id}/context/working-state`, {
      notes: ["Attempting non-restricted merge"],
    });
    expect(restPutBlocked.status).toBe(403);
    expect(restPutBlocked.data.code).toBe("RESTRICTED_DENIED");

    // Non-restricted tool invocation of working_state_update MUST fail with RESTRICTED_DENIED.
    const toolBlocked = await app.toolGateway.invoke(
      "working_state_update",
      { notes: ["Non-restricted overwrite attempt"] },
      { sessionId: session.id, channel: session.channel, contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(toolBlocked.execution.status).toBe("failed");

    // Explicit allowRestricted=true on REST GET succeeds and preserves dataClass="restricted".
    const restGetAllowed = await apiJson<any>(
      baseUrl,
      "GET",
      `/api/sessions/${session.id}/context/working-state?allowRestricted=true`,
    );
    expect(restGetAllowed.status).toBe(200);
    expect(restGetAllowed.data.workingState.dataClass).toBe("restricted");
    expect(restGetAllowed.data.workingState.goal).toBe("RESTRICTED_CROSS_TURN_GOAL_CANARY");

    // Turn 3: restricted opted-in turn DOES receive the restricted working_state.
    await app.runtime.sendMessage({
      sessionId: session.id,
      content: "Opted-in restricted turn",
      dataClass: "personal",
      allowRestrictedModelEgress: true,
      userAuthored: true,
    }).completion;
    expect(requests.at(-1)!.messages.at(-1)!.content).toContain("RESTRICTED_CROSS_TURN_GOAL_CANARY");

    // Clear with allowRestricted: true succeeds and resets sensitivity cleanly.
    const clearRes = await apiJson<any>(baseUrl, "PUT", `/api/sessions/${session.id}/context/working-state`, {
      clear: true,
      allowRestricted: true,
    });
    expect(clearRes.status).toBe(200);
    expect((await apiJson(baseUrl, "GET", `/api/sessions/${session.id}/context/working-state`)).status).toBe(200);
  });

  test("regression #3: item-level T5 revoke/purge with session:<sid> provenance preserves unrelated compression blocks", async () => {
    const app = createBootstrappedApp({ withHttpServer: true });
    const baseUrl = app.server.url;
    const session = app.db.getOrCreatePrimaryBotSession();

    const m1 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "Topic 1 prompt", dataClass: "personal" });
    const a1 = app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Topic 1 answer", dataClass: "personal" });
    const m2 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "Topic 2 prompt", dataClass: "personal" });
    const a2 = app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "Topic 2 answer", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "user", content: "Latest user message", dataClass: "personal" });

    app.segmentedContext.compressRanges(session.id, [
      { startRef: m1.id, endRef: a1.id, topic: "Block 1", state: ["BLOCK_1_STATE"] },
      { startRef: m2.id, endRef: a2.id, topic: "Block 2", state: ["BLOCK_2_STATE"] },
    ]);
    expect(app.segmentedContext.listBlocks(session.id)).toHaveLength(2);

    // Create 2 items carrying session:<primarySessionId> provenance (like legacy migrated memories) and 1 item tied to message:m1 + session:<sid>.
    const legacy1 = app.cognitiveIndex.upsertRuleAndSync({
      key: "legacy_session_rule_1",
      body: "Legacy rule with session provenance only",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      sourceRefs: [`session:${session.id}`],
    });
    const legacy2 = app.cognitiveIndex.upsertRuleAndSync({
      key: "legacy_session_rule_2",
      body: "Second legacy rule with session provenance only",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      sourceRefs: [`session:${session.id}`],
    });
    const targeted = app.cognitiveIndex.upsertRuleAndSync({
      key: "targeted_msg_rule",
      body: "Rule derived from m1 plus session provenance",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      sourceRefs: [`message:${m1.id}`, `session:${session.id}`],
    });
    expect(legacy1.ok && legacy2.ok && targeted.ok).toBe(true);

    // Item-level privacy-purge and /api/forget { itemId } with session:<sid> MUST NOT wipe unrelated compression blocks!
    const purgeLegacy1 = await apiJson(
      baseUrl,
      "DELETE",
      `/api/memories/${encodeURIComponent(legacy1.ok ? legacy1.document.id : "")}/privacy-purge`,
    );
    expect(purgeLegacy1.status).toBe(200);
    expect(app.segmentedContext.listBlocks(session.id)).toHaveLength(2);

    const forgetLegacy2 = await apiJson(baseUrl, "POST", "/api/forget", {
      itemId: legacy2.ok ? legacy2.document.id : "",
      reason: "item_only_revoke",
    });
    expect(forgetLegacy2.status).toBe(200);
    expect(app.segmentedContext.listBlocks(session.id)).toHaveLength(2);

    // Revoking item with message:m1 + session:<sid> scrubs ONLY Block 1 (covering m1), keeping Block 2 intact!
    const delTargeted = await apiJson(
      baseUrl,
      "DELETE",
      `/api/rules/${encodeURIComponent(targeted.ok ? targeted.document.id : "")}`,
    );
    expect(delTargeted.status).toBe(200);
    const remaining = app.segmentedContext.listBlocks(session.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.topic).toBe("Block 2");

    // Explicit source-level session purge POST /api/forget { sourceRef: "session:<sid>" } DOES scrub remaining session blocks!
    const purgeSession = await apiJson(baseUrl, "POST", "/api/forget", {
      sourceRef: `session:${session.id}`,
      reason: "explicit_session_source_purge",
    });
    expect(purgeSession.status).toBe(200);
    expect(app.segmentedContext.listBlocks(session.id, { includeInactive: true })).toHaveLength(0);
  });

  test("Finding #1 (P1): T5 POST /api/forget (session:<sid>, message:<id>, matchText) scrubs working_state with zero resurrection and preserves item-level session provenance isolation", async () => {
    const requests: ModelProviderRequest[] = [];
    let toolWritten = false;
    const app = createBootstrappedApp({
      provider: makeCaptureProvider(requests, (req) => {
        const lastUser = req.messages.at(-1)?.content ?? "";
        if (lastUser.includes("SAVE_PRIVATE_WS_MSG") && !toolWritten) {
          toolWritten = true;
          return {
            text: "",
            toolCalls: [
              {
                callId: "call_ws_t5_msg",
                name: "working_state_update",
                argumentsJson: JSON.stringify({
                  goal: "PRIVATE_MSG_DERIVED_GOAL_CANARY",
                  notes: ["Derived from user turn"],
                }),
              },
            ],
          };
        }
        return { text: "ok" };
      }),
      withHttpServer: true,
    });
    const baseUrl = app.server.url;
    const main = app.db.getOrCreatePrimaryBotSession();
    const side = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "Side Isolation" });

    // Keep an independent working state in side chat to verify A06 isolation during main purges.
    app.segmentedContext.updateWorkingState(side.sessionId, {
      goal: "SIDE_CHAT_UNRELATED_SURVIVOR_GOAL",
    });

    // 1. Tool-authored working_state in Turn 1 -> T5 forget by sourceRef="message:<userMessage.id>" MUST scrub it.
    const turn1 = app.runtime.sendMessage({
      sessionId: main.id,
      content: "SAVE_PRIVATE_WS_MSG please track this",
      userAuthored: true,
    });
    await turn1.completion;
    expect(app.segmentedContext.getWorkingState(main.id).goal).toBe("PRIVATE_MSG_DERIVED_GOAL_CANARY");

    const forgetMsgRes = await apiJson(baseUrl, "POST", "/api/forget", {
      sourceRef: `message:${turn1.userMessage.id}`,
      reason: "t5_forget_message_ws",
    });
    expect(forgetMsgRes.status).toBe(200);
    expect(app.segmentedContext.getWorkingState(main.id).goal).toBe("");
    expect(fs.readFileSync(app.db.statePath, "utf8")).not.toContain("PRIVATE_MSG_DERIVED_GOAL_CANARY");
    expect(app.segmentedContext.getWorkingState(side.sessionId).goal).toBe("SIDE_CHAT_UNRELATED_SURVIVOR_GOAL");

    // Next turn MUST NOT resurrect forgotten working state.
    await app.runtime.sendMessage({ sessionId: main.id, content: "After message forget", userAuthored: true }).completion;
    expect(requests.at(-1)!.messages.map((m) => m.content).join("\n")).not.toContain("PRIVATE_MSG_DERIVED_GOAL_CANARY");

    // 2. matchText scrubbing: removes matching note while preserving unrelated goal/notes, then wipes goal when goal matches.
    await apiJson(baseUrl, "PUT", `/api/sessions/${main.id}/context/working-state`, {
      goal: "Main active workspace goal",
      notes: ["Keep safe note", "Contain FORGET_MATCH_NOTE_CANARY detail"],
      todos: [
        { id: "t_safe", text: "Keep safe todo", status: "pending" },
        { id: "t_drop", text: "Drop FORGET_MATCH_NOTE_CANARY todo", status: "pending" },
      ],
    });
    const forgetMatchNote = await apiJson(baseUrl, "POST", "/api/forget", {
      matchText: "forget_match_note_canary",
      reason: "t5_match_text_scrub",
    });
    expect(forgetMatchNote.status).toBe(200);
    const wsAfterNoteScrub = app.segmentedContext.getWorkingState(main.id);
    expect(wsAfterNoteScrub.goal).toBe("Main active workspace goal");
    expect(wsAfterNoteScrub.notes).toEqual(["Keep safe note"]);
    expect(wsAfterNoteScrub.todos.map((t) => t.id)).toEqual(["t_safe"]);
    expect(fs.readFileSync(app.db.statePath, "utf8")).not.toContain("FORGET_MATCH_NOTE_CANARY");

    // Item-level forget carrying `session:<main.id>` provenance MUST NOT wipe unrelated working_state (regression #3 invariant!).
    const sessionProvRule = app.cognitiveIndex.upsertRuleAndSync({
      key: "item_with_session_prov_ws",
      body: "Legacy unrelated rule text",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      sourceRefs: [`session:${main.id}`],
    });
    expect(sessionProvRule.ok).toBe(true);
    const forgetItemRes = await apiJson(baseUrl, "POST", "/api/forget", {
      itemId: sessionProvRule.ok ? sessionProvRule.document.id : "",
      reason: "item_level_only",
    });
    expect(forgetItemRes.status).toBe(200);
    expect(app.segmentedContext.getWorkingState(main.id).goal).toBe("Main active workspace goal");

    // 3. Explicit source-level session purge POST /api/forget { sourceRef: "session:<main.id>" } scrubs working_state AND blocks!
    const forgetSessionRes = await apiJson(baseUrl, "POST", "/api/forget", {
      sourceRef: `session:${main.id}`,
      reason: "t5_explicit_session_purge",
    });
    expect(forgetSessionRes.status).toBe(200);
    expect(app.segmentedContext.getWorkingState(main.id).goal).toBe("");
    expect(fs.readFileSync(app.db.statePath, "utf8")).not.toContain("Main active workspace goal");
    // Side chat remains completely unaffected.
    expect(app.segmentedContext.getWorkingState(side.sessionId).goal).toBe("SIDE_CHAT_UNRELATED_SURVIVOR_GOAL");

    await app.runtime.sendMessage({ sessionId: main.id, content: "After session purge", userAuthored: true }).completion;
    const afterPurgePrompt = requests.at(-1)!.messages.map((m) => m.content).join("\n");
    expect(afterPurgePrompt).not.toContain("Main active workspace goal");
    expect(afterPurgePrompt).not.toContain("FORGET_MATCH_NOTE_CANARY");
  });

  test("Finding #1 (P1): A09 reviseMessage edit/regenerate invalidates working_state derived from superseded turns", async () => {
    const requests: ModelProviderRequest[] = [];
    let turn2WroteWs = false;
    const app = createBootstrappedApp({
      provider: makeCaptureProvider(requests, (req) => {
        const lastUser = req.messages.at(-1)?.content ?? "";
        if (lastUser.includes("TURN2_WRONG_PLAN") && !turn2WroteWs) {
          turn2WroteWs = true;
          return {
            text: "",
            toolCalls: [
              {
                callId: "call_ws_wrong_plan",
                name: "working_state_update",
                argumentsJson: JSON.stringify({
                  goal: "SUPERSEDED_WRONG_PLAN_WS_CANARY",
                  notes: ["Derived from wrong turn 2"],
                }),
              },
            ],
          };
        }
        return { text: "ok" };
      }),
      withHttpServer: true,
    });
    const baseUrl = app.server.url;
    const session = app.db.getOrCreatePrimaryBotSession();

    await app.runtime.sendMessage({ sessionId: session.id, content: "Turn 1 baseline", userAuthored: true }).completion;
    const turn2 = app.runtime.sendMessage({
      sessionId: session.id,
      content: "TURN2_WRONG_PLAN set working state",
      userAuthored: true,
    });
    await turn2.completion;
    expect(app.segmentedContext.getWorkingState(session.id).goal).toBe("SUPERSEDED_WRONG_PLAN_WS_CANARY");

    // Edit Turn 2 via A09 reviseMessage -> supersedes turn2.userMessage + assistant reply and invalidates working_state!
    const editRes = await apiJson<any>(
      baseUrl,
      "POST",
      `/api/sessions/${encodeURIComponent(session.id)}/messages/${encodeURIComponent(turn2.userMessage.id)}/revise?sync=true`,
      { action: "edit", content: "TURN2_CORRECTED_PLAN" },
    );
    expect(editRes.status).toBe(200);
    expect(app.segmentedContext.getWorkingState(session.id).goal).toBe("");
    expect(fs.readFileSync(app.db.statePath, "utf8")).not.toContain("SUPERSEDED_WRONG_PLAN_WS_CANARY");
    const revisedPrompt = requests.at(-1)!.messages.map((m) => m.content).join("\n");
    expect(revisedPrompt).toContain("TURN2_CORRECTED_PLAN");
    expect(revisedPrompt).not.toContain("SUPERSEDED_WRONG_PLAN_WS_CANARY");
  });

  test("Finding #1 (P1): T6 manifest restore enforces source:session:<sid> tombstones across BOTH compression blocks and working_state", async () => {
    const requests: ModelProviderRequest[] = [];
    const app = createBootstrappedApp({ provider: makeCaptureProvider(requests), withHttpServer: true });
    const baseUrl = app.server.url;
    const main = app.db.getOrCreatePrimaryBotSession();
    const side = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "Surviving Side Chat" });

    // Seed blocks + working states in both main and side chat BEFORE manifest backup.
    const m1 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "Main early prompt", dataClass: "personal" });
    const a1 = app.db.insertMessage({ sessionId: main.id, role: "assistant", content: "Main early reply", dataClass: "personal" });
    app.db.insertMessage({ sessionId: main.id, role: "user", content: "Main tail", dataClass: "personal" });
    app.segmentedContext.compressRanges(main.id, [
      { startRef: m1.id, endRef: a1.id, topic: "Main pre-backup block", state: ["MAIN_TOMBSTONED_BLOCK_CANARY"] },
    ]);
    app.segmentedContext.updateWorkingState(main.id, {
      goal: "MAIN_TOMBSTONED_WS_CANARY",
      notes: ["Should never resurrect after T6 restore"],
    });

    const s1 = app.db.insertMessage({ sessionId: side.sessionId, role: "user", content: "Side early prompt", dataClass: "personal" });
    const sa1 = app.db.insertMessage({ sessionId: side.sessionId, role: "assistant", content: "Side early reply", dataClass: "personal" });
    app.db.insertMessage({ sessionId: side.sessionId, role: "user", content: "Side tail", dataClass: "personal" });
    app.segmentedContext.compressRanges(side.sessionId, [
      { startRef: s1.id, endRef: sa1.id, topic: "Side matched block", state: ["SIDE_SURVIVING_BLOCK_CANARY"] },
    ]);
    app.segmentedContext.updateWorkingState(side.sessionId, {
      goal: "SIDE_SURVIVING_WS_CANARY",
    });

    // Also add an item-level rule with `session:<side.sessionId>` provenance so we prove item-level tombstones don't wipe side on restore.
    const sideItem = app.cognitiveIndex.upsertRuleAndSync({
      key: "side_item_session_prov",
      body: "Side item to revoke without wiping side session",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      sourceRefs: [`session:${side.sessionId}`],
    });
    expect(sideItem.ok).toBe(true);

    // 1. Create consistent T6 manifest backup (captures state.json with both sessions' blocks & working states).
    const backupRes = await apiJson<any>(baseUrl, "POST", "/api/backups/manifest", { reason: "before_session_forget" });
    expect(backupRes.status).toBe(201);
    const snapshotDir = backupRes.data.snapshot.snapshotDir as string;

    // 2. Forget main via explicit `sourceRef: "session:<main.id>"` (writes `source:session:<main.id>` to external revocations.jsonl)
    //    and revoke `sideItem` at item-level only.
    expect((await apiJson(baseUrl, "POST", "/api/forget", { sourceRef: `session:${main.id}`, reason: "t5_session_purge" })).status).toBe(200);
    expect((await apiJson(baseUrl, "POST", "/api/forget", { itemId: sideItem.ok ? sideItem.document.id : "", reason: "item_revoke" })).status).toBe(200);

    // 3. Restore T6 manifest backup -> MUST scrub main's blocks + working_state via `source:session:<main.id>` tombstone,
    //    while preserving side's matched backup block + working_state!
    const restoreRes = await apiJson<any>(baseUrl, "POST", "/api/backups/manifest/restore", { snapshotDir });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.data.result.ok).toBe(true);

    expect(app.segmentedContext.listBlocks(main.id, { includeInactive: true })).toHaveLength(0);
    expect(app.segmentedContext.getWorkingState(main.id).goal).toBe("");
    const diskState = fs.readFileSync(app.db.statePath, "utf8");
    expect(diskState).not.toContain("MAIN_TOMBSTONED_BLOCK_CANARY");
    expect(diskState).not.toContain("MAIN_TOMBSTONED_WS_CANARY");

    // Side chat's matched manifest state survived intact!
    expect(app.segmentedContext.listBlocks(side.sessionId)).toHaveLength(1);
    expect(app.segmentedContext.listBlocks(side.sessionId)[0]!.state).toEqual(["SIDE_SURVIVING_BLOCK_CANARY"]);
    expect(app.segmentedContext.getWorkingState(side.sessionId).goal).toBe("SIDE_SURVIVING_WS_CANARY");

    // Clear restore pause and verify next turn in main receives zero resurrected content.
    expect((await apiJson(baseUrl, "POST", "/api/system/clear-restore-pause")).status).toBe(200);
    await app.runtime.sendMessage({ sessionId: main.id, content: "Post-restore check", userAuthored: true }).completion;
    const wire = requests.at(-1)!.messages.map((m) => m.content).join("\n");
    expect(wire).not.toContain("MAIN_TOMBSTONED_BLOCK_CANARY");
    expect(wire).not.toContain("MAIN_TOMBSTONED_WS_CANARY");
  });

  test("Finding #2 (P1): Legacy POST /api/backups/restore (SQLite-only) clears post-backup context_segments_v1 & context_working_state_v1 from state.json", async () => {
    const requests: ModelProviderRequest[] = [];
    const app = createBootstrappedApp({ provider: makeCaptureProvider(requests), withHttpServer: true });
    const baseUrl = app.server.url;
    const main = app.db.getOrCreatePrimaryBotSession();

    // T=1: Initial state before legacy SQLite-only backup.
    const m1 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "T1_BASELINE_USER_MSG", dataClass: "personal" });
    const a1 = app.db.insertMessage({ sessionId: main.id, role: "assistant", content: "T1_BASELINE_ASSISTANT_MSG", dataClass: "personal" });

    const sqlBackupRes = await apiJson<any>(baseUrl, "POST", "/api/backups", { reason: "t1_sqlite_only" });
    expect(sqlBackupRes.status).toBe(201);
    const backupFilename = path.basename(sqlBackupRes.data.backup.path as string);

    // T=2 (post-backup): Add future messages, compression blocks, and working states in BOTH main AND a new post-backup session!
    const m2 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "T2_FUTURE_MSG", dataClass: "personal" });
    const a2 = app.db.insertMessage({ sessionId: main.id, role: "assistant", content: "T2_FUTURE_REPLY", dataClass: "personal" });
    app.db.insertMessage({ sessionId: main.id, role: "user", content: "T2_LATEST_USER", dataClass: "personal" });
    app.segmentedContext.compressRanges(main.id, [
      { startRef: m1.id, endRef: a1.id, topic: "Post-backup compression block", state: ["POST_BACKUP_SEG_LEAK_CANARY"] },
    ]);
    app.segmentedContext.updateWorkingState(main.id, {
      goal: "POST_BACKUP_WS_LEAK_CANARY",
      notes: ["Future note created after SQLite backup"],
    });

    const futureSide = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "Post-backup session" });
    const fm1 = app.db.insertMessage({ sessionId: futureSide.sessionId, role: "user", content: "Future side 1", dataClass: "personal" });
    const fa1 = app.db.insertMessage({ sessionId: futureSide.sessionId, role: "assistant", content: "Future side reply", dataClass: "personal" });
    app.db.insertMessage({ sessionId: futureSide.sessionId, role: "user", content: "Future side latest", dataClass: "personal" });
    app.segmentedContext.compressRanges(futureSide.sessionId, [
      { startRef: fm1.id, endRef: fa1.id, topic: "Future session block", state: ["FUTURE_ORPHAN_SEG_CANARY"] },
    ]);
    app.segmentedContext.updateWorkingState(futureSide.sessionId, {
      goal: "FUTURE_ORPHAN_WS_CANARY",
    });
    expect(m2.id && a2.id).toBeTruthy();

    // T=3: Legacy SQLite-only restore -> MUST wipe all post-backup context_segments_v1:* and context_working_state_v1:*!
    const restoreRes = await apiJson<any>(baseUrl, "POST", "/api/backups/restore", { filename: backupFilename });
    expect(restoreRes.status).toBe(200);

    // Raw SQLite messages from T=1 remain 100% intact (and T=2 messages are rolled back).
    const restoredMsgs = app.db.listMessages(main.id);
    expect(restoredMsgs.map((m) => m.content)).toEqual(["T1_BASELINE_USER_MSG", "T1_BASELINE_ASSISTANT_MSG"]);

    // ZERO post-backup segments or working states survive in memory OR state.json on disk!
    expect(app.segmentedContext.listBlocks(main.id, { includeInactive: true })).toHaveLength(0);
    expect(app.segmentedContext.getWorkingState(main.id).goal).toBe("");
    expect(app.segmentedContext.listBlocks(futureSide.sessionId, { includeInactive: true })).toHaveLength(0);
    expect(app.segmentedContext.getWorkingState(futureSide.sessionId).goal).toBe("");

    const diskState = fs.readFileSync(app.db.statePath, "utf8");
    expect(diskState).not.toContain("POST_BACKUP_SEG_LEAK_CANARY");
    expect(diskState).not.toContain("POST_BACKUP_WS_LEAK_CANARY");
    expect(diskState).not.toContain("FUTURE_ORPHAN_SEG_CANARY");
    expect(diskState).not.toContain("FUTURE_ORPHAN_WS_CANARY");
    expect(diskState).not.toContain("context_segments_v1:");
    expect(diskState).not.toContain("context_working_state_v1:");

    // Clear restore pause and run a turn on restored DB -> ZERO post-backup working_state or <compressed_segment> leaks!
    expect((await apiJson(baseUrl, "POST", "/api/system/clear-restore-pause")).status).toBe(200);
    await app.runtime.sendMessage({ sessionId: main.id, content: "Fresh turn on restored DB", userAuthored: true }).completion;
    const wire = requests.at(-1)!.messages.map((m) => m.content).join("\n");
    expect(wire).toContain("T1_BASELINE_USER_MSG");
    expect(wire).not.toContain("POST_BACKUP_SEG_LEAK_CANARY");
    expect(wire).not.toContain("POST_BACKUP_WS_LEAK_CANARY");
    expect(wire).not.toContain("<compressed_segment");
    expect(wire).not.toContain("[WORKING STATE");
  });
});
