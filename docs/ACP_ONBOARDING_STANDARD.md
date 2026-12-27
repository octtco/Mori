# 新 ACP 代理接入标准

以后在 `personal-agent` 中接入任何新的 ACP v1 编码代理或更新现有代理适配器（`claude_code` / `opencode` / `pi` / 新 CLI），必须统一遵循以下标准，避免再次出现「过度静默硬拒、配置不生效、审批黑洞或隔离击穿」。

---

## 1. 单一声明式能力清单（`acp_registry.ts`）

在 `assistant/src/agent/orchestration/executors/acp_registry.ts` 的 `PRESET_MAP` 中声明真实探测核实后的能力，禁止在 `execution_policy.ts` 或 `execution_boundary.ts` 散落硬编码 `agentId`：

1. **先实机探测协议能力**：启动真实二进制检查 `session/new` 返回的 `modes.availableModes` 与 CLI `--help` 参数，不凭猜测填模式名。
2. **声明原生高信任模式**：
   - `trustedModeCandidates`：该代理用于前台用户 `autonomous` 模式的原生高信任 mode ID（按优先级排列，例如 `agy: ["auto"]`、`codex: ["agent-full-access"]`）。未实测验证前留空（自动走受控 `host_default`）。
   - `supportsSkipPermissionsFlag`：仅当 CLI 原生支持 `--dangerously-skip-permissions` 且语义经过实测验证时置 `true`；用户自定义 `customArgs` 始终禁止直接传入跳过权限参数（由 `disablesAcpHostPolicy` 拦截）。
   - `supportsSandboxFlag`：仅当 CLI 原生支持 `--sandbox` 终端隔离时置 `true`。
3. **默认工作区策略**：`createDefaultAcpAgentProfile()` 默认 `worktreeIsolation: false`，普通前台开发任务直接在目标原仓库原地执行。

---

## 2. 执行分层与隔离不变量（`execution_policy.ts` + `execution_boundary.ts`）

所有执行器共用 `resolveExecutionPolicy()` 生成的 `ResolvedExecutionPolicy`：

| 场景 | 必须满足的行为 |
|---|---|
| **用户主动派单 + `autonomous`（无显式 `deny`/`ask` 规则、非只读、非强制隔离）** | `executionMode = "trusted"`，原仓执行，启用声明的 `trustedModeCandidates`（及允许时的 skip flag），不叠加多余 worktree/sandbox |
| **命中 `balanced`/`strict` 或用户显式 `deny`/`ask` 规则** | 自动回退受控 `host_default`，所有回调走 `PermissionPolicyManager` 与 `acp_action.ts` |
| **夜间/无人值守自进化实现（`evolution`）** | 强制 `requireVerifiedBoundary: true`、托管 worktree、验证沙箱或 `workspace-write`，**严禁** `trusted` / Full Access / skip-permissions |
| **独立评审（`evolution_review` / `readonly`）** | 仅接受可验证只读模式（`read-only` / `readonly` / `read_only`），`auto` / `agent-full-access` 绝不可冒充只读或隔离验证（B3） |

- 进程池复用必须绑定完整 `ResolvedExecutionPolicy` 指纹（含 `trustProfile`、`sandbox`、`dangerouslySkipPermissions`、`policyRevision`），信任变化立即淘汰旧进程。
- 不得通过追加用户消息或复用自进化 worktree 提权 `sourceKind`。

---

## 3. 权限回调、结果归因与即时审批（P0 闭环）

1. **禁止把「不确定安全」静默硬拒**：
   - Shell/工具检查统一走 `acp_action.ts` 结构化解析，只对真实路径操作数调用 `isSensitiveLocalPath()` / `isHighConfidenceSecretFilePath()`，禁止把脚本源码或搜索正则误杀为 `sensitive_path`。
   - 仅极端红线（显式 `deny`、`rm -rf /|~`、`mkfs`、`sudo`、真私钥/Keychain 读取、env 注入、只读写、强制隔离越界、写 `assistant/src/kernel/*`）保留 `deny`；其余需确认操作一律走 `ask` 透传审批。
2. **禁止审批 30 分钟死等**：
   - 普通 `WorkSession` 默认 `backgroundApprovalPolicy: "pause_and_release"`，所有 ACP 审批统一经由 `ApprovalCoordinator` 创建、投递原聊天内联审批卡（≤1s、独立于 Bark 和父会话流式状态）、持久化一次性精确授权（`approval.details.acpPermission`，含 `canRemember` / `rememberablePattern` / `grantConsumedAt`）并自动续跑。
3. **禁止吞掉非用户中断**：
   - `acp_client.ts` 权限回调异常必须上报 `onPermissionError`；
   - `outcome.ts` 严格区分真实用户取消（`user`）、版本取代（`superseded`）、审批释放（`approval_release`）、内部拒权/过期（`blocked`）和代理自行取消（`failed(acp_provider_cancelled)`），任何非用户主动取消都必须主动向父会话汇报。

---

## 4. 新代理上线前必跑回归门禁

1. 接入新代理后，必须在 `assistant/tests/` 中补充该代理的模拟 `availableModes` 回归测试，至少验证：
   - 前台 `user_turn + autonomous` 正确协商到目标高信任模式；
   - 存在显式 `deny`/`ask` 规则或切换到 `balanced` 时自动回退受控模式并淘汰旧池化进程；
   - `evolution` / `evolution_review` 绝不会因全局 `autonomous` 提权；
   - 审批 `pause_and_release` + 原聊天内联卡 + 聊天回复「批准/拒绝」续跑闭环正常。
2. 宿主机跑通后端 `bun run verify`（含 `arch_guard.test.ts`）与前端 `./scripts/verify.sh --regen` + `CompanionKitTests`（如涉及前端枚举或 UI）。
