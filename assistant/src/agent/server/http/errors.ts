import { LorebookCorruptError, LorebookNotFoundError, LorebookPreconditionError, LorebookUnavailableError,
  LorebookValidationError } from "../../execution/lorebook_store.ts";
import { PersonaStageCorruptError, PersonaStagePreconditionError, PersonaStageUnavailableError,
  PersonaStageValidationError } from "../../execution/persona_stage_store.ts";
import { PersonaConflict } from "../../execution/persona_store.ts";
import { PersonaMemoryCorruptError, PersonaMemoryPreconditionError, PersonaMemoryUnavailableError } from "../../execution/persona_memory_store.ts";
import { LocalModelConflict } from "../../execution/local_models.ts";
import { RelayConflict } from "../../execution/group_chat_orchestrator.ts";
import { BindingError } from "../../providers/slot_registry.ts";
import { SideChatStateCorruptError, SideChatStatePreconditionError, SideChatStateUnavailableError } from "../../execution/side_chat_state_store.ts";
import { PullGroupConflict } from "../../execution/side_chats.ts";
import { ModelBindingConflictError } from "../../core/chat_controls.ts";
import { WorkControlConflictError } from "../../execution/work_contracts.ts";
import { CloudModelConflict, CloudModelNotFound, ModelStorageError } from "../../providers/model_settings.ts";
import { redactSecretString } from "../../observability/redaction.ts";
import type { PrivacyContext } from "./context.ts";
import { json, err } from "./response.ts";

function memoryErrorMessage(error: unknown): string {
  if (error instanceof PersonaMemoryPreconditionError) return error.message;
  if (error instanceof PersonaMemoryCorruptError || error instanceof PersonaMemoryUnavailableError) {
    return "Persona memory is unavailable.";
  }
  return "Persona memory request failed.";
}

function errorStatus(error: unknown): number {
  if (error instanceof ModelStorageError) return 500;
  if (error instanceof CloudModelNotFound) return 404;
  if (error instanceof PersonaMemoryPreconditionError) return 412;
  if (error instanceof PersonaMemoryCorruptError || error instanceof PersonaMemoryUnavailableError) return 503;
  if (error instanceof PersonaConflict || error instanceof LocalModelConflict || error instanceof CloudModelConflict
    || error instanceof RelayConflict || error instanceof PullGroupConflict || error instanceof BindingError
    || error instanceof WorkControlConflictError) return 409;
  return 400;
}

export function mapApiError(error: unknown, { isStatePath, isLorebookOrStagePath, isPrivatePersonaMemoryPath }: PrivacyContext): Response {
  if (isLorebookOrStagePath) {
    if (error instanceof LorebookValidationError || error instanceof PersonaStageValidationError || error instanceof URIError) return err("Invalid request.");
    if (error instanceof LorebookNotFoundError) return err("Lorebook not found.", 404);
    if (error instanceof LorebookPreconditionError || error instanceof PersonaStagePreconditionError) return err("Version changed.", 412);
    if (error instanceof LorebookCorruptError || error instanceof PersonaStageCorruptError) return err("Invalid private document.", 409);
    if (error instanceof LorebookUnavailableError || error instanceof PersonaStageUnavailableError) return err("Service unavailable.", 503);
    return err("Private request failed.", 500);
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  if (isStatePath) {
    if (error instanceof SideChatStatePreconditionError) return err("State version changed.", 412);
    if (error instanceof SideChatStateCorruptError) return err("Invalid side chat state.", 409);
    if (error instanceof SideChatStateUnavailableError) return err("Side chat state unavailable.", 503);
    return err("Side chat state request failed.", 500);
  }
  const safeMessage = isPrivatePersonaMemoryPath ? memoryErrorMessage(error) : redactSecretString(rawMessage).value;
  if (error instanceof ModelBindingConflictError) return json({ code: "MODEL_BINDING_CHANGED", error: safeMessage }, 409);
  return err(safeMessage, errorStatus(error));
}
