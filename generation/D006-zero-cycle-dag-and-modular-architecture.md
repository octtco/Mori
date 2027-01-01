# D006: AST 零环分层 DAG、窄依赖领域路由与分阶段组合根

> 涉及：`assistant/src/agent/{contracts,model_wire,policy,replay,server/http,server/routes}/`、`assistant/src/bootstrap/`、`assistant/tests/support/architecture/` | 状态：生效（2027-01-01）

## 决定
- 用 TypeScript Compiler AST + Bun Transpiler 在 `arch_guard.test.ts` 永久守卫 **Runtime / Top-Level / Full-Source（含内联 `import("...").Type`）三图零环**与严格拓扑模块 DAG（零豁免），并将跨仓 Swift 契约扫描升级为递归 `CompanionKit/Core/`（禁止静默跳过与重复声明）。
- 将 `server/routes.ts` 拆为 8 个 HTTP 公共原语 + 18 个窄 `Pick<ApiRouterDeps, ...>` 领域子路由（编译期路由参数推导 + 注册期重复/遮蔽检测 + 运行时依赖切片），将 `main.ts` 拆为 12 个显式分阶段 `bootstrap/*` 模块并快照锁定工具与上下文贡献器顺序；剥离 7 大服务的 15 个纯无状态引擎。

## 为什么不换回旧方案
- **不保留巨型 `routes.ts` / `main.ts` 与宽泛 `ApiRouterDeps` / Service Locator**：60+ 扇出会让单域改动牵一发而动全身，且难以防路由遮蔽和隐式耦合。
- **不靠正则扫描导入或目录级白名单豁免**：正则漏检内联类型导入，宽泛豁免会让环路和逆向依赖静默回流。

## 什么时候可以改
引入全新顶层子系统或调整分层边界时，先同步更新 `module_boundaries.ts` 拓扑定义，且保持三图零环与零豁免。
