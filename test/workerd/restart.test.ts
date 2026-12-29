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
