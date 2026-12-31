import type { Edge } from "./dependency_graph.ts";

// Dependencies point to earlier entries. Shared adapters have logical owners independent
// of their current on-disk location, so core cannot import arbitrary execution or tool code.
export const dependencies = {
  types: [],
  kernel: ["types"],
  contracts: ["types", "kernel"],
  model_wire: ["types"],
  replay: ["types", "kernel"],
  cognition: ["types", "kernel"],
  extensions: ["types", "kernel", "contracts"],
  identity: ["types", "kernel", "extensions"],
  memory: ["types", "kernel", "cognition", "extensions", "model_wire"],
  observability: ["types", "kernel", "model_wire", "replay"],
  policy: ["kernel", "contracts", "observability"],
  paths: ["observability"],
  providers: ["types", "kernel", "model_wire", "observability"],
  model_access: ["types", "kernel", "cognition", "providers", "observability"],
  cards: ["types", "kernel", "cognition", "observability"],
  eval: ["types", "kernel", "observability"],
  core: [
    "types", "kernel", "cards", "cognition", "extensions", "identity", "model_access",
    "model_wire", "observability", "paths", "providers", "replay",
  ],
  group: ["types", "kernel", "cognition", "core", "model_access", "model_wire", "observability"],
  runtime: [
    "types", "kernel", "cards", "cognition", "core", "extensions", "group", "identity",
    "model_access", "model_wire", "observability", "providers", "replay",
  ],
  execution: [
    "types", "kernel", "contracts", "policy", "cognition", "core", "extensions", "group", "identity", "model_access",
    "model_wire", "observability", "paths", "providers", "replay", "runtime",
  ],
  tools: ["types", "kernel", "cognition", "core", "execution", "extensions", "model_wire", "observability", "paths"],
  orchestration: [
    "types", "kernel", "contracts", "policy", "cognition", "core", "eval", "execution", "extensions", "identity",
    "model_access", "model_wire", "observability", "paths", "replay", "runtime", "tools",
  ],
  server: [
    "types", "kernel", "contracts", "policy", "cards", "cognition", "core", "eval", "execution", "extensions", "group", "identity",
    "model_access", "model_wire", "observability", "orchestration", "providers", "runtime", "tools",
  ],
  node: ["types", "kernel", "policy", "orchestration", "tools"],
  bootstrap: [
    "types", "kernel", "cards", "cognition", "core", "eval", "execution", "extensions", "identity",
    "memory", "model_access", "observability", "orchestration", "providers", "runtime", "server", "tools",
  ],
  main: ["kernel", "orchestration", "runtime", "server", "bootstrap"],
};

type Module = keyof typeof dependencies;

const owners = new Map<string, Module>([
  ["types.ts", "types"],
  ["main.ts", "main"],
  ["agent/tools/local_paths.ts", "paths"],
  ["agent/core/turn_loop.ts", "runtime"],
  ["agent/execution/group_chat_orchestrator.ts", "group"],
  ["agent/execution/inline_image_tag.ts", "model_access"],
  ["agent/execution/local_image_service.ts", "model_access"],
  ["agent/execution/local_image_workflow.ts", "model_access"],
  ["agent/execution/local_models.ts", "model_access"],
  ["agent/execution/persona_store.ts", "model_access"],
  ["agent/execution/side_chat_model.ts", "model_access"],
]);

const agentDirs = [
  "cards", "cognition", "contracts", "core", "eval", "execution", "extensions", "identity", "memory",
  "model_wire", "observability", "orchestration", "policy", "providers", "replay", "server", "tools",
] as const;

export function owner(file: string): Module | undefined {
  if (file.startsWith("kernel/")) return "kernel";
  if (file.startsWith("node/")) return "node";
  if (file.startsWith("bootstrap/")) return "bootstrap";
  return owners.get(file) ?? agentDirs.find(dir => file.startsWith(`agent/${dir}/`));
}

// Both subtrees belong to server. Keep HTTP primitives independent of domains and transport.
function serverLayer(file: string): number {
  if (file.startsWith("agent/server/http/") || file === "agent/server/mobile_pairing.ts") return 0;
  if (file.startsWith("agent/server/routes/")) return 1;
  if (file === "agent/server/routes.ts") return 2;
  return 3;
}

export function violatesBoundary({ from, to }: Edge): boolean {
  const source = owner(from);
  const target = owner(to);
  if (!source || !target) return true;
  if (source === "server" && target === "server") return serverLayer(from) < serverLayer(to);
  const allowed: readonly string[] = dependencies[source];
  return source !== target && !allowed.includes(target);
}
