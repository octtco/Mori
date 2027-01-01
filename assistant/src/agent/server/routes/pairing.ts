import { PairingError, pairingOrigins } from "../mobile_pairing.ts";
import { parseOptionalJsonObject, readPairingBody } from "../http/body.ts";
import type { RequestContext } from "../http/context.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { err, json } from "../http/response.ts";
import { createRouter, defineRoute } from "../http/router.ts";

const keys = ["mobilePairing"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
interface PairingRequest extends RequestContext {
  body: Record<string, unknown>;
  clientIp?: string;
}

const headers = { "Cache-Control": "no-store" };
const route = defineRoute<Required<Deps>, PairingRequest>(keys);
export const pairingRoutes = [
  route("POST", "/api/pairing/mobile/create", ({ url }, { mobilePairing }) => {
    return json(mobilePairing.createPairing({ baseUrls: pairingOrigins(url) }), 200, headers);
  }),
  route("POST", "/api/pairing/mobile/redeem", ({ body, clientIp }, { mobilePairing }) => {
    return json(mobilePairing.redeemPairing({ code: body.code, expectedInstanceId: body.expectedInstanceId, clientIp }), 200, headers);
  }),
  route("POST", "/api/pairing/mobile/revoke", ({ body }, { mobilePairing }) => {
    if (body.pairingId !== undefined && typeof body.pairingId !== "string") return err("Invalid pairingId.");
    mobilePairing.revokePairing(body.pairingId);
    return json({ ok: true }, 200, headers);
  }),
];
const pairing = createRouter([pairingRoutes]);

// Pairing is unauthenticated. Limit the body before matching even an unknown action.
export async function handlePairing(req: Request, url: URL, { mobilePairing }: Deps, clientIp?: string): Promise<Response> {
  if (!mobilePairing) return err("Pairing unavailable.", 503);
  try {
    const raw = await readPairingBody(req);
    if (raw === null) return json({ error: "Pairing request too large." }, 413, headers);
    const body = parseOptionalJsonObject(raw);
    const ctx = { req, url, body, clientIp, method: req.method };
    return (await pairing.dispatch(ctx, { mobilePairing })) ?? err("Not found.", 404);
  } catch (e) {
    if (e instanceof PairingError) return json({ code: e.code, error: e.message }, e.status, headers);
    return json({ error: "Invalid pairing request." }, 400, headers);
  }
}
