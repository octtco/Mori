import { resolveEffectiveDataClass, toStoredDataClass } from "../../kernel/gateway.ts";
import type { ToolHandler } from "../../kernel/tool_gateway.ts";
import type { ChannelDataScope, StoredDataClass } from "../../types.ts";
import { estimateTokens } from "../model_wire/token_estimation.ts";
import {
  formatWorkingStateBlock,
  type ContextCompressionRangeInput,
  type ContextWorkingStatePatch,
  type SegmentedContextStore,
} from "../core/segmented_context.ts";

function deriveAllowRestricted(ctx: { channelDataScope?: ChannelDataScope; contextDataClass?: StoredDataClass }): boolean {
  if (ctx.channelDataScope === "public_only") return false;
  return ctx.contextDataClass === "restricted";
}

/**
 * Companion-only segmented context management tools (Phase 2B):
 * - `compress_context`: non-destructively fold wrapped-up historical spans into structured segments.
 * - `working_state_update`: maintain an independent, bounded working-state scratchpad (goal/notes/todos).
 * - `context_outline`: inspect current compressed blocks, uncompressed refs, and occupancy metrics.
 * - `context_read_range`: read back original raw messages at the tail without mutating earlier blocks.
 *
 * Security invariants:
 * - Strictly binds `sessionId = ctx.sessionId` (A06 cross-session isolation; LLM cannot supply foreign sessionId).
 * - Strictly derives `allowRestricted` from `ctx.contextDataClass === "restricted"` and denies `public_only` callers.
 */
export function createSegmentedContextTools(store: SegmentedContextStore): ToolHandler[] {
  return [
    {
      descriptor: {
        name: "compress_context",
        description:
          "将当前会话中已告一段落的历史消息区间无损折叠为结构化摘要块（严格不改写底层原始消息，绝不覆盖最新用户轮次，自动校验边界、重叠、敏感分级与内联密钥拦截）。",
        parameters: {
          type: "object",
          properties: {
            ranges: {
              type: "array",
              description: "1 至 8 个互不重叠的历史区间，每个区间需提供 startRef、endRef、topic 与至少一条 state 要点。",
              items: {
                type: "object",
                properties: {
                  startRef: { type: "string", minLength: 1, maxLength: 80, description: "起始消息短引用（如 m00001）或原始消息 ID。" },
                  endRef: { type: "string", minLength: 1, maxLength: 80, description: "结束消息短引用（如 m00008）或原始消息 ID。" },
                  topic: { type: "string", minLength: 1, maxLength: 160, description: "该段对话的主题摘要（<= 160 字）。" },
                  state: {
                    type: "array",
                    description: "该段对话的事实状态要点列表（至少 1 条）。",
                    items: { type: "string", minLength: 1, maxLength: 400 },
                  },
                  decisions: {
                    type: "array",
                    description: "可选：该段对话已敲定的决策。",
                    items: { type: "string", minLength: 1, maxLength: 400 },
                  },
                  constraints: {
                    type: "array",
                    description: "可选：该段对话确立的约束或偏好。",
                    items: { type: "string", minLength: 1, maxLength: 400 },
                  },
                  refs: {
                    type: "array",
                    description: "可选：涉及的文件路径、标识或外部引用。",
                    items: { type: "string", minLength: 1, maxLength: 400 },
                  },
                },
                required: ["startRef", "endRef", "topic", "state"],
                additionalProperties: false,
              },
            },
          },
          required: ["ranges"],
          additionalProperties: false,
        },
        defaultPermission: "auto_allow",
        sideEffect: false,
        egressTarget: "local",
        resultDataClass: "personal",
      },
      execute: async (args, ctx) => {
        const allowRestricted = deriveAllowRestricted(ctx);
        const ranges = (Array.isArray(args.ranges) ? args.ranges : []) as ContextCompressionRangeInput[];
        const result = store.compressRanges(ctx.sessionId, ranges, {
          allowRestricted,
          protectedTailMessageIds: ctx.messageId ? [ctx.messageId] : undefined,
        });
        const effectiveDataClass = toStoredDataClass(
          resolveEffectiveDataClass(["personal", ...result.blocks.map((b) => b.dataClass)]),
        );
        return {
          output: {
            ok: true,
            sessionId: ctx.sessionId,
            blocks: result.blocks.map((b) => ({
              blockId: b.blockId,
              range: `${b.startRef}..${b.endRef}`,
              startRef: b.startRef,
              endRef: b.endRef,
              topic: b.topic,
              coveredCount: b.coveredMessageIds.length,
              archivedUserRefs: b.archivedUserRefs,
              dataClass: b.dataClass,
              supersedesBlockIds: b.supersedesBlockIds,
              createdAt: b.createdAt,
            })),
            supersededBlockIds: result.supersededBlockIds,
            estimatedTokensSaved: result.estimatedTokensSaved,
          },
          dataClass: effectiveDataClass,
        };
      },
    },
    {
      descriptor: {
        name: "working_state_update",
        description:
          "更新当前会话独立的工作状态区（当前目标 goal、简短笔记 notes 与待办清单 todos），与历史压缩摘要完全解耦，受总字节与 Token 预算及内联密钥拦截保护。",
        parameters: {
          type: "object",
          properties: {
            goal: { type: "string", maxLength: 600, description: "当前活跃目标（<= 600 字，可传空串清空）。" },
            notes: {
              type: "array",
              description: "简短工作笔记（最多 20 条，每条 <= 400 字）。",
              items: { type: "string", maxLength: 400 },
            },
            todos: {
              type: "array",
              description: "待办列表（最多 30 条）。",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", minLength: 1, maxLength: 64, description: "可选稳定 ID（省略时自动分配）。" },
                  text: { type: "string", minLength: 1, maxLength: 240, description: "待办内容（<= 240 字）。" },
                  status: { type: "string", enum: ["pending", "in_progress", "done", "blocked"], description: "待办状态。" },
                },
                required: ["text"],
                additionalProperties: false,
              },
            },
            clear: { type: "boolean", description: "为 true 时先清空旧工作状态，再应用本次提供的字段。" },
          },
          additionalProperties: false,
        },
        defaultPermission: "auto_allow",
        sideEffect: false,
        egressTarget: "local",
        resultDataClass: "personal",
      },
      execute: async (args, ctx) => {
        const allowRestricted = deriveAllowRestricted(ctx);
        const patch: ContextWorkingStatePatch = {};
        if (args.clear !== undefined) patch.clear = Boolean(args.clear);
        if (args.goal !== undefined) patch.goal = args.goal as string;
        if (args.notes !== undefined) patch.notes = args.notes as string[];
        if (args.todos !== undefined) patch.todos = args.todos as ContextWorkingStatePatch["todos"];

        const turnSourceIds: string[] = [];
        const latestUserId = store.getLatestUserMessageId(ctx.sessionId);
        if (latestUserId) turnSourceIds.push(latestUserId);
        if (ctx.messageId) turnSourceIds.push(ctx.messageId);

        const workingState = store.updateWorkingState(ctx.sessionId, patch, {
          allowRestricted,
          dataClass: allowRestricted ? "restricted" : "personal",
          sourceMessageIds: turnSourceIds,
        });
        return {
          output: {
            ok: true,
            workingState,
            estimatedTokens: estimateTokens(workingState),
            formattedPreview: formatWorkingStateBlock(workingState),
          },
          dataClass: workingState.dataClass ?? (allowRestricted ? "restricted" : "personal"),
        };
      },
    },
    {
      descriptor: {
        name: "context_outline",
        description:
          "只读查看当前会话的上下文大纲：列出活跃压缩段、未压缩消息的稳定短引用（m00001…）与脱敏预览，以及当前窗口占用率与已节省 Token 估算。",
        parameters: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 200, description: "最多返回的大纲条目数（默认 80，上限 200）。" },
          },
          additionalProperties: false,
        },
        defaultPermission: "auto_allow",
        sideEffect: false,
        egressTarget: "local",
        resultDataClass: "personal",
      },
      execute: async (args, ctx) => {
        const allowRestricted = deriveAllowRestricted(ctx);
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.trunc(args.limit) : undefined;
        const outline = store.getOutline(ctx.sessionId, { allowRestricted, limit });
        const effectiveDataClass: StoredDataClass = outline.entries.some((e) => e.dataClass === "restricted")
          ? "restricted"
          : "personal";
        return {
          output: outline,
          dataClass: effectiveDataClass,
        };
      },
    },
    {
      descriptor: {
        name: "context_read_range",
        description:
          "按压缩块 ID（blockId）或消息短引用区间（startRef..endRef）在当前会话尾部无损回读原始历史消息（只读、绝不解压或修改既有压缩块，自动脱敏并按 maxChars 截断）。",
        parameters: {
          type: "object",
          properties: {
            blockId: { type: "string", minLength: 1, maxLength: 64, description: "要回读的压缩块 ID（如 b00001）。" },
            startRef: { type: "string", minLength: 1, maxLength: 80, description: "起始消息短引用（如 m00001）或原始消息 ID。" },
            endRef: { type: "string", minLength: 1, maxLength: 80, description: "可选：结束消息短引用或原始消息 ID（省略时仅读 startRef）。" },
            maxChars: { type: "integer", minimum: 1, maximum: 12_000, description: "总返回字符上限（默认 6000，上限 12000）。" },
          },
          additionalProperties: false,
        },
        defaultPermission: "auto_allow",
        sideEffect: false,
        egressTarget: "local",
        resultDataClass: "personal",
      },
      execute: async (args, ctx) => {
        const allowRestricted = deriveAllowRestricted(ctx);
        const result = store.readRange(ctx.sessionId, {
          blockId: typeof args.blockId === "string" ? args.blockId : undefined,
          startRef: typeof args.startRef === "string" ? args.startRef : undefined,
          endRef: typeof args.endRef === "string" ? args.endRef : undefined,
          maxChars: typeof args.maxChars === "number" && Number.isFinite(args.maxChars) ? Math.trunc(args.maxChars) : undefined,
          allowRestricted,
        });
        const effectiveDataClass: StoredDataClass = result.items.some((i) => i.dataClass === "restricted")
          ? "restricted"
          : "personal";
        return {
          output: result,
          dataClass: effectiveDataClass,
        };
      },
    },
  ];
}
