// Stands in for the Browser Run binding, so the `agents` browser library can drive a Browser Use cloud browser:
// it answers the few Browser Run session calls the library makes with their Browser Use equivalents.

const API = "https://api.browser-use.com/api/v4/browsers";
const PATH = /^\/v1\/devtools\/browser(?:\/([\w-]+))?(\/json\/(?:list|protocol))?$/;

export interface BrowserUseOptions {
	apiKey: string;
	/** Two-letter proxy country. */
	country: string;
	/** Hard cap on a session: Browser Use bills until it is stopped. Its maximum is 240. */
	timeoutMinutes: number;
	fetcher?: typeof fetch;
}

export function browserUseBinding({ apiKey, country, timeoutMinutes, fetcher = fetch }: BrowserUseOptions) {
	const api = (path: string, method = "GET", body?: unknown) =>
		fetcher(`${API}${path}`, {
			method,
			headers: { "X-Browser-Use-API-Key": apiKey, "Content-Type": "application/json" },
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
				const created = await api("", "POST", { proxyCountryCode: country, timeout: timeoutMinutes });
				if (!created.ok) return created;
				return Response.json({ sessionId: ((await created.json()) as { id: string }).id });
			}
			if (request.method === "DELETE") return api(`/${id}`, "PATCH", { action: "stop" });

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
