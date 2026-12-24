// Stands in for the Browser Run binding, so the `agents` browser library can drive a Browser Use cloud browser:
// it answers the few Browser Run session calls the library makes with their Browser Use equivalents.

const ROOT = "https://api.browser-use.com/api/v4";
const API = `${ROOT}/browsers`;
const PATH = /^\/v1\/devtools\/browser(?:\/([\w-]+))?(\/json\/(?:list|protocol))?$/;

export const BROWSER_USE_KEY_SECRET = "browser-use-api-key";
export const BROWSER_COUNTRY_SETTING = "browser_country";
export const DEFAULT_BROWSER_COUNTRY = "in";
export const BROWSER_PROFILE_SETTING = "browser_profile";

export interface BrowserUseOptions {
	/** Read on every call, so PUT /config/browser needs no redeploy. */
	settings(): Promise<{ apiKey: string; country: string }>;
	/** The saved profile to browse with, asked only when a session is created. */
	profile?: { get(): Promise<string | undefined>; forget(): Promise<void> };
	/** Records which sessions are running, so they can be stopped before the key is removed. */
	track?(sessionId: string, running: boolean): Promise<void>;
	/** Hard cap on a session: Browser Use bills until it is stopped. Its maximum is 240. */
	timeoutMinutes: number;
	fetcher?: typeof fetch;
}

/**
 * Stops a session, retrying what may pass: a session that is not stopped keeps billing, and the browser library
 * only logs a failed close.
 */
export async function stopBrowserUseSession(apiKey: string, id: string, fetcher: typeof fetch = fetch, delayMs = 500): Promise<Response> {
	for (let attempt = 1; ; attempt++) {
		try {
			const response = await fetcher(`${API}/${id}`, {
				method: "PATCH",
				headers: { "X-Browser-Use-API-Key": apiKey, "Content-Type": "application/json" },
				body: JSON.stringify({ action: "stop" }),
			});
			if (attempt === 3 || (response.status !== 429 && response.status < 500)) return response;
		} catch (error) {
			if (attempt === 3) throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
	}
}

export function browserUseBinding({ settings, profile, track, timeoutMinutes, fetcher = fetch }: BrowserUseOptions) {
	const api = async (path: string, method = "GET", body?: unknown) =>
		fetcher(`${API}${path}`, {
			method,
			headers: { "X-Browser-Use-API-Key": (await settings()).apiKey, "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});

	return {
		async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
			const request = new Request(input, init);
			const match = PATH.exec(new URL(request.url).pathname);
			if (!match) return new Response("unsupported browser call", { status: 400 });
			const [, id, subpath] = match;

			if (!id) {
				if (request.method !== "POST") return new Response("unsupported browser call", { status: 400 });
				const { country } = await settings();
				// The profile keeps cookies, so a login outlives the session. JSON drops it when there is none.
				const profileId = await profile?.get();
				const create = (saved?: string) => api("", "POST", { proxyCountryCode: country, timeout: timeoutMinutes, profileId: saved });
				let created = await create(profileId);
				if (profileId && [400, 404, 422].includes(created.status)) {
					await profile?.forget(); // deleted on their side; a logged-out browser beats none
					created = await create();
				}
				if (!created.ok) return created;
				const sessionId = ((await created.json()) as { id: string }).id;
				await track?.(sessionId, true);
				return Response.json({ sessionId });
			}
			if (request.method === "DELETE") {
				const stopped = await stopBrowserUseSession((await settings()).apiKey, id, fetcher);
				if (stopped.ok || stopped.status === 404) await track?.(id, false);
				return stopped;
			}

			const found = await api(`/${id}`);
			if (!found.ok) return found;
			const { status, cdpUrl } = (await found.json()) as { status?: string; cdpUrl?: string | null };
			// 410 is what Browser Run says for an expired session, so the library starts a new one.
			if (status !== "active") return new Response("browser session ended", { status: 410 });
			// Not 410: the library would forget a session that is still running (and billing) and start another.
			if (!cdpUrl) return new Response("browser session not ready", { status: 503 });
			// cdpUrl carries the session's access token, so it is never logged or returned.
			const at = (path: string) => {
				const url = new URL(cdpUrl.replace(/^ws/, "http")); // fetch takes http(s) only
				url.pathname = url.pathname.replace(/\/$/, "") + path;
				return url.toString();
			};
			if (subpath) return fetcher(at(subpath));

			if (request.headers.get("Upgrade") !== "websocket") return new Response("unsupported browser call", { status: 400 });
			const version = await fetcher(at("/json/version"));
			if (!version.ok) return version;
			const socket = new URL(((await version.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl);
			socket.protocol = "https:"; // a Worker opens an outbound WebSocket with fetch, which takes http(s) only
			return fetcher(socket.toString(), { headers: { Upgrade: "websocket" } });
		},
	};
}

/** The owner's saved profile (cookies and logins) on their Browser Use account. */
export async function createBrowserProfile(apiKey: string, fetcher: typeof fetch = fetch): Promise<string> {
	const response = await fetcher(`${ROOT}/profiles`, {
		method: "POST",
		headers: { "X-Browser-Use-API-Key": apiKey, "Content-Type": "application/json" },
		body: JSON.stringify({ name: "iris-owner" }),
	});
	if (!response.ok) throw new Error(`Browser Use would not create a profile: ${response.status}`);
	return ((await response.json()) as { id: string }).id;
}

/** A link that shows the session and lets whoever opens it control it, so it goes to the owner only. */
export async function browserLiveUrl(apiKey: string, sessionId: string, fetcher: typeof fetch = fetch): Promise<string | undefined> {
	const response = await fetcher(`${API}/${sessionId}`, { headers: { "X-Browser-Use-API-Key": apiKey } });
	if (!response.ok) return undefined;
	const { status, liveUrl } = (await response.json()) as { status?: string; liveUrl?: string | null };
	return status === "active" ? (liveUrl ?? undefined) : undefined;
}

export async function deleteBrowserProfile(apiKey: string, profileId: string, fetcher: typeof fetch = fetch): Promise<boolean> {
	const response = await fetcher(`${ROOT}/profiles/${profileId}`, { method: "DELETE", headers: { "X-Browser-Use-API-Key": apiKey } });
	return response.ok || response.status === 404;
}
