import { describe, expect, it, vi } from "vitest";
import { createBotWithIrisBot } from "../../scripts/install/irisbot.mjs";

function setup(responses: Array<Response | Error>) {
	const calls: { url: string; init?: RequestInit }[] = [];
	const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
		calls.push({ url, init });
		const next = responses.shift();
		if (next === undefined) throw new Error("no response queued");
		if (next instanceof Error) throw next;
		return next;
	});
	const log = vi.fn();
	let clock = 0;
	const args = { log, gatewayUrl: "http://gw", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async (ms: number) => void (clock += ms), now: () => clock, pollMs: 1000, timeoutMs: 10_000 };
	return { args, calls, log };
}

const created = () => Response.json({ id: "req1", pickupSecret: "secret1", botUsername: "acme_iris_bot", createLink: "https://t.me/newbot/mgr/acme_iris_bot?name=Acme%20Iris" }, { status: 201 });

describe("createBotWithIrisBot", () => {
	it("asks the gateway for a bot, shows the link, waits for Create, and returns the token", async () => {
		const { args, calls, log } = setup([created(), Response.json({ status: "waiting" }), Response.json({ status: "ready", botToken: "222:TOKEN" })]);
		await expect(createBotWithIrisBot(args)).resolves.toEqual({ botToken: "222:TOKEN" });

		expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ name: "Iris Lite" }); // the gateway picks the username
		expect(calls[1]!.url).toBe("http://gw/bot-requests/req1");
		expect((calls[1]!.init!.headers as Record<string, string>).authorization).toBe("Bearer secret1");
		expect(log.mock.calls[0]![0]).toContain("https://t.me/newbot/mgr/acme_iris_bot");
		expect(JSON.stringify(log.mock.calls)).not.toContain("222:TOKEN");
	});

	it("keeps waiting through a dropped connection", async () => {
		const { args } = setup([created(), new TypeError("fetch failed"), Response.json({ status: "ready", botToken: "t" })]);
		await expect(createBotWithIrisBot(args)).resolves.toEqual({ botToken: "t" });
	});

	it("says what to do when the gateway cannot be reached", async () => {
		const { args } = setup([new TypeError("fetch failed")]);
		await expect(createBotWithIrisBot(args)).rejects.toThrow(/could not reach the Iris gateway at http:\/\/gw.*paste a BotFather token.*Nothing was changed/);
	});

	it("tells the person how long to wait when the gateway rate-limits them, and does not retry", async () => {
		const { args, calls } = setup([Response.json({ error: "too many requests, try again later" }, { status: 429, headers: { "retry-after": "37" } })]);
		await expect(createBotWithIrisBot(args)).rejects.toThrow(/too many requests from this address.*about 37 seconds.*Nothing was changed/);
		expect(calls).toHaveLength(1);
	});

	it("reports a refused request", async () => {
		await expect(createBotWithIrisBot(setup([Response.json({ error: "busy" }, { status: 503 })]).args)).rejects.toThrow(/refused the request: busy.*Nothing was changed/);
	});

	it("fails clearly when the request expires, when the token cannot be fetched, and when nobody taps Create", async () => {
		await expect(createBotWithIrisBot(setup([created(), Response.json({ error: "x" }, { status: 404 })]).args)).rejects.toThrow(/expired/);
		await expect(createBotWithIrisBot(setup([created(), Response.json({ status: "failed" })]).args)).rejects.toThrow(/could not get the new bot's token/);
		await expect(createBotWithIrisBot(setup([created(), ...Array.from({ length: 20 }, () => Response.json({ status: "waiting" }))]).args)).rejects.toThrow(/timed out.*change the name or username.*copy its token from @BotFather/);
	});

	it("tells the person not to edit the name or username in Telegram", async () => {
		const { args, log } = setup([created(), Response.json({ status: "ready", botToken: "t" })]);
		await createBotWithIrisBot(args);
		expect(log.mock.calls.flat().join("\n")).toMatch(/Don't change the name or username in Telegram/);
	});

	it("stops on a refused status check, and names the gateway error when it times out", async () => {
		await expect(createBotWithIrisBot(setup([created(), Response.json({ error: "bad secret" }, { status: 401 })]).args)).rejects.toThrow(/refused the status check: 401 bad secret/);
		const down = Array.from({ length: 20 }, () => Response.json({ error: "boom" }, { status: 500 }));
		await expect(createBotWithIrisBot(setup([created(), ...down]).args)).rejects.toThrow(/last gateway error: 500 boom/);
	});

	it("reports an HTML error page by its status, not as a connection problem", async () => {
		await expect(createBotWithIrisBot(setup([new Response("<html>", { status: 502 })]).args)).rejects.toThrow(/refused the request: 502/);
	});
});
