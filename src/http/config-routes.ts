import type { Env } from "../env";
import { errorResponse } from "./errors";
import { readJsonBody } from "../sessions/sessions-routes";
import {
	isDirectBaseUrl,
	liveModels,
	MODEL_API_KEY_SECRET,
	MODEL_BASE_URL_SETTING,
	MODEL_COST_INPUT_SETTING,
	MODEL_COST_OUTPUT_SETTING,
	MODEL_PROVIDER_SETTING,
	DEFAULT_MODEL_PROVIDER,
	MODEL_REGION_SETTING,
	MODEL_SETTING,
} from "../models/live-models";
import { BROWSER_COUNTRY_SETTING, BROWSER_PROFILE_SETTING, BROWSER_USE_KEY_SECRET, DEFAULT_BROWSER_COUNTRY, deleteBrowserProfile, stopBrowserUseSession } from "../tools/browser-use";

export const CONFIG_MODEL_PATH = "/config/model";

const REAL_PROVIDERS = new Set(["anthropic", "openai", "workers-ai", "azure-foundry", "custom", "amazon-bedrock"]);

export async function configModel(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method !== "PUT") return errorResponse(405, "method_not_allowed", "use PUT", id);

	let body: {
		provider?: string;
		apiKey?: string;
		model?: string;
		baseUrl?: string;
		region?: string;
		costPerMillionInput?: number;
		costPerMillionOutput?: number;
	};
	try {
		body = (await readJsonBody(request)) as typeof body;
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", id);
	}
	if (body.provider !== undefined && !REAL_PROVIDERS.has(body.provider)) {
		return errorResponse(400, "bad_request", `provider must be one of ${[...REAL_PROVIDERS].join(", ")}`, id);
	}
	// An empty string would be saved and then shadow the deploy-time value, so it is not accepted.
	for (const field of ["apiKey", "model", "baseUrl", "region"] as const) {
		const value = body[field];
		if (value !== undefined && (typeof value !== "string" || value.trim() === "")) {
			return errorResponse(400, "bad_request", `${field} must be a non-empty string`, id);
		}
	}
	// Only the azure-foundry/custom direct lane has no pricing table of its own (#344); a cost
	// rate elsewhere would be silently ignored, which is worse than rejecting it outright.
	for (const field of ["costPerMillionInput", "costPerMillionOutput"] as const) {
		const value = body[field];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			return errorResponse(400, "bad_request", `${field} must be a non-negative number`, id);
		}
		const provider = body.provider ?? ((await env.IRIS_WORKSPACE.getByName("workspace").getSetting(MODEL_PROVIDER_SETTING)) as string | undefined) ?? env.IRIS_MODEL_PROVIDER;
		if (provider !== "azure-foundry" && provider !== "custom") {
			return errorResponse(400, "bad_request", `${field} only applies to the azure-foundry or custom provider`, id);
		}
	}

	const workspace = env.IRIS_WORKSPACE.getByName("workspace");
	const configuredProvider = (await workspace.getSetting(MODEL_PROVIDER_SETTING)) as string | undefined;
	const provider = body.provider ?? configuredProvider ?? env.IRIS_MODEL_PROVIDER ?? DEFAULT_MODEL_PROVIDER;
	// A provider switch re-checks the stored URL too: it was validated for the provider it was saved under.
	const baseUrl = body.baseUrl ?? ((await workspace.getSetting(MODEL_BASE_URL_SETTING)) as string | undefined);
	const direct = provider === "azure-foundry" || provider === "custom";
	if ((body.baseUrl !== undefined || direct) && baseUrl !== undefined && !isDirectBaseUrl(provider, baseUrl)) {
		const requirement = provider === "azure-foundry" ? "a valid HTTPS Azure AI Foundry endpoint" : "a valid HTTPS endpoint for a direct provider, on a public host (not localhost, a private or link-local address, or an internal name)";
		return errorResponse(400, "bad_request", `baseUrl must be ${requirement}`, id);
	}
	// Switching provider drops the previous provider's stored model id and key unless this request replaces them.
	if (body.provider !== undefined && body.provider !== configuredProvider) {
		if (body.model === undefined) await workspace.deleteSetting(MODEL_SETTING);
		if (body.apiKey === undefined) await workspace.deleteSecret(MODEL_API_KEY_SECRET);
	}
	if (body.provider !== undefined) await workspace.setSetting(MODEL_PROVIDER_SETTING, body.provider);
	if (body.model !== undefined) await workspace.setSetting(MODEL_SETTING, body.model);
	if (body.baseUrl !== undefined) await workspace.setSetting(MODEL_BASE_URL_SETTING, body.baseUrl);
	if (body.region !== undefined) await workspace.setSetting(MODEL_REGION_SETTING, body.region);
	if (body.costPerMillionInput !== undefined) await workspace.setSetting(MODEL_COST_INPUT_SETTING, body.costPerMillionInput);
	if (body.costPerMillionOutput !== undefined) await workspace.setSetting(MODEL_COST_OUTPUT_SETTING, body.costPerMillionOutput);
	// A key never lands in the plain settings table - only the encrypted secret.
	if (body.apiKey !== undefined) await workspace.setSecret(MODEL_API_KEY_SECRET, body.apiKey, { source: "api" });

	const [storedProvider, model, storedBaseUrl, storedRegion, apiKey, costInput, costOutput] = await Promise.all([
		workspace.getSetting(MODEL_PROVIDER_SETTING) as Promise<string | undefined>,
		workspace.getSetting(MODEL_SETTING) as Promise<string | undefined>,
		workspace.getSetting(MODEL_BASE_URL_SETTING) as Promise<string | undefined>,
		workspace.getSetting(MODEL_REGION_SETTING) as Promise<string | undefined>,
		workspace.getSecret(MODEL_API_KEY_SECRET),
		workspace.getSetting(MODEL_COST_INPUT_SETTING) as Promise<number | undefined>,
		workspace.getSetting(MODEL_COST_OUTPUT_SETTING) as Promise<number | undefined>,
	]);
	const { source } = liveModels(env, {
		provider: storedProvider,
		model,
		baseUrl: storedBaseUrl,
		region: storedRegion,
		apiKey,
		costPerMillionInput: costInput,
		costPerMillionOutput: costOutput,
	});
	return Response.json({
		provider: storedProvider ?? env.IRIS_MODEL_PROVIDER ?? DEFAULT_MODEL_PROVIDER,
		model,
		baseUrl: storedBaseUrl,
		region: storedRegion,
		source,
		...(costInput !== undefined || costOutput !== undefined ? { costPerMillionInput: costInput, costPerMillionOutput: costOutput } : {}),
	});
}

export const CONFIG_BROWSER_PATH = "/config/browser";

/** Stops running sessions while their key is still stored: afterwards nothing could, and they bill for hours. */
async function stopRunningSessions(env: Env): Promise<void> {
	const workspace = env.IRIS_WORKSPACE.getByName("workspace");
	const apiKey = await workspace.getSecret(BROWSER_USE_KEY_SECRET);
	if (!apiKey) return;
	for (const id of await workspace.browserSessions()) {
		try {
			const stopped = await stopBrowserUseSession(apiKey, id);
			if (!stopped.ok && stopped.status !== 404) console.error(`could not stop browser session ${id}: ${stopped.status}`);
		} catch (error) {
			console.error(`could not stop browser session ${id}`, error);
		}
		await workspace.trackBrowserSession(id, false); // the old key is going either way
	}
}

/** Stores the key and/or proxy country. The same key again keeps the saved logins. */
export async function saveBrowserKey(env: Env, apiKey?: string, country?: string): Promise<void> {
	const workspace = env.IRIS_WORKSPACE.getByName("workspace");
	if (apiKey !== undefined && apiKey !== (await workspace.getSecret(BROWSER_USE_KEY_SECRET))) {
		await stopRunningSessions(env);
		await workspace.deleteSetting(BROWSER_PROFILE_SETTING); // it belongs to the previous key's account
		// proxyOnly: neither the model nor GET /secrets can read it back.
		await workspace.setSecret(BROWSER_USE_KEY_SECRET, apiKey, { proxyOnly: true, agentReadable: false, source: "api" });
	}
	if (country !== undefined) await workspace.setSetting(BROWSER_COUNTRY_SETTING, country);
}

/** Goes back to Cloudflare's browser only. */
export async function removeBrowserKey(env: Env): Promise<{ profileDeleted: boolean }> {
	const workspace = env.IRIS_WORKSPACE.getByName("workspace");
	await stopRunningSessions(env);
	// Revoking access also removes the saved logins, while the key that can do it is still here.
	const oldKey = await workspace.getSecret(BROWSER_USE_KEY_SECRET);
	const profileId = (await workspace.getSetting(BROWSER_PROFILE_SETTING)) as string | undefined;
	const profileDeleted = !profileId || (oldKey !== undefined && (await deleteBrowserProfile(oldKey, profileId).catch(() => false)));
	await workspace.deleteSecret(BROWSER_USE_KEY_SECRET);
	await workspace.deleteSetting(BROWSER_COUNTRY_SETTING);
	await workspace.deleteSetting(BROWSER_PROFILE_SETTING);
	await workspace.deleteSetting("browser_sites"); // also the way to undo a wrongly learned site
	return { profileDeleted };
}

/** PUT turns Browser Use on (or changes its proxy country); DELETE goes back to Cloudflare's browser only. */
export async function configBrowser(request: Request, env: Env, id: string): Promise<Response> {
	const workspace = env.IRIS_WORKSPACE.getByName("workspace");
	if (request.method === "DELETE") {
		return Response.json({ configured: false, ...(await removeBrowserKey(env)) });
	}
	if (request.method !== "PUT") return errorResponse(405, "method_not_allowed", "use PUT or DELETE", id);

	let body: { apiKey?: unknown; country?: unknown };
	try {
		body = (await readJsonBody(request)) as typeof body;
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", id);
	}
	const { apiKey, country } = body ?? {};
	if (apiKey !== undefined && (typeof apiKey !== "string" || apiKey.trim() === "")) {
		return errorResponse(400, "bad_request", "apiKey must be a non-empty string", id);
	}
	if (country !== undefined && (typeof country !== "string" || !/^[a-z]{2}$/.test(country))) {
		return errorResponse(400, "bad_request", "country must be a two-letter lowercase code", id);
	}
	await saveBrowserKey(env, apiKey?.trim(), country);
	return Response.json({
		configured: (await workspace.getSecret(BROWSER_USE_KEY_SECRET)) !== undefined,
		country: (await workspace.getSetting(BROWSER_COUNTRY_SETTING)) ?? DEFAULT_BROWSER_COUNTRY,
	});
}
