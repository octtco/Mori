# D005: 中继 HTTP 502 防护（`idleTimeout: 120` 配 Caddy `keepalive 30s`）

> 涉及：`assistant/src/agent/server/server.ts`、`ops-huawei` Caddy 配置 | 状态：生效（2026-12-18）

## 决定
- `server.ts` 的 `Bun.serve` 显式设 `idleTimeout: 120`（秒），配合 `ops-huawei` Caddy 的 `keepalive 30s`，保持上游反向代理先于后端回收空闲连接。

## 为什么不换回旧方案
- **不沿用 Bun 默认 `idleTimeout`（10s）**：后端 10 秒先断链而 Caddy 连接池仍复用旧连接，空闲后发非幂等 `POST` 会直接报 HTTP 502。
- **不在客户端对所有 `POST` 暴力自动重试**：发消息和工具执行非幂等，盲重试会造成重复发消息或重复副作用。

## 什么时候可以改
更换代理或调整超时参数时，只要继续满足 `upstream_keepalive < backend_idleTimeout`（建议 ≥2× 裕量）即可。
