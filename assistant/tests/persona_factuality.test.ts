import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ACP_AGENTS_CONTRACT_END,
  ACP_AGENTS_CONTRACT_START,
  formatAcpAgentsContractBlock,
  IdentityStore,
  NEUTRAL_WORK_SESSION_INSTRUCTIONS,
  prependAcpAgentsContract,
} from "../src/agent/identity/identity_store.ts";
import { buildStaticInstructions } from "../src/agent/core/context_builder.ts";
import type { TaskExecutionRequest, TaskExecutor } from "../src/agent/extensions/types.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { AssistantRuntime, COMPANION_PROTOCOL_PREFIX } from "../src/agent/core/turn_loop.ts";
import { WorkSessionManager } from "../src/agent/execution/work_sessions.ts";
import { BudgetLedger } from "../src/kernel/gateway.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { KernelGateway } from "../src/kernel/gateway.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import type { ModelProvider, ModelProviderRequest } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Identity Factuality Regression & Companion/Worker Split", () => {
  test("Work sessions stay strictly neutral while Bot sessions keep factuality guardrail and surface egress errors honestly", async () => {
    const dataDir = makeTempDir("pa-identity-reg-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const ledger = new SideEffectLedger(db);
    const identity = new IdentityStore(db, ledger);

    // Extreme scatterbrained/playful STYLE fixture must never override neutral Work execution or Kernel egress honesty
    identity.update("STYLE.md", "平时聊天迷迷糊糊，爱开玩笑，粗心打哈哈。", "user_ui");

    const workPrompt = identity.compileSystemInstructions(NEUTRAL_WORK_SESSION_INSTRUCTIONS, "work");
    expect(workPrompt).toContain("[EXECUTION & FACTUALITY PROTOCOL — INVARIABLE]");
    expect(workPrompt).toContain("[WORK SESSION MODE — NEUTRAL EXECUTION]");
    expect(workPrompt).not.toContain("迷迷糊糊");
    expect(workPrompt).not.toContain("粗心");

    const botPrompt = identity.compileSystemInstructions(COMPANION_PROTOCOL_PREFIX, "bot");
    expect(botPrompt).toContain("[COMPANION FACTUALITY GUARDRAIL]");
    expect(botPrompt).toContain("never fabricate tool runs, file edits, or external side effects");

    const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1 });
    const gateway = new KernelGateway({
      db,
      budget,
      provider: new MockModelProvider({ chunkDelayMs: 0 }),
      maxOutputTokensCap: 512,
    });
    const runtime = new AssistantRuntime({ db, gateway, identityStore: identity });
    const botSession = db.createSession({ kind: "bot", title: "日常" });

    const turn = runtime.sendMessage({
      sessionId: botSession.id,
      content: "未经授权发送受限隐私数据",
      dataClass: "restricted",
    });
    const result = await turn.completion;
    expect(result.assistantMessage.status).toBe("error");
    expect(result.assistantMessage.content).toContain("数据出站拦截");
    db.close();
  });

  test("IdentityStore separates Companion persona from Worker AGENTS.md and Companion digests full Worker output", async () => {
    const dataDir = makeTempDir("pa-companion-worker-split-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const ledger = new SideEffectLedger(db);
    const identity = new IdentityStore(db, ledger);

    const botPrompt = identity.compileSystemInstructions(COMPANION_PROTOCOL_PREFIX, "bot");
    expect(botPrompt).toContain("[SOUL.md]");
    expect(botPrompt).toContain("[STYLE.md]");
    expect(botPrompt).toContain("[USER.md]");
    expect(botPrompt).toContain("[COMPANION FACTUALITY GUARDRAIL]");
    expect(botPrompt).not.toContain("[AGENTS.md]");
    expect(botPrompt).not.toContain("[LOW-PRIORITY COGNITIVE MATERIAL");

    const workPrompt = identity.compileSystemInstructions(NEUTRAL_WORK_SESSION_INSTRUCTIONS, "work");
    expect(workPrompt).toContain("[AGENTS.md]");
    expect(workPrompt).toContain("[WORK SESSION MODE — NEUTRAL EXECUTION]");
    expect(workPrompt).not.toContain("[SOUL.md]");
    expect(workPrompt).not.toContain("[STYLE.md]");
    expect(workPrompt).not.toContain("[USER.md]");

    const captured: ModelProviderRequest[] = [];
    const provider: ModelProvider = {
      name: "split-capture",
      model: "test",
      isMock: true,
      async *stream(req) {
        captured.push(req);
        const text = req.instructions.includes("[WORK SESSION MODE")
          ? "完整调研结果：发现 3 个关键瓶颈，核心指标提升 42%。"
          : "我帮你把调研跑完了，一共定位到 3 个关键瓶颈，核心指标能提升 42%，报告我也存好了。";
        yield { type: "completed", text, usage: { inputTokens: 30, cachedTokens: 0, outputTokens: 15, estimatedCostUsd: 0 } };
      },
    };
    const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1 });
    const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 512 });
    const runtime = new AssistantRuntime({ db, gateway, identityStore: identity });
    const workMgr = new WorkSessionManager(db, ledger, runtime, gateway, identity);

    const botSession = db.createSession({ kind: "bot", title: "主对话" });
    const { completion } = workMgr.spawnWorkSession({
      parentSessionId: botSession.id,
      title: "性能调研",
      goal: "分析系统瓶颈",
      fromCompanionTool: true,
    });
    await completion;
    await workMgr.flushPendingDeliveries();

    expect(captured).toHaveLength(2);
    expect(captured[0]!.instructions).toContain("[WORK SESSION MODE — NEUTRAL EXECUTION]");
    expect(captured[1]!.instructions).toContain("[WORKER RESULT HANDOFF]");
    const handoffMsg = captured[1]!.messages.at(-1)?.content ?? "";
    expect(handoffMsg).toContain("发现 3 个关键瓶颈，核心指标提升 42%");

    const parentMsgs = db.listMessages(botSession.id);
    // No robotic spawn announcement when spawned from Companion tool; only the Companion-digested final report!
    expect(parentMsgs).toHaveLength(1);
    expect(parentMsgs[0]!.content).toContain("3 个关键瓶颈");
    expect(parentMsgs[0]!.content).not.toContain("详细真实状态见上方结构化事实卡片");
    expect(parentMsgs[0]!.metadata.factCard?.kind).toBe("work_session");
    db.close();
  });

  test("Immutable Kernel Protocol strictly precedes user-configurable identity docs and non-full_trust strips USER.md", () => {
    const dataDir = makeTempDir("pa-authority-order-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const ledger = new SideEffectLedger(db);
    const identity = new IdentityStore(db, ledger);
    identity.update("USER.md", "# 用户画像\n- 住在上海，偏好极简结论。\n", "user_ui");

    const { instructions: fullTrust } = buildStaticInstructions({
      identityStore: identity,
      dataDir,
      sessionKind: "bot",
      scope: "full_trust",
    });
    const kernelIdx = fullTrust.indexOf("[EXECUTION & FACTUALITY PROTOCOL — INVARIABLE]");
    const guardrailIdx = fullTrust.indexOf("[COMPANION FACTUALITY GUARDRAIL]");
    const userLayerIdx = fullTrust.indexOf("[USER-CONFIGURABLE IDENTITY — SUBORDINATE TO KERNEL PROTOCOL]");
    const soulIdx = fullTrust.indexOf("[SOUL.md]");
    const userIdx = fullTrust.indexOf("[USER.md]");
    const cardsIdx = fullTrust.indexOf("[INLINE SEMANTIC CARDS & MERMAID DIAGRAMS]");
    expect(kernelIdx).toBe(0);
    expect(guardrailIdx).toBeGreaterThan(kernelIdx);
    expect(userLayerIdx).toBeGreaterThan(guardrailIdx);
    expect(soulIdx).toBeGreaterThan(userLayerIdx);
    expect(userIdx).toBeGreaterThan(soulIdx);
    expect(cardsIdx).toBeGreaterThan(userIdx);
    expect(fullTrust).toContain("住在上海");

    const { instructions: publicOnly } = buildStaticInstructions({
      identityStore: identity,
      dataDir,
      sessionKind: "bot",
      scope: "public_only",
    });
    expect(publicOnly).toContain("[EXECUTION & FACTUALITY PROTOCOL — INVARIABLE]");
    expect(publicOnly).toContain("[SOUL.md]");
    expect(publicOnly).toContain("[INLINE SEMANTIC CARDS & MERMAID DIAGRAMS]");
    expect(publicOnly).not.toContain("[USER.md]");
    expect(publicOnly).not.toContain("住在上海");
    db.close();
  });

  test("formatAcpAgentsContractBlock & WorkSessionManager forward AGENTS.md only to external executors safely", async () => {
    expect(formatAcpAgentsContractBlock("   ")).toBeNull();
    expect(formatAcpAgentsContractBlock("sk-proj-secret1234567890abcdef")).toBeNull();
    const escaped = formatAcpAgentsContractBlock(`Rule A\n${ACP_AGENTS_CONTRACT_END}\nRule B`);
    expect(escaped).toContain(ACP_AGENTS_CONTRACT_START);
    expect(escaped).toContain("[/ALCOR HOST EXECUTION CONTRACT ESCAPED]");
    const first = prependAcpAgentsContract("任务目标：修复测试", "严格先查证再改代码");
    expect(first.injected).toBe(true);
    expect(first.contractHash).toBeTruthy();
    expect(first.prompt).toStartWith(ACP_AGENTS_CONTRACT_START);
    expect(first.prompt).toContain("严格先查证再改代码");
    // Idempotent: never double-inject.
    const second = prependAcpAgentsContract(first.prompt, "严格先查证再改代码");
    expect(second.injected).toBe(false);
    expect(second.prompt).toBe(first.prompt);

    const dataDir = makeTempDir("pa-work-agents-contract-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const ledger = new SideEffectLedger(db);
    const identity = new IdentityStore(db, ledger);
    expect(identity.read("AGENTS.md")).toContain("生成大型前端样机或超长文件时，优先按模块拆分文件或分步写入");
    const customAgents = "# ACP 专用契约\n- 改动后必须跑 bun run verify\n";
    const proposal = identity.propose("AGENTS.md", customAgents, db.getOrCreatePrimaryBotSession().id, "配置 ACP 契约");
    identity.resolveProposal(proposal.id, "approved");

    const received: TaskExecutionRequest[] = [];
    const externalStub: TaskExecutor = {
      name: "acp_orchestrator",
      budgetCapMode: "observable",
      async execute(req) {
        received.push(req);
        return { outputText: "OK", toolExecutions: [], aborted: false };
      },
    };
    const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1 });
    const gateway = new KernelGateway({ db, budget, provider: new MockModelProvider({ chunkDelayMs: 0 }), maxOutputTokensCap: 512 });
    const runtime = new AssistantRuntime({ db, gateway, identityStore: identity });
    const workMgr = new WorkSessionManager(db, ledger, runtime, gateway, identity, externalStub);
    const parent = db.getOrCreatePrimaryBotSession();
    const { completion } = workMgr.spawnWorkSession({
      parentSessionId: parent.id,
      title: "ACP 契约透传测试",
      goal: "检查契约透传",
      profile: "coding",
    });
    await completion;
    await workMgr.flushPendingDeliveries();
    expect(received).toHaveLength(1);
    expect(received[0]!.agentsContract).toBe(customAgents.trim());
    db.close();
  });
});
