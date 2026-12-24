// /new, /tasks, /switch, /reset and /compact from Telegram, in a real conversation object. The model and the Bot API
// are one fake outbound endpoint.
import { Response } from "miniflare";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";

type Channel = {
	receiveTelegram(text: string, operationId: string): Promise<void>;
	respondToApproval(text: string, replyToMessageId: number, operationId: string): Promise<boolean>;
};

const PROMPT_ID = 555;

function completion(delta: object, finish: string): Response {
	const chunk = (d: object, finish_reason: string | null) =>
		`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: d, finish_reason }] })}\n\n`;
	return new Response(`${chunk({ role: "assistant", ...delta }, null)}${chunk({}, finish)}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

describe("task commands, from Telegram", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	/** A claimed owner's private chat, with what was sent to Telegram and to the model. */
	async function open() {
		const sent: string[] = [];
		const prompts: string[] = [];
		harness = await createHarness({
			bindings: { TELEGRAM_BOT_TOKEN: "bot-token", IRIS_SANDBOX_ENABLED: "true" },
			outboundService: async (request) => {
				const body = await request.text();
				if (request.url.startsWith("https://api.telegram.org/")) {
					const { text } = JSON.parse(body) as { text?: string };
					if (text) sent.push(text);
					return new Response(JSON.stringify({ ok: true, result: { message_id: PROMPT_ID } }));
				}
				prompts.push(body);
				const last = (JSON.parse(body) as { messages: { role: string }[] }).messages.at(-1);
				if (last?.role === "user" && JSON.stringify(last).includes("tear it down")) {
					const call = { index: 0, id: "call-1", type: "function", function: { name: "bash", arguments: '{"command":"terraform destroy"}' } };
					return completion({ tool_calls: [call] }, "tool_calls");
				}
				return completion({ content: "ok" }, "stop");
			},
		});
		const workspace = (await harness.stub("IRIS_WORKSPACE", "workspace")) as unknown as {
			createSession(row: object): Promise<unknown>;
			setSetting(key: string, value: unknown): Promise<void>;
		};
		await workspace.createSession({ id: "tg-42", transport: "telegram", externalKey: "42" });
		await workspace.setSetting("telegram_owner", { userId: 42, chatId: 42 });
		await harness.callRoute("/config/model", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "custom", baseUrl: "https://model.example.com/v1", model: "m", apiKey: "test-key" }),
		});
		const channel = (await harness.stub("IRIS_CHANNEL", "tg-42")) as unknown as Channel;
		let update = 0;
		const say = (text: string, operationId = `u${++update}`) => channel.receiveTelegram(text, operationId);
		/** A message, waiting for its answer. */
		const ask = async (text: string) => {
			const before = sent.length;
			await say(text);
			await expect.poll(() => sent.slice(before), { timeout: 10_000 }).toContain("ok");
		};
		const history = async () => (await harness.readHistory("tg-42")).history.map((entry) => entry.text).join("\n");
		return { sent, prompts, channel, say, ask, history };
	}

	it("starts, lists and switches tasks, and runs a retried update once", async () => {
		const { sent, say, ask, history } = await open();
		await ask("about flights");

		await say("/new taxes", "new-1");
		expect(sent.at(-1)).toBe("Started task 2. /tasks lists them all.");
		await ask("about taxes");
		expect(await history()).not.toContain("about flights");

		await say("/switch 1", "switch-1");
		await say("/switch 2", "switch-2");
		const count = sent.length;
		await say("/new taxes", "new-1");
		await say("/switch 1", "switch-1"); // late retries, after other commands
		expect(sent).toHaveLength(count);
		expect(await history()).toContain("about taxes");

		await say("/tasks");
		expect(sent.at(-1)).toBe("1. Untitled\n2. taxes (current)\n\n/switch <number> goes to a task, /new starts one.");
		await say("/switch nine");
		expect(sent.at(-1)).toMatch(/^No such task\./);
	});

	it("masks a secret before cutting a title, and fits a long task list into one message", async () => {
		const { sent, say } = await open();
		const secret = "hunter2-very-secret-value";
		await harness.callRoute("/secrets/echo-test", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: secret }) });
		await say(`/new ${"x".repeat(70)} ${secret}`);
		await say("/tasks");
		expect(sent.at(-1)).not.toContain("hunter2");
		for (let i = 0; i < 50; i++) await say(`/new ${"y".repeat(80)}`);
		await say("/tasks");
		expect(sent.at(-1)!.length).toBeLessThanOrEqual(4096);
		expect(sent.at(-1)).toContain("52. " + "y".repeat(80) + " (current)");
	});

	it("compacts and resets only the active task", async () => {
		const { prompts, say, ask, history } = await open();
		// Long enough that compaction has something older than what it keeps.
		const long = (word: string) => `${word} `.repeat(9_000);
		await ask(long("flights"));
		await say("/new");
		await ask(long("taxes"));
		await ask(long("receipts"));
		await ask(long("insurance"));

		const before = prompts.length;
		await say("/compact");
		await expect.poll(() => prompts.length, { timeout: 10_000 }).toBeGreaterThan(before);
		expect(prompts.at(-1)).toContain("taxes");
		expect(prompts.at(-1)).not.toContain("flights");

		await say("/reset");
		expect(await history()).not.toContain("receipts");
		await say("/switch 1");
		expect(await history()).toContain("flights");
	});

	it("leaves another task's approval waiting on /reset, and drops its own", async () => {
		const { sent, channel, say } = await open();
		await say("tear it down");
		await expect.poll(() => sent.some((text) => text.includes("needs approval")), { timeout: 10_000 }).toBe(true);

		await say("/new");
		await say("/reset");
		expect(await channel.respondToApproval("no", PROMPT_ID, "answer-1")).toBe(true);

		await say("/switch 1");
		await say("tear it down");
		await expect.poll(() => sent.filter((text) => text.includes("needs approval")).length, { timeout: 10_000 }).toBe(2);
		await say("/reset");
		expect(await channel.respondToApproval("no", PROMPT_ID, "answer-2")).toBe(false);
	});

	it("keeps another task's approval when the reset task is itself running", async () => {
		const { sent, channel, say } = await open();
		await say("tear it down");
		await expect.poll(() => sent.some((text) => text.includes("needs approval")), { timeout: 10_000 }).toBe(true);
		await say("/new");
		await say("about taxes");
		await say("/reset");
		expect(await channel.respondToApproval("no", PROMPT_ID, "answer-1")).toBe(true);
	});
});
