import { describe, expect, it, vi } from "vitest";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { routedBrowserTool, stopBrowserTool } from "../../src/tools/browser-router";

const fake = (label: string) => ({ name: "browser", execute: vi.fn(async () => ({ output: [{ type: "text", text: label }] })) }) as unknown as ToolRegistration;
const run = (tool: ToolRegistration) => (tool.execute as (a: unknown, b: unknown, c: unknown) => Promise<{ output: { text: string }[] }>)({ code: "x" }, {}, {});

function setup(configured: boolean, stealth = fake("stealth")) {
	const touchStealth = vi.fn(async () => {});
	const tool = routedBrowserTool({ cloudflare: fake("cloudflare"), stealth, stealthConfigured: async () => configured, touchStealth });
	return { tool, touchStealth };
}

describe("routedBrowserTool", () => {
	it("stays on Cloudflare without a Browser Use key", async () => {
		const { tool, touchStealth } = setup(false);
		expect((await run(tool)).output[0].text).toBe("cloudflare");
		expect(touchStealth).not.toHaveBeenCalled();
		expect(tool.name).toBe("browser");
	});

	it("uses Browser Use once configured, arming the idle stop before and after", async () => {
		const { tool, touchStealth } = setup(true);
		expect((await run(tool)).output[0].text).toBe("stealth");
		expect(touchStealth).toHaveBeenCalledTimes(2);
	});

	it("arms the idle stop even when the call fails", async () => {
		const failing = { name: "browser", execute: async () => Promise.reject(new Error("boom")) } as unknown as ToolRegistration;
		const { tool, touchStealth } = setup(true, failing);
		await expect(run(tool)).rejects.toThrow("boom");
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
