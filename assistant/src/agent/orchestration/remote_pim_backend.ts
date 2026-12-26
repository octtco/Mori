import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity, IndeterminateSideEffectError } from "../../kernel/tool_gateway.ts";
import type { AgentReminderItem, CalendarEventItem, PimBackend } from "../tools/macos_pim.ts";
import { RemotePimError, type DeviceNodeHub } from "./device_node_hub.ts";
import type { DeviceNodePimMethod } from "./device_node_protocol.ts";

export interface HubPimBackendOptions {
  preferredNodeId?: string;
  timeoutMs?: number;
}

const MAC_OFFLINE_ERROR_MESSAGE = "Mac 设备当前离线，日历与提醒事项需要 Mac 节点在线后才能访问。";

/**
 * Remote macOS PIM proxy backend for a 7×24 Linux Hub: transparently forwards Calendar & Reminders
 * operations to any online macOS `alcor-node` with `capabilities.pim === true`, and converts post-dispatch
 * disconnects/timeouts on mutating writes into `IndeterminateSideEffectError` so `SideEffectLedger`
 * records `unknown` rather than silently double-creating.
 */
export class HubPimBackend implements PimBackend {
  public readonly backendName = "remote_mac_node_pim";
  public readonly isRemote = true;

  constructor(
    private readonly hub: DeviceNodeHub,
    private readonly options: HubPimBackendOptions = {},
  ) {}

  private assertNoInlineSecrets(texts: ReadonlyArray<string | null | undefined>): void {
    const clean = texts.filter((t): t is string => typeof t === "string" && t.length > 0);
    if (clean.length > 0 && (detectInlineSecretPattern(clean) || classifyLocalSensitivity(clean.join("\n")).level === "secret")) {
      throw new Error("检测到疑似密钥或凭证，禁止通过远程 Mac PIM 跨设备发送（V05）。");
    }
  }

  private async invoke<T>(
    method: DeviceNodePimMethod,
    params: Record<string, unknown>,
    sideEffect: boolean,
  ): Promise<T> {
    try {
      return await this.hub.callPimOnMacNode<T>(method, params, {
        preferredNodeId: this.options.preferredNodeId,
        timeoutMs: this.options.timeoutMs,
      });
    } catch (err) {
      if (err instanceof RemotePimError) {
        if (err.code === "NODE_PIM_OFFLINE") {
          throw new Error(MAC_OFFLINE_ERROR_MESSAGE);
        }
        if (
          sideEffect
          && (err.code === "NODE_PIM_TIMEOUT" || err.code === "NODE_PIM_DISCONNECTED" || err.details.indeterminate === true)
        ) {
          throw new IndeterminateSideEffectError(
            `远程 Mac 节点在执行 ${method} 期间超时或断开连接，外部状态未知（${err.message}）。`,
            { method, code: err.code, nodeId: err.details.nodeId ?? null },
          );
        }
        if (err.code === "NODE_PIM_DISCONNECTED") {
          throw new Error(`Mac 节点在执行 ${method} 期间断开连接，请待 Mac 节点恢复在线后重试。`);
        }
        if (err.code === "NODE_PIM_TIMEOUT") {
          throw new Error(`远程 Mac 节点执行 ${method} 超时，请检查 Mac 日历/提醒事项权限或网络连接后重试。`);
        }
        throw new Error(err.message);
      }
      throw err;
    }
  }

  public listUpcomingEvents(daysAhead: number): Promise<CalendarEventItem[]> {
    return this.invoke<CalendarEventItem[]>("listUpcomingEvents", { daysAhead }, false);
  }

  public createCalendarEvent(input: {
    calendarName?: string;
    title: string;
    startIso: string;
    endIso: string;
    notes?: string;
  }): Promise<CalendarEventItem> {
    this.assertNoInlineSecrets([input.title, input.notes, input.calendarName]);
    return this.invoke<CalendarEventItem>("createCalendarEvent", { ...input }, true);
  }

  public listAgentInboxReminders(targetList?: string): Promise<AgentReminderItem[]> {
    return this.invoke<AgentReminderItem[]>("listAgentInboxReminders", { targetList }, false);
  }

  public upsertAgentInboxReminder(input: {
    title: string;
    targetList?: string;
    dueIso?: string | null;
    notes?: string;
    idempotencyKey: string;
  }): Promise<{ item: AgentReminderItem; deduplicated: boolean }> {
    this.assertNoInlineSecrets([input.title, input.notes, input.targetList]);
    return this.invoke<{ item: AgentReminderItem; deduplicated: boolean }>("upsertAgentInboxReminder", { ...input }, true);
  }

  public completeAgentInboxReminder(agentTag: string, targetList?: string): Promise<{ updated: boolean }> {
    return this.invoke<{ updated: boolean }>("completeAgentInboxReminder", { agentTag, targetList }, true);
  }

  public findAgentInboxByTag(agentTag: string, targetList?: string): Promise<AgentReminderItem | null> {
    return this.invoke<AgentReminderItem | null>("findAgentInboxByTag", { agentTag, targetList }, false);
  }
}
