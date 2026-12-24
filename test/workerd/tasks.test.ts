// Two tasks (two pi sessions) in one real conversation object.
import { Response } from "miniflare";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";

type Channel = { newTask(): Promise<string>; deliverEvent(text: string, operationId: string): Promise<void> };

describe("tasks, in real Durable Objects", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	const texts = async (id: string) => (await harness.readHistory(id)).history.map((entry) => entry.text);
	const open = async () => {
		const { id } = await harness.createSession();
		return { id, channel: (await harness.stub("IRIS_CHANNEL", id)) as unknown as Channel };
	};

	it("gives a new task a clean transcript, and a retried or unlinked event stays on the first one", async () => {
		harness = await createHarness();
		const { id, channel } = await open();
		await harness.sendMessage(id, "about flights", { operationId: "op-1" });

		await channel.newTask();
		expect(await texts(id)).toEqual([]);
		await harness.sendMessage(id, "about taxes", { operationId: "op-2" });
		expect(await texts(id)).not.toContain("about flights");

		// A retry after the switch is still the first task's operation: it is not run again in the new one.
		const retried = await harness.sendMessage(id, "about flights", { operationId: "op-1" });
		expect(retried.status).toBe("done");
		expect(await texts(id)).not.toContain("about flights");

		// An event no task created (one from before tasks, or from POST /event) goes to the first task.
		await channel.deliverEvent("echo: reminder", "schedule-old:1");
		await harness.callRoute(`/sessions/${id}/operations/schedule-old:1`);
		expect(await texts(id)).not.toContain("echo: reminder");
	});

	const get = async (path: string) => (await harness.callRoute(path)).json();
	const post = (path: string, body?: unknown) => harness.callRoute(path, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });

	it("lists, starts and switches tasks over the API, and resets only the active one", async () => {
		harness = await createHarness();
		const { id } = await open();
		await harness.sendMessage(id, "about flights");

		const created = await post(`/sessions/${id}/tasks`, { title: "  taxes\n 2026 " });
		expect(created.status).toBe(201);
		expect(await created.json()).toEqual({ n: 2, title: "taxes 2026", active: true });
		await harness.sendMessage(id, "about taxes");

		expect((await post(`/sessions/${id}/reset`)).status).toBe(200);
		expect(await texts(id)).toEqual([]);
		expect((await post(`/sessions/${id}/tasks/1/switch`)).status).toBe(200);
		expect(await texts(id)).toContain("about flights");
		expect(await get(`/sessions/${id}/tasks`)).toEqual({
			tasks: [
				{ n: 1, title: "", active: true },
				{ n: 2, title: "taxes 2026", active: false },
			],
		});

		expect((await post(`/sessions/${id}/tasks/9/switch`)).status).toBe(404);
		expect((await post(`/sessions/${id}/tasks`, { title: 7 })).status).toBe(400);
		expect((await post("/sessions/nope/tasks")).status).toBe(404);
	});

	it("applies the model setting to a new task, and stop reaches its run", async () => {
		let requests = 0;
		// A model endpoint that never answers.
		harness = await createHarness({ outboundService: () => (requests++, new Promise<never>(() => {})) });
		const { id, channel } = await open();
		await channel.newTask();
		const config = await harness.callRoute("/config/model", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "custom", baseUrl: "https://model.example.com/v1", model: "slow", apiKey: "test-key" }),
		});
		expect(config.status).toBe(200);

		await harness.sendMessage(id, "hello", { wait: false, operationId: "op-hang" });
		await expect.poll(() => requests, { timeout: 10_000 }).toBeGreaterThan(0);

		await harness.callRoute(`/sessions/${id}/stop`, { method: "POST" });
		await expect
			.poll(async () => ((await (await harness.callRoute(`/sessions/${id}/operations/op-hang`)).json()) as { status: string }).status)
			.toBe("error");
	});

	it("does not report a stopped run as a model failure", async () => {
		const sent: string[] = [];
		let asked = 0;
		harness = await createHarness({
			bindings: { TELEGRAM_BOT_TOKEN: "bot-token" },
			outboundService: async (request) => {
				if (!request.url.startsWith("https://api.telegram.org/")) return asked++, new Promise<never>(() => {});
				const { text } = JSON.parse(await request.text()) as { text?: string };
				if (text) sent.push(text);
				return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
			},
		});
		await harness.callRoute("/config/model", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "custom", baseUrl: "https://model.example.com/v1", model: "slow", apiKey: "test-key" }),
		});
		const channel = (await harness.stub("IRIS_CHANNEL", "tg-42")) as unknown as { receiveTelegram(text: string, operationId: string): Promise<void> };
		await channel.receiveTelegram("hello there my friend", "u1");
		await expect.poll(() => asked, { timeout: 10_000 }).toBeGreaterThan(0);
		await channel.receiveTelegram("/stop", "u2");
		await new Promise((resolve) => setTimeout(resolve, 2000));
		expect(sent).toEqual(["Stopped."]);
	});
});
