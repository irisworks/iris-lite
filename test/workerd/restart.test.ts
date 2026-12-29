// The conversation object's timers and crash recovery share one Durable Object alarm: a run cut off by an
// eviction or deploy must resume by itself, and a model request that hangs must still be given up on.
import { Response } from "miniflare";
import { describe, expect, it } from "vitest";
import { createHarness, type HarnessOptions } from "./harness";

const completion = (content: string) => {
	const chunk = (choice: object) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, ...choice }] })}\n\n`;
	return new Response(`${chunk({ delta: { role: "assistant", content } })}${chunk({ delta: {}, finish_reason: "stop" })}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};

/** A real provider whose chat requests never answer until `model.hang` is false. */
function fakeModel() {
	const model = { hang: true, asked: 0 };
	const options: HarnessOptions = {
		bindings: { IRIS_MODEL_PROVIDER: "custom", IRIS_MODEL_BASE_URL: "https://ai.example.com/v1", IRIS_MODEL: "fake", IRIS_MODEL_API_KEY: "key" },
		outboundService: async (request) => {
			if ((await request.text()).includes("Name the task")) return completion("a task");
			model.asked++;
			if (model.hang) return new Promise(() => {});
			return completion("resumed answer");
		},
	};
	return { model, options };
}

describe("a run and the object's alarm", () => {
	it.concurrent("resumes a run cut off by a restart, with no request to wake it", async ({ onTestFinished }) => {
		const { model, options } = fakeModel();
		const before = await createHarness(options);
		const { id } = await before.createSession();
		await before.sendMessage(id, "hello", { wait: false });
		await expect.poll(() => model.asked, { timeout: 10_000 }).toBe(1);
		await before.dispose();

		model.hang = false;
		const after = await createHarness({ ...options, persistPath: before.persistPath, bindings: before.bindings });
		onTestFinished(() => after.dispose());
		await expect.poll(() => model.asked, { timeout: 80_000 }).toBe(2);
		await expect.poll(async () => (await after.readHistory(id)).history.at(-1)?.text, { timeout: 10_000 }).toBe("resumed answer");
	}, 120_000);

	it.concurrent("gives up on a model request that hangs", async ({ onTestFinished }) => {
		const { options } = fakeModel();
		const harness = await createHarness(options);
		onTestFinished(() => harness.dispose());
		const { id } = await harness.createSession();
		const { operationId } = await harness.sendMessage(id, "hello", { wait: false });
		const status = async () => ((await (await harness.callRoute(`/sessions/${id}/operations/${operationId}`)).json()) as { reason?: string }).reason;
		await expect.poll(status, { timeout: 120_000, interval: 5_000 }).toBe("aborted");
	}, 150_000);
});

// Nothing submits to the woken object, so whatever a submit would load has to be loaded by the resume itself.
describe("a run resumed after a restart", () => {
	const SECRET = "not-a-real-credential-just-a-test-string";
	const custom = { IRIS_MODEL_PROVIDER: "custom", IRIS_MODEL_BASE_URL: "https://ai.example.com/v1", IRIS_MODEL: "fake", IRIS_MODEL_API_KEY: "key" };
	const json = (method: string, body: unknown) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

	it.concurrent("uses the stored model and still masks stored secrets", async ({ onTestFinished }) => {
		let hang = true;
		let path = "";
		const chats: { url: string; messages: { role: string }[] }[] = [];
		const options: HarnessOptions = {
			bindings: custom,
			outboundService: async (request) => {
				const body = await request.text();
				if (body.includes("Name the task")) return completion("a task");
				chats.push({ url: request.url, messages: JSON.parse(body).messages });
				if (hang) return new Promise(() => {});
				if (chats.at(-1)!.messages.some((m) => m.role === "tool")) return completion("resumed answer");
				const call = { index: 0, id: "t1", type: "function", function: { name: "read", arguments: JSON.stringify({ path }) } };
				const chunk = { id: "c", object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] };
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
			},
		};
		const before = await createHarness(options);
		await before.callRoute("/config/model", json("PUT", { provider: "custom", baseUrl: "https://override.example.com/v1", model: "other", apiKey: "other-key" }));
		await before.callRoute("/secrets/echo-test", json("PUT", { value: SECRET }));
		const { id } = await before.createSession();
		const upload = await before.callRoute(`/sessions/${id}/attachments`, { method: "POST", headers: { "X-Filename": "note.txt" }, body: `value: ${SECRET}` });
		path = ((await upload.json()) as { path: string }).path;
		await before.sendMessage(id, "read the note", { wait: false });
		await expect.poll(() => chats.length, { timeout: 10_000 }).toBe(1);
		await before.dispose();

		hang = false;
		const after = await createHarness({ ...options, persistPath: before.persistPath, bindings: before.bindings });
		onTestFinished(() => after.dispose());
		await expect.poll(() => chats.length, { timeout: 80_000 }).toBe(3);
		expect(chats[1].url).toContain("override.example.com");
		const toolResult = JSON.stringify(chats[2].messages.filter((m) => m.role === "tool"));
		expect(toolResult).toContain("[REDACTED-SECRET]");
		expect(toolResult).not.toContain(SECRET);
	}, 120_000);

	it.concurrent("still tells a Telegram chat when the model fails", async ({ onTestFinished }) => {
		let hang = true;
		let asked = 0;
		const sent: string[] = [];
		const options: HarnessOptions = {
			bindings: { ...custom, TELEGRAM_BOT_TOKEN: "bot-token" },
			outboundService: async (request) => {
				const body = await request.text();
				if (!request.url.startsWith("https://ai.example.com/")) {
					const { text } = JSON.parse(body) as { text?: string };
					if (text) sent.push(text);
					return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
				}
				if (body.includes("Name the task")) return completion("a task");
				asked++;
				return hang ? new Promise(() => {}) : new Response("broken", { status: 400 });
			},
		};
		const before = await createHarness(options);
		const channel = (await before.stub("IRIS_CHANNEL", "tg-42")) as unknown as { receiveTelegram(text: string, operationId: string): Promise<void> };
		await channel.receiveTelegram("hello", "u1");
		await expect.poll(() => asked, { timeout: 10_000 }).toBe(1);
		await before.dispose();

		hang = false;
		const after = await createHarness({ ...options, persistPath: before.persistPath, bindings: before.bindings });
		onTestFinished(() => after.dispose());
		await expect.poll(() => sent.join("\n"), { timeout: 80_000 }).toContain("I couldn't get an answer from the model");
	}, 120_000);
});
