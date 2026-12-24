import { describe, expect, it, vi } from "vitest";
import { browserLiveUrl, browserUseBinding, createBrowserProfile, stopBrowserUseSession } from "../../src/tools/browser-use";

const CDP = "https://abc.cdp.example/?token=t";
const SESSION = "https://localhost/v1/devtools/browser/s1";

function setup(session: object = { status: "active", cdpUrl: CDP }) {
	const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith("/browsers") && init?.method === "POST") return Response.json({ id: "s1" }, { status: 201 });
		if (url.endsWith("/browsers/s1")) return Response.json(session);
		if (url.includes("/json/version")) return Response.json({ webSocketDebuggerUrl: "wss://abc.cdp.example/devtools/browser/x?token=t" });
		return Response.json([]);
	});
	const binding = browserUseBinding({ settings: async () => ({ apiKey: "key", country: "in" }), timeoutMinutes: 240, fetcher: fetcher as typeof fetch });
	const calls = () => fetcher.mock.calls.map(([url]) => String(url));
	return { binding, fetcher, calls };
}

describe("browserUseBinding", () => {
	it("creates a session with the proxy country and time cap", async () => {
		const { binding, fetcher } = setup();
		const response = await binding.fetch("https://localhost/v1/devtools/browser?keep_alive=600000", { method: "POST" });
		expect(await response.json()).toEqual({ sessionId: "s1" });
		const [, init] = fetcher.mock.calls[0];
		expect(JSON.parse(String(init?.body))).toEqual({ proxyCountryCode: "in", timeout: 240 });
		expect(new Headers(init?.headers).get("x-browser-use-api-key")).toBe("key");
	});

	it("passes a failed create through", async () => {
		const binding = browserUseBinding({ settings: async () => ({ apiKey: "bad", country: "in" }), timeoutMinutes: 1, fetcher: async () => new Response("no", { status: 401 }) });
		const response = await binding.fetch("https://localhost/v1/devtools/browser", { method: "POST" });
		expect(response.status).toBe(401);
	});

	it("opens the session's websocket over https", async () => {
		const { binding, fetcher, calls } = setup();
		await binding.fetch(SESSION, { headers: { Upgrade: "websocket" } });
		expect(calls().at(-1)).toBe("https://abc.cdp.example/devtools/browser/x?token=t");
		expect(fetcher.mock.calls.at(-1)?.[1]?.headers).toEqual({ Upgrade: "websocket" });
	});

	it("forwards the tab list and protocol, keeping the access token", async () => {
		const { binding, calls } = setup();
		await binding.fetch(`${SESSION}/json/list`);
		await binding.fetch(`${SESSION}/json/protocol`);
		expect(calls()).toContain("https://abc.cdp.example/json/list?token=t");
		expect(calls()).toContain("https://abc.cdp.example/json/protocol?token=t");
	});

	it("answers 410 for an ended session", async () => {
		const { binding } = setup({ status: "stopped", cdpUrl: null });
		expect((await binding.fetch(SESSION, { headers: { Upgrade: "websocket" } })).status).toBe(410);
	});

	it("does not call a running session ended when it has no address yet", async () => {
		const { binding } = setup({ status: "active", cdpUrl: null });
		expect((await binding.fetch(SESSION, { headers: { Upgrade: "websocket" } })).status).toBe(503);
	});

	it("accepts a websocket-style session address", async () => {
		const { binding, calls } = setup({ status: "active", cdpUrl: "wss://abc.cdp.example/?token=t" });
		await binding.fetch(`${SESSION}/json/list`);
		expect(calls()).toContain("https://abc.cdp.example/json/list?token=t");
	});

	it("stops the session on DELETE", async () => {
		const { binding, fetcher } = setup();
		await binding.fetch(SESSION, { method: "DELETE" });
		const [, init] = fetcher.mock.calls[0];
		expect([init?.method, init?.body]).toEqual(["PATCH", '{"action":"stop"}']);
	});

	it("refuses calls it does not imitate", async () => {
		const { binding, fetcher } = setup();
		expect((await binding.fetch("https://localhost/v1/devtools/browser", { headers: { Upgrade: "websocket" } })).status).toBe(400);
		expect((await binding.fetch("https://localhost/v1/other")).status).toBe(400);
		expect(fetcher).not.toHaveBeenCalled();
	});
});

describe("stopBrowserUseSession", () => {
	it("retries a failure that may pass", async () => {
		const fetcher = vi.fn().mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(new Response("", { status: 500 })).mockResolvedValue(new Response("ok"));
		expect((await stopBrowserUseSession("key", "s1", fetcher as typeof fetch, 0)).status).toBe(200);
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it("does not retry a refusal", async () => {
		const fetcher = vi.fn(async () => new Response("no", { status: 401 }));
		await stopBrowserUseSession("key", "s1", fetcher as typeof fetch, 0);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});

describe("profile and live view", () => {
	it("creates a profile and reports a refusal", async () => {
		expect(await createBrowserProfile("key", (async () => Response.json({ id: "p1" })) as typeof fetch)).toBe("p1");
		await expect(createBrowserProfile("key", (async () => new Response("", { status: 401 })) as typeof fetch)).rejects.toThrow("401");
	});

	it("gives a live link only for a running session", async () => {
		const answer = (status: string) => (async () => Response.json({ status, liveUrl: "https://live" })) as typeof fetch;
		expect(await browserLiveUrl("key", "s1", answer("active"))).toBe("https://live");
		expect(await browserLiveUrl("key", "s1", answer("stopped"))).toBeUndefined();
	});
});

describe("a profile they no longer have", () => {
	it("is forgotten and the session is created without it", async () => {
		const forget = vi.fn(async () => {});
		const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) =>
			String(init?.body).includes("profileId") ? new Response("", { status: 404 }) : Response.json({ id: "s1" }),
		);
		const binding = browserUseBinding({ settings: async () => ({ apiKey: "key", country: "in" }), profile: { get: async () => "gone", forget }, timeoutMinutes: 1, fetcher: fetcher as typeof fetch });
		const response = await binding.fetch("https://localhost/v1/devtools/browser", { method: "POST" });
		expect(await response.json()).toEqual({ sessionId: "s1" });
		expect(forget).toHaveBeenCalled();
	});
});
