import { describe, expect, it, vi } from "vitest";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { sendBrowserSetupLink, browserLiveViewTool, chooseBrowser, listed, routedBrowserTool, siteOf, stopBrowserTool, type CurrentBrowser, type SiteList } from "../../src/tools/browser-router";

type Result = { output: { text: string }[] };
const fake = (label: string) => ({ name: "browser", description: "d", execute: vi.fn(async () => ({ output: [{ type: "text", text: label }] })) }) as unknown as ToolRegistration;
const run = (tool: ToolRegistration, args: object = { code: "x" }) => (tool.execute as (a: unknown, b: unknown, c: unknown) => Promise<Result>)(args, {}, {});

function setup({ configured = true, cloudflare = fake("cloudflare"), stealth = fake("stealth"), start = undefined as CurrentBrowser | undefined, private: canAsk = true } = {}) {
	const touchStealth = vi.fn(async () => {});
	const learned: SiteList = {};
	let on = start;
	const asked: string[] = [];
	const tool = routedBrowserTool({
		cloudflare,
		stealth,
		stealthConfigured: async () => configured,
		touchStealth,
		offer: { possible: async () => canAsk, asked: () => asked, remember: (host) => void asked.push(host) },
		sites: { read: async () => learned, record: async (host, browser) => void (learned[host] = browser) },
		current: { get: () => on, set: (next) => void (on = next) },
	});
	return { tool, touchStealth, learned };
}
const ran = async (result: Promise<Result>) => (await result).output[0].text;

describe("site list", () => {
	it("takes the named site, else the first address in the code", () => {
		expect(siteOf("WWW.Swiggy.com", "")).toBe("swiggy.com");
		expect(siteOf(undefined, 'goto("https://a.example.org/x")')).toBe("a.example.org");
		expect(siteOf(undefined, "click()")).toBeUndefined();
		expect(siteOf("not a site", "")).toBeUndefined();
		expect(siteOf("Swiggy", 'goto("https://www.swiggy.com/x")')).toBe("swiggy.com");
	});

	it("matches parent domains only", () => {
		expect(listed({ "swiggy.com": "browser-use" }, "im.swiggy.com")).toBe("browser-use");
		expect(listed({ "swiggy.com": "browser-use" }, "notswiggy.com")).toBeUndefined();
	});

	it("chooses: blocked site, then the task's browser, then the list, then the judgement", () => {
		expect(chooseBrowser("browser-use", "cloudflare", "simple")).toBe("browser-use");
		expect(chooseBrowser("cloudflare", "browser-use", "simple")).toBe("browser-use");
		expect(chooseBrowser("cloudflare", undefined, "complex")).toBe("cloudflare");
		expect(chooseBrowser(undefined, undefined, "complex")).toBe("browser-use");
		expect(chooseBrowser(undefined, undefined, undefined)).toBe("cloudflare");
	});
});

describe("routedBrowserTool", () => {
	it("stays on Cloudflare without a Browser Use key", async () => {
		const { tool, touchStealth, learned } = setup({ configured: false });
		expect(await ran(run(tool, { code: "x", task: "complex", site: "example.com" }))).toBe("cloudflare");
		expect(touchStealth).not.toHaveBeenCalled();
		expect(learned).toEqual({});
		expect(tool.name).toBe("browser");
	});

	it("sends a seeded site to Browser Use, arming the idle stop before and after", async () => {
		const { tool, touchStealth } = setup();
		expect(await ran(run(tool, { code: "x", task: "simple", site: "swiggy.com" }))).toBe("stealth");
		expect(touchStealth).toHaveBeenCalledTimes(2);
	});

	it("remembers a site that worked on Cloudflare", async () => {
		const { tool, learned } = setup();
		await run(tool, { code: "Page.navigate", site: "example.com" });
		expect(learned).toEqual({ "example.com": "cloudflare" });
	});

	it("moves a refused site to Browser Use without re-running the step", async () => {
		const cloudflare = fake("Access to shop.example was denied");
		const stealth = fake("stealth");
		const { tool, learned } = setup({ cloudflare, stealth });
		const result = await run(tool, { code: "x", site: "shop.example" });
		expect(result.output.at(-1)?.text).toContain("open the page again");
		expect(stealth.execute).not.toHaveBeenCalled();
		expect(learned).toEqual({ "shop.example": "browser-use" });
		expect(await ran(run(tool))).toBe("stealth");
	});

	it("records nothing for a step that opened nothing", async () => {
		const { tool, learned } = setup();
		await run(tool, { code: "getTargets", site: "example.com" });
		expect(learned).toEqual({});
	});

	it("ignores page text that only mentions a refusal", async () => {
		const { tool, learned } = setup({ cloudflare: fake("Docs: 403 Forbidden and 429 Too Many Requests") });
		await run(tool, { code: "x", site: "docs.example" });
		expect(learned).toEqual({});
	});

	it("catches a refusal on a later step that names no site", async () => {
		const { tool, learned } = setup({ cloudflare: fake("HTTP ERROR 403"), start: { browser: "cloudflare", host: "shop.example", at: Date.now() } });
		await run(tool, { code: "click()" });
		expect(learned).toEqual({ "shop.example": "browser-use" });
	});

	it("forgets the task's browser after the idle period", async () => {
		const { tool } = setup({ start: { browser: "cloudflare", at: Date.now() - 16 * 60_000 } });
		expect(await ran(run(tool, { code: "x", task: "complex" }))).toBe("stealth");
	});

	it("keeps the description of code", () => {
		const described = { ...fake("cloudflare"), parameters: { type: "object", properties: { code: { description: "An async arrow function" } } } } as unknown as ToolRegistration;
		const { tool } = setup({ cloudflare: described });
		expect(JSON.stringify(tool.parameters)).toContain("An async arrow function");
	});

	it("arms the idle stop even when the call fails", async () => {
		const failing = { name: "browser", description: "d", execute: async () => Promise.reject(new Error("boom")) } as unknown as ToolRegistration;
		const { tool, touchStealth } = setup({ stealth: failing });
		await expect(run(tool, { code: "x", task: "complex" })).rejects.toThrow("boom");
		expect(touchStealth).toHaveBeenCalledTimes(2);
	});
});

describe("stopBrowserTool", () => {
	it("stops the browser", async () => {
		const stop = vi.fn(async () => {});
		await run(stopBrowserTool(stop));
		expect(stop).toHaveBeenCalled();
	});
});

describe("browserLiveViewTool", () => {
	const view = async (canSend: boolean, url?: string) => {
		const send = vi.fn(async (_text: string) => true);
		const result = await run(browserLiveViewTool({ canSend: async () => canSend, liveUrl: async () => url, send }), {});
		return { send, said: result.output[0].text };
	};

	it("sends the link to the owner and keeps it from the model", async () => {
		const { send, said } = await view(true, "https://live.example/secret");
		expect(send.mock.calls[0][0]).toContain("https://live.example/secret");
		expect(said).not.toContain("live.example");
	});

	it("sends nothing outside the owner's private chat", async () => {
		expect((await view(false, "https://live.example/secret")).send).not.toHaveBeenCalled();
	});

	it("says so when no cloud browser is open", async () => {
		const { send, said } = await view(true);
		expect(send).not.toHaveBeenCalled();
		expect(said).toContain("no live link");
	});
});

describe("browser setup", () => {
	const deps = (canSend: boolean) => ({ canSend: async () => canSend, link: async () => "https://x/browser/setup#secret", send: vi.fn(async (_t: string) => true) });

	it("sends the link to the owner and keeps it from the model", async () => {
		const d = deps(true);
		expect(await sendBrowserSetupLink(d)).not.toContain("secret");
		expect(d.send.mock.calls[0][0]).toContain("#secret");
	});

	it("sends nothing outside the owner's private chat", async () => {
		const d = deps(false);
		await sendBrowserSetupLink(d);
		expect(d.send).not.toHaveBeenCalled();
	});

	it("offers setup when a site blocks and no key is set", async () => {
		const { tool } = setup({ configured: false, cloudflare: fake("HTTP ERROR 403") });
		const result = await run(tool, { code: "x", site: "shop.example" });
		expect(result.output.at(-1)?.text).toContain("browser_setup");
	});

	it("asks first on a listed site, once, even across other sites", async () => {
		const { tool } = setup({ configured: false, cloudflare: fake("page") });
		const at = async (site: string) => (await run(tool, { code: "x", site })).output[0].text;
		expect(await at("swiggy.com")).toContain("browser_setup");
		expect(await at("swiggy.com")).toBe("page");
		await at("example.com");
		expect(await at("im.swiggy.com")).toBe("page");
	});

	it("does not stop to ask where the owner cannot answer", async () => {
		const { tool } = setup({ configured: false, cloudflare: fake("page"), private: false });
		expect((await run(tool, { code: "x", site: "swiggy.com" })).output[0].text).toBe("page");
	});
});
