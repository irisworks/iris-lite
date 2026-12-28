import { describe, expect, it } from "vitest";
import worker from "../src/worker";

const env = {
	GATEWAY: { idFromName: () => "main", get: () => ({ fetch: async () => Response.json({ ok: true }) }) },
	MANAGER_BOT_TOKEN: "t",
	MANAGER_BOT_USERNAME: "m",
	TELEGRAM_WEBHOOK_SECRET: "s",
};

describe("CORS, for /setup on a customer's Worker", () => {
	it("answers the preflight and marks the bot request replies", async () => {
		const preflight = await worker.fetch(new Request("http://gw/bot-requests/abc", { method: "OPTIONS" }), env);
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
		const created = await worker.fetch(new Request("http://gw/bot-requests", { method: "POST" }), env);
		expect(created.headers.get("access-control-allow-origin")).toBe("*");
	});

	it("does not open the Telegram webhook", async () => {
		const update = await worker.fetch(new Request("http://gw/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "s" } }), env);
		expect(update.headers.get("access-control-allow-origin")).toBeNull();
	});
});
