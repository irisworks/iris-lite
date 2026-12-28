import { describe, expect, it } from "vitest";
import { BotHandoff, handoffRoutes, telegramUsernameTaken } from "../src/handoff";

function setup(opts: { tokenFails?: boolean } = {}) {
	let now = 1_000_000;
	const handoff = new BotHandoff({
		managerUsername: "iris_manager_bot",
		manager: { getManagedBotToken: async () => { if (opts.tokenFails) throw new Error("telegram down"); return "222:CUSTOMER_TOKEN"; } },
		now: () => now,
		ttlMs: 60_000,
	});
	return { handoff, advance: (ms: number) => { now += ms; }, routes: handoffRoutes(handoff) };
}

describe("BotHandoff", () => {
	it("gives the person a link with their name and username, and a secret only the installer holds", async () => {
		const { handoff } = setup();
		const made = await handoff.create({ name: "Acme Iris", botUsername: "@Acme_Iris_Bot" });
		if (!made.ok) throw new Error(made.error);
		expect(made.createLink).toBe("https://t.me/newbot/iris_manager_bot/acme_iris_bot?name=Acme%20Iris");
		expect(made.pickupSecret).toMatch(/^[\w-]{43}$/);
	});

	it("hands the token over once, after the bot is created", async () => {
		const { handoff } = setup();
		const made = await handoff.create({ botUsername: "acme_iris_bot" });
		if (!made.ok) throw new Error(made.error);

		expect((await handoff.pickup(made.id, made.pickupSecret)).body).toEqual({ status: "waiting" });
		await handoff.onManagedBot({ id: 7, username: "Acme_Iris_Bot" });
		expect(JSON.stringify(handoff.export())).not.toContain("CUSTOMER_TOKEN"); // never stored
		expect(await handoff.pickup(made.id, made.pickupSecret)).toEqual({ code: 200, body: { status: "ready", botToken: "222:CUSTOMER_TOKEN" } });
		expect((await handoff.pickup(made.id, made.pickupSecret)).code).toBe(404);
	});

	it("says who tapped Create", async () => {
		const { handoff } = setup();
		const made = await handoff.create({ botUsername: "acme_iris_bot" });
		if (!made.ok) throw new Error(made.error);
		handoff.onManagedBot({ id: 7, username: "acme_iris_bot" }, 42);
		expect((await handoff.pickup(made.id, made.pickupSecret)).body.ownerId).toBe(42);
	});

	it("refuses a wrong secret and never reveals the token to it", async () => {
		const { handoff } = setup();
		const made = await handoff.create({ botUsername: "acme_iris_bot" });
		if (!made.ok) throw new Error(made.error);
		await handoff.onManagedBot({ id: 7, username: "acme_iris_bot" });
		const attempt = await handoff.pickup(made.id, "not-the-secret");
		expect(attempt.code).toBe(404);
		expect(JSON.stringify(attempt.body)).not.toContain("CUSTOMER_TOKEN");
		expect((await handoff.pickup(made.id, made.pickupSecret)).body.status).toBe("ready");
	});

	it("never hands out a bot a second time, even after a restart", async () => {
		const { handoff } = setup();
		handoff.importIssued([7]);
		const made = await handoff.create({ botUsername: "acme_iris_bot" });
		if (!made.ok) throw new Error(made.error);
		handoff.onManagedBot({ id: 7, username: "acme_iris_bot" });
		expect((await handoff.pickup(made.id, made.pickupSecret)).body).toEqual({ status: "waiting" });
	});

	it("ignores a bot nobody asked for", async () => {
		const { handoff } = setup();
		const made = await handoff.create({ botUsername: "acme_iris_bot" });
		if (!made.ok) throw new Error(made.error);
		await handoff.onManagedBot({ id: 8, username: "a_stranger_bot" });
		expect((await handoff.pickup(made.id, made.pickupSecret)).body.status).toBe("waiting");
	});

	it("expires an old request", async () => {
		const { handoff, advance } = setup();
		const made = await handoff.create({ botUsername: "acme_iris_bot" });
		if (!made.ok) throw new Error(made.error);
		advance(61_000);
		expect((await handoff.pickup(made.id, made.pickupSecret)).code).toBe(404);
	});

	it("lets the installer poll again when the token fetch fails", async () => {
		let calls = 0;
		const handoff = new BotHandoff({ managerUsername: "m", manager: { getManagedBotToken: async () => { if (++calls === 1) throw new Error("telegram down"); return "t"; } } });
		const made = await handoff.create({ botUsername: "acme_iris_bot" });
		if (!made.ok) throw new Error(made.error);
		handoff.onManagedBot({ id: 7, username: "acme_iris_bot" });
		expect((await handoff.pickup(made.id, made.pickupSecret)).body).toEqual({ status: "waiting" });
		expect((await handoff.pickup(made.id, made.pickupSecret)).body).toEqual({ status: "ready", botToken: "t" });
	});

	it("gives one username to only one of two requests made at the same moment", async () => {
		const { handoff } = setup();
		const [a, b] = await Promise.all([handoff.create({ botUsername: "acme_iris_bot" }), handoff.create({ botUsername: "acme_iris_bot" })]);
		expect([a.ok, b.ok].sort()).toEqual([false, true]);
	});

	it("rejects an invalid or taken username", async () => {
		const { handoff } = setup();
		expect((await handoff.create({ botUsername: "nope" })).ok).toBe(false);
		expect((await handoff.create({ botUsername: "acme_iris_bot" })).ok).toBe(true);
		expect((await handoff.create({ botUsername: "ACME_IRIS_BOT" })).ok).toBe(false);
	});

	it("picks a valid username when none is chosen", async () => {
		const made = await setup().handoff.create({});
		if (!made.ok) throw new Error(made.error);
		expect(made.botUsername).toMatch(/^iris_[a-z0-9]{6}_bot$/);
	});
});

describe("handoff routes", () => {
	it("create then poll over HTTP", async () => {
		const { handoff, routes } = setup();
		const created = await routes(new Request("http://gw/bot-requests", { method: "POST", body: JSON.stringify({ name: "Acme", botUsername: "acme_iris_bot" }) }));
		expect(created?.status).toBe(201);
		const { id, pickupSecret } = (await created!.json()) as { id: string; pickupSecret: string };

		const poll = async () => (await routes(new Request(`http://gw/bot-requests/${id}`, { headers: { authorization: `Bearer ${pickupSecret}` } })))!;
		expect(await (await poll()).json()).toEqual({ status: "waiting" });
		await handoff.onManagedBot({ id: 1, username: "acme_iris_bot" });
		expect(await (await poll()).json()).toEqual({ status: "ready", botToken: "222:CUSTOMER_TOKEN" });
	});

	it("does not handle other routes", async () => {
		expect(await setup().routes(new Request("http://gw/other"))).toBeUndefined();
	});
});

describe("BotHandoff persistence and limits", () => {
	it("can be saved and restored, as a Durable Object does", async () => {
		const { handoff } = setup();
		const made = await handoff.create({ botUsername: "acme_iris_bot" });
		if (!made.ok) throw new Error(made.error);
		await handoff.onManagedBot({ id: 7, username: "acme_iris_bot" });

		const restored = new BotHandoff({ managerUsername: "iris_manager_bot", manager: { getManagedBotToken: async () => "x" }, now: () => 1_000_000 });
		restored.import(JSON.parse(JSON.stringify(handoff.export())));
		expect((await restored.pickup(made.id, made.pickupSecret)).body).toEqual({ status: "ready", botToken: "x" });
	});

	it("refuses new requests when too many are waiting", async () => {
		const handoff = new BotHandoff({ managerUsername: "m", manager: { getManagedBotToken: async () => "x" }, maxLive: 2 });
		expect((await handoff.create({})).ok).toBe(true);
		expect((await handoff.create({})).ok).toBe(true);
		expect(await handoff.create({})).toMatchObject({ ok: false });
	});
});

describe("usernames already taken on Telegram", () => {
	const make = (taken: (u: string) => Promise<boolean>) => new BotHandoff({ managerUsername: "mgr", manager: { getManagedBotToken: async () => "t" }, usernameTaken: taken });

	it("refuses a taken username with 409 before showing any link", async () => {
		const handoff = make(async (u) => u === "taken_bot");
		expect(await handoff.create({ botUsername: "taken_bot" })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("already taken on Telegram") });
		expect(await handoff.create({ botUsername: "free_one_bot" })).toMatchObject({ ok: true });
	});

	it("picks another random username when the first pick is taken", async () => {
		let calls = 0;
		const created = await make(async () => ++calls === 1).create({});
		expect(created).toMatchObject({ ok: true });
		expect(calls).toBe(2);
	});

	it("refuses a chosen name it cannot check, but still picks one", async () => {
		const offline = make(async () => { throw new Error("offline"); });
		expect(await offline.create({ botUsername: "any_name_bot" })).toMatchObject({ ok: false, status: 503 });
		expect(await offline.create({})).toMatchObject({ ok: true });
	});

	it("reads the public t.me page: a bot page has a title, an unused name does not", async () => {
		const page = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
		expect(await telegramUsernameTaken(page('<div class="tgme_page_title">Bot</div>'))("x_bot")).toBe(true);
		expect(await telegramUsernameTaken(page("<title>Telegram: Contact @x_bot</title>"))("x_bot")).toBe(false);
		await expect(telegramUsernameTaken(page("", 429))("x_bot")).rejects.toThrow();
	});
});
