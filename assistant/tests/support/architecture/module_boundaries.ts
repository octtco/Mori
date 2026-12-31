import { location, pair, type Edge } from "./dependency_graph.ts";

// Dependencies point to earlier entries. Shared adapters have logical owners independent
// of their current on-disk location, so core cannot import arbitrary execution or tool code.
export const dependencies = {
  types: [],
  kernel: ["types"],
  model_wire: ["types"],
  replay: ["types", "kernel"],
  cognition: ["types", "kernel"],
  extensions: ["types", "kernel"],
  identity: ["types", "kernel", "extensions"],
  memory: ["types", "kernel", "cognition", "extensions", "model_wire"],
  observability: ["types", "kernel", "model_wire", "replay"],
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
    "types", "kernel", "cognition", "core", "extensions", "group", "identity", "model_access",
    "model_wire", "observability", "paths", "providers", "replay", "runtime",
  ],
  tools: ["types", "kernel", "cognition", "core", "execution", "extensions", "model_wire", "observability", "paths"],
  orchestration: [
    "types", "kernel", "cognition", "core", "eval", "execution", "extensions", "identity",
    "model_access", "model_wire", "observability", "paths", "replay", "runtime", "tools",
  ],
  server: [
    "types", "kernel", "cards", "cognition", "core", "eval", "execution", "extensions", "group", "identity",
    "model_access", "model_wire", "observability", "orchestration", "providers", "runtime", "tools",
  ],
  node: ["types", "kernel", "orchestration", "tools"],
  main: [
    "types", "kernel", "cards", "cognition", "core", "eval", "execution", "extensions", "identity",
    "memory", "model_access", "observability", "orchestration", "providers", "runtime", "server", "tools",
  ],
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
  "cards", "cognition", "core", "eval", "execution", "extensions", "identity", "memory",
  "model_wire", "observability", "orchestration", "providers", "replay", "server", "tools",
] as const;

export function owner(file: string): Module | undefined {
  if (file.startsWith("kernel/")) return "kernel";
  if (file.startsWith("node/")) return "node";
  return owners.get(file) ?? agentDirs.find(dir => file.startsWith(`agent/${dir}/`));
}

export function violatesBoundary({ from, to }: Edge): boolean {
  const source = owner(from);
  const target = owner(to);
  if (!source || !target) return true;
  const allowed: readonly string[] = dependencies[source];
  return source !== target && !allowed.includes(target);
}

// Wave 2: exact directed file pairs, relative to agent/ and without the .ts suffix.
// Inline type references join #4–#6 into a single SCC. Pin every internal pair so
// a new chord inside that SCC fails even when its size and membership do not change.
function pairs(adjacency: Record<string, string[]>): Set<string> {
  const result = new Set<string>();
  for (const [from, targets] of Object.entries(adjacency)) {
    for (const to of targets) result.add(`agent/${from}.ts -> agent/${to}.ts`);
  }
  return result;
}

export const wave2CycleEdges = pairs({
  "cards/inline_cards_service": ["core/turn_loop"],
  "core/context_builder": ["cards/inline_cards_service", "core/segmented_context", "extensions/types", "identity/identity_store"],
  "core/segmented_context": ["core/context_builder"],
  "core/tool_executor": ["core/context_builder"],
  "core/turn_loop": [
    "cards/inline_cards_service", "core/context_builder", "core/segmented_context", "core/tool_executor",
    "execution/group_chat_orchestrator", "extensions/types", "identity/identity_store",
  ],
  "execution/group_chat_orchestrator": ["core/context_builder", "core/turn_loop"],
  "execution/approval_coordinator": ["core/turn_loop", "execution/work_sessions", "orchestration/executors/acp_executor"],
  "execution/execution_policy": ["extensions/types", "orchestration/executors/acp_executor"],
  "extensions/types": ["execution/execution_policy"],
  "identity/identity_store": ["extensions/types"],
  "orchestration/executors/acp_executor": [
    "execution/approval_coordinator", "execution/execution_policy", "extensions/types", "identity/identity_store",
  ],
  "execution/work_acceptance": ["execution/work_sessions", "extensions/types"],
  "execution/work_delivery": ["core/turn_loop", "execution/work_sessions"],
  "execution/work_sessions": [
    "core/turn_loop", "execution/approval_coordinator", "execution/execution_policy", "execution/work_acceptance",
    "execution/work_delivery", "extensions/types", "identity/identity_store",
  ],
});

// Only these upward edges may violate the module DAG. Some are outside any SCC.
export const wave2UpwardEdges = pairs({
  "cards/inline_cards_service": ["core/turn_loop"],
  "execution/group_chat_orchestrator": ["core/turn_loop"],
  "extensions/types": ["core/permission_policy", "execution/execution_boundary", "execution/execution_policy", "execution/outcome"],
  "execution/acp_action": ["orchestration/executors/acp_client"],
  "execution/approval_coordinator": ["orchestration/executors/acp_executor"],
  "execution/execution_boundary": ["orchestration/executors/acp_client"],
  "execution/execution_policy": ["orchestration/executors/acp_executor", "orchestration/executors/acp_registry"],
  "execution/work_acceptance": ["orchestration/evolution_review"],
});

export function debtChanges(edges: readonly Edge[], expected: ReadonlySet<string>): string[] {
  const actual = new Set(edges.map(pair));
  return [
    ...edges.filter(edge => !expected.has(pair(edge))).map(edge => `New: ${location(edge)}`),
    ...[...expected].filter(key => !actual.has(key)).map(key => `Stale: ${key}`),
  ];
}
