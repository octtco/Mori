# personal-agent（Alcor 后端）

> 极简入口。能由测试/lint 检查的交给 `bun run verify`，这里只留容易踩坑的边界与索引。

## 项目速览

- `assistant/src/kernel/`：不可自改内核（5 文件，单向依赖 `kernel ← agent`，由 `arch_guard.test.ts` 守卫）。
- `assistant/src/agent/`：核心业务逻辑（严格无环分层 DAG，路由位于 `server/routes/`，分阶段装配位于 `src/bootstrap/`）；前端兄弟仓在 `../personal-agent-apps`（隔离 worktree 验证时用 `ALCOR_APPS_DIR=<path>` 指定前端目录，契约见 `contracts/wire_contract_v1.json`）。
- `pipeline/`：Python 采集管线，默认冻结，除非明确要求否则不动。

## 动手前按需看

- **历史取舍（防修旧坑复发）**：改核心机制或看到反直觉代码前，先扫一眼 [generation/README.md](./generation/README.md)。
- **专项注意（仅改动对应模块时看）**：
  - 新增/重构代码与模块边界规范：[.agents/rules/coding-standards.md](./.agents/rules/coding-standards.md)（完整手册见 [docs/CODING_STANDARDS.md](./docs/CODING_STANDARDS.md)）
  - 上下文 / 历史回放 / 缓存车道：[.agents/rules/prompt-cache.md](./.agents/rules/prompt-cache.md)
  - ACP 执行器 / 自进化 / 数据查询安全：[.agents/rules/acp-and-safety.md](./.agents/rules/acp-and-safety.md)

## 几条实用底线

- 面向用户的伴侣表达（汇报、简报、旁聊沉淀）优先让 Companion 模型自然生成，少写死模板；未共享旁聊不泄漏给主聊或外部执行器。
- 新增配置、字段或 WS 事件顺手接通读取方并对齐前端 DTO；测试中不碰真实 macOS Keychain。

## 验证命令

```bash
cd assistant && bun run verify   # 全量门禁：tsc + lint + bun test（arch_guard 自动守卫内核、契约、cacheLane、ACP 边界、idleTimeout 与文档索引）
```
