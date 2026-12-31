import type { PersistedToolTraceEntry, StoredDataClass } from "../../types.ts";

export interface ContextWorkingTodo {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "done" | "blocked";
}

export interface ContextWorkingState {
  sessionId: string;
  goal: string;
  notes: string[];
  todos: ContextWorkingTodo[];
  dataClass?: StoredDataClass;
  sourceMessageIds?: string[];
  updatedAt: string;
}

export interface ContextWorkingStatePatch {
  goal?: string;
  notes?: string[];
  todos?: Array<{
    id?: string;
    text: string;
    status?: "pending" | "in_progress" | "done" | "blocked";
  }>;
  clear?: boolean;
}

export const EXCLUDE_CLEAR_TOOLS = new Set(["memory_search", "conversation_history", "context_read_range", "context_outline"]);

export function clearedToolOutput(entry: PersistedToolTraceEntry): string {
  const error = entry.errorText ? `; error=${entry.errorText.slice(0, 200)}` : "";
  if (entry.outputChars === undefined) return `[tool output cleared; status=${entry.status}${error}]`;
  const note = entry.status === "completed" && entry.outputChars > 0
    ? "original turn received tool output; this is not an empty or failed read"
    : "only the historical output was removed";
  return `[tool output cleared from history for context budget; tool=${entry.toolName}; status=${entry.status}; originalOutputChars=${entry.outputChars}; ${note}${error}]`;
}
