import { describe, expect, it, vi } from "vitest";
import { configBrowser } from "../../src/http/config-routes";
import type { Env } from "../../src/env";

function setup() {
	const secrets = new Map<string, unknown>();
	const settings = new Map<string, unknown>();
	const running = ["s1"];
	const flags: unknown[] = [];
	const workspace = {
		browserSessions: async () => [...running],
		trackBrowserSession: async (id: string) => void running.splice(running.indexOf(id), 1),
		getSecret: async (name: string) => secrets.get(name),
		setSecret: async (name: string, value: string, options: unknown) => void (secrets.set(name, value), flags.push(options)),
		deleteSecret: async (name: string) => void secrets.delete(name),
		getSetting: async (key: string) => settings.get(key),
		setSetting: async (key: string, value: unknown) => void settings.set(key, value),
		deleteSetting: async (key: string) => void settings.delete(key),
	};
	const env = { IRIS_WORKSPACE: { getByName: () => workspace } } as unknown as Env;
	const call = async (method: string, body?: unknown) => {
		const response = await configBrowser(new Request("https://x/config/browser", { method, body: body === undefined ? undefined : JSON.stringify(body) }), env, "id");
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
	return { call, secrets, running, flags };
}

describe("PUT /config/browser", () => {
	it("stores the key, defaults the country to in, and never returns the key", async () => {
		const { call, secrets } = setup();
		const result = await call("PUT", { apiKey: " bu_key " });
		expect(result.body).toEqual({ configured: true, country: "in" });
		expect(secrets.get("browser-use-api-key")).toBe("bu_key");
	});

	it("rejects a bad country or an empty key", async () => {
		const { call, secrets } = setup();
		expect((await call("PUT", { country: "India" })).status).toBe(400);
		expect((await call("PUT", { apiKey: " " })).status).toBe(400);
		expect(secrets.size).toBe(0);
	});

	it("keeps the key unreadable", async () => {
		const { call, flags } = setup();
		await call("PUT", { apiKey: "bu_key" });
		expect(flags[0]).toMatchObject({ proxyOnly: true, agentReadable: false });
	});

	it("stops running sessions before the key goes", async () => {
		const { call, running } = setup();
		const fetcher = vi.fn(async () => new Response("ok"));
		vi.stubGlobal("fetch", fetcher);
		await call("PUT", { apiKey: "old" });
		await call("DELETE");
		vi.unstubAllGlobals();
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(running).toEqual([]);
	});

	it("DELETE turns it off", async () => {
		const { call, secrets } = setup();
		await call("PUT", { apiKey: "bu_key", country: "us" });
		expect((await call("DELETE")).body).toEqual({ configured: false });
		expect(secrets.size).toBe(0);
	});
});
