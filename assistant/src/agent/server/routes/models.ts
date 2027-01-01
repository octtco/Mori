import type { ProviderSecretName } from "../../../kernel/cred_broker.ts";
import { ModelDiscoveryError, type DiscoverModelsInput } from "../../providers/model_discovery.ts";
import {
  CloudModelConflict, CloudModelNotFound, ModelStorageError, checkPresetId,
  type CloudModelBatchInput, type CloudModelPresetInput, type CloudProviderInput, type ModelSettingsPatch,
} from "../../providers/model_settings.ts";
import { redactSecretString } from "../../observability/redaction.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { CLOUD_MODEL_BATCH_PATH } from "../http/context.ts";
import { readModelBody } from "../http/body.ts";
import { json, err } from "../http/response.ts";

const keys = ["learningWorker", "modelSettings"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

export const modelsRoutes = [
  route("GET", "/api/settings/models", (_ctx, deps) => {
    return json({ settings: deps.modelSettings.getSettings() });
  }),

  route("PUT", "/api/settings/models", async ({ req }, deps) => {
    const prevResearchBudget = deps.modelSettings.getSettings().researchDailyBudgetUsd;
    const patch = await readModelBody<ModelSettingsPatch>(req);
    const updated = deps.modelSettings.updateSettings(patch);
    const budgetRaised =
      patch.researchDailyBudgetUsd === null
      || (
        typeof updated.researchDailyBudgetUsd === "number"
        && typeof prevResearchBudget === "number"
        && updated.researchDailyBudgetUsd > prevResearchBudget
      );
    const wokenLearningEvents = budgetRaised && deps.learningWorker
      ? deps.learningWorker.wakeBudgetDeferredEvents()
      : 0;
    return json({
      settings: updated,
      ...(wokenLearningEvents > 0 ? { wokenLearningEvents } : {}),
    });
  }),

  route("POST", "/api/settings/models/discover", async ({ req }, deps) => {
    const body = await readModelBody<DiscoverModelsInput>(req);
    try {
      const result = await deps.modelSettings.discoverModels(body);
      return json(result);
    } catch (error) {
      if (error instanceof ModelDiscoveryError) {
        const transientSecrets = typeof body?.apiKey === "string" && body.apiKey.trim() ? [body.apiKey.trim()] : undefined;
        return err(redactSecretString(error.message, transientSecrets).value, error.status);
      }
      throw error;
    }
  }),

  route("POST", CLOUD_MODEL_BATCH_PATH, async ({ req }, deps) => {
    const body = await readModelBody<CloudModelBatchInput>(req);
    const result = deps.modelSettings.saveCloudModelsBatch(body);
    return json(result, result.created.length ? 201 : 200);
  }),

  route("*", "/api/settings/:kind(cloud-models|cloud-providers)/:id?", async ({ req, url, method: m }, deps, params) => {
    const isProvider = params.kind === "cloud-providers";
    const id = params.id ? decodeURIComponent(params.id) : undefined;
    if (id) checkPresetId(id);
    if (m === "GET") {
      if (isProvider) {
        const providers = deps.modelSettings.listCloudProviders();
        if (!id) return json({ providers });
        const provider = providers.find(item => item.providerId === id);
        return provider ? json({ provider }) : err("Cloud provider not found.", 404);
      }
      const presets = deps.modelSettings.listCloudModels();
      if (!id) return json({ presets });
      const preset = presets.find(item => item.presetId === id);
      return preset ? json({ preset }) : err("Cloud model preset not found.", 404);
    }
    if ((!id && m === "POST") || (id && (m === "PUT" || m === "PATCH"))) {
      const body = await readModelBody<Partial<CloudProviderInput> & Partial<CloudModelPresetInput>>(req);
      try {
        const result = isProvider
          ? deps.modelSettings.saveCloudProvider(body, id)
          : deps.modelSettings.saveCloudModel(body, id, m === "PATCH");
        return json(result, id ? 200 : 201);
      } catch (error) {
        if (typeof body?.apiKey === "string" && body.apiKey.trim()) {
          const msg = redactSecretString(error instanceof Error ? error.message : String(error), [body.apiKey.trim()]).value;
          if (error instanceof CloudModelConflict) throw new CloudModelConflict(msg);
          if (error instanceof CloudModelNotFound) throw new CloudModelNotFound(msg);
          if (error instanceof ModelStorageError) throw new ModelStorageError(msg);
          throw new Error(msg);
        }
        throw error;
      }
    }
    if (id && m === "DELETE") {
      const force = url.searchParams.getAll("force");
      if (force.length > 1 || (force.length && !["true", "false"].includes(force[0]!))) return err("Invalid force flag.");
      return json(isProvider ? deps.modelSettings.deleteCloudProvider(id, force[0] === "true")
        : deps.modelSettings.deleteCloudModel(id, force[0] === "true"));
    }
    return null;
  }),

  route("POST", "/api/settings/secrets", async ({ req }, deps) => {
    const body = await readModelBody<{ key?: ProviderSecretName; value?: string }>(req);
    return body.key && body.value ? json({ secret: deps.modelSettings.setSecret(body.key, body.value) }) : err("key and value required.");
  }),

  route("DELETE", "/api/settings/secrets/:id", (_ctx, deps, params) => {
    return json({ secret: deps.modelSettings.deleteSecret(params.id as ProviderSecretName) });
  }),
];
