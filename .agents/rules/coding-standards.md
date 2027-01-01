---
trigger: model_decision
description: 新增或重构后端源码文件、HTTP 路由、启动装配、导出类型或清理死代码时加载。
---

# 后端代码与架构卫生要点

- **先定层再落文件**：严格遵守 `module_boundaries.ts` 无环 DAG（SCC = 0，禁止新增豁免）；`kernel/` 保持精确 5 文件且绝不导入 `agent/`；`assistant/src/` 零 npm 运行期依赖。
- **薄入口 + 窄依赖**：新 REST 接口放 `agent/server/routes/<domain>.ts` 并声明 `Pick<ApiRouterDeps, ...>`，严禁回塞 `routes.ts`；新启动装配与工具注册按阶段放 `src/bootstrap/*`，同步检查 `bootstrap_order.test.ts`，严禁回塞 `main.ts`。
- **控制体积与无状态抽离**：单文件目标 100–400 行，禁止新建 >1,200 行文件；纯解析、校验、编解码、报表从大服务抽成兄弟文件，且源码命名避开 `*_spec.ts` / `*_test.ts`。
- **最小导出与零僵尸壳**：内部 helper/type 不顺手 `export`；重构产生的 re-export 兼容壳及时迁移调用方并删除；下线功能同步清完路由、服务、`types.ts` 与跨仓 Swift DTO。
- 完整目录决策表与自检清单见 `docs/CODING_STANDARDS.md`，架构决策见 `generation/D006-zero-cycle-dag-and-modular-architecture.md`。
