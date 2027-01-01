# D010：自进化只读代码 Diff 绑定已验证提交与多源安全围栏

- **状态**：生效
- **涉及**：`assistant/src/agent/orchestration/{evolution_diff,evolution_git,self_evolution_service,dreaming_service}.ts`、`assistant/src/agent/server/routes/{evolution,executors}.ts`

## 决定

1. 新增只读端点 `GET /api/evolution/proposals/:id/diff`（`Cache-Control: private, no-store`），按文件拆分返回增删统计与脱敏 Diff，依次支持隔离分支、保留补丁 `recovery.patch` 与已合入提交。
2. `awaiting_approval` / `apply_blocked` / `merging` 提案严格锁定已验证的 `baseCommitSha..headSha` 提交范围，绝不混入未提交工作树修改，确保用户所审即所合。
3. 文件读取采用 `bun:ffi` 内核级目录 fd 逐段 `openat(..., O_NOFOLLOW | O_DIRECTORY)`（彻底阻断父目录符号链接替换 TOCTOU）配合硬链接（`nlink === 1`）、未跟踪扫描上限（64 文件 / 2 MiB / 4s）、Git `maxBuffer` 与超时、100 文件上限、Git 引号路径与头一致性校验、二进制正文省略及先脱敏后 32 KiB / 180 KB 截断；任何省略或拒读均标 `truncated: true`。
4. `POST /api/dreaming/run` 新增可选 `async: true`（HTTP `202` 立即返回 `started` / `alreadyRunning` / `status.inFlight`），`DreamingService.runDream` 用 `while (this.inFlightRun)` 串行化并发强制等待，`startDreamAsync` 绝不重复排队且安全吞掉孤立异步拒绝。

## 为什么不换回旧方案

- 不暴露 Diff 接口导致用户无法在 App 内审查补丁，只能看到打不开的本地文件路径。
- 若待审批提案直接读工作树未提交变更，审完后工作树变动会让审批内容与 `/apply` 合入内容脱节；跳过引号路径解码或二进制正文过滤会绕过禁区围栏与明文脱敏。

## 什么时候可以改

- 当自进化改用只读 Git 对象存储或独立代码审查服务提供签名 Diff 视图时，可替换实现但须保留“待审即已验证提交”与上述四重安全围栏。
