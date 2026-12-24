import { describe, expect, it, vi } from "vitest";
import { browserSetup } from "../../src/http/browser-setup";
import { authorize } from "../../src/http/auth";
import type { Env } from "../../src/env";

function setup() {
	const secrets = new Map<string, string>();
	let token: string | undefined = "good";
	const workspace = {
		checkBrowserSetupToken: async (given: string) => given === token,
		useBrowserSetupToken: async (given: string) => (given === token ? ((token = undefined), true) : false),
		getSecret: async (name: string) => secrets.get(name),
		setSecret: async (name: string, value: string) => void secrets.set(name, value),
		deleteSecret: async (name: string) => void secrets.delete(name),
		getSetting: async () => undefined,
		setSetting: async () => {},
		deleteSetting: async () => {},
		browserSessions: async () => [],
	};
	const env = { IRIS_WORKSPACE: { getByName: () => workspace } } as unknown as Env;
	const post = async (body: object, keyStatus = 200) => {
		const fetcher = vi.fn(async () => new Response("{}", { status: keyStatus }));
		const response = await browserSetup(new Request("https://x/browser/setup", { method: "POST", body: JSON.stringify(body) }), env, "id", fetcher as typeof fetch);
		return response.status;
	};
	return { post, secrets, env };
}

describe("/browser/setup", () => {
	it("is open without a bearer token and serves a locked-down page", async () => {
		const { env } = setup();
		const request = new Request("https://x/browser/setup");
		expect(authorize(request, env)).toBeNull();
		const response = await browserSetup(request, env, "id");
		expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
	});

	it("saves a key with a good link, once", async () => {
		const { post, secrets } = setup();
		expect(await post({ token: "good", apiKey: " bu_1 " })).toBe(200);
		expect(secrets.get("browser-use-api-key")).toBe("bu_1");
		expect(await post({ token: "good", apiKey: "bu_2" })).toBe(401);
		expect(secrets.get("browser-use-api-key")).toBe("bu_1");
	});

	it("changes nothing without the link's token", async () => {
		const { post, secrets } = setup();
		expect(await post({ token: "wrong", apiKey: "bu_1" })).toBe(401);
		expect(await post({ remove: true })).toBe(401);
		expect(secrets.size).toBe(0);
	});

	it("keeps the link usable after a wrong key", async () => {
		const { post, secrets } = setup();
		expect(await post({ token: "good", apiKey: "typo" }, 401)).toBe(400);
		expect(secrets.size).toBe(0);
		expect(await post({ token: "good", apiKey: "bu_1" })).toBe(200);
	});

	it("refuses an oversized body before reading it all", async () => {
		const { post } = setup();
		expect(await post({ token: "x".repeat(10_000) })).toBe(413);
	});

	it("turns it off", async () => {
		const { post, secrets } = setup();
		secrets.set("browser-use-api-key", "bu_1");
		expect(await post({ token: "good", remove: true })).toBe(200);
		expect(secrets.size).toBe(0);
	});
});
