// The router in a real conversation object: it moves an idle chat's message, says so, and can be undone. The
// router model, the chat model and the Bot API are one fake outbound endpoint.
import { Response } from "miniflare";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";

type Channel = { receiveTelegram(text: string, operationId: string): Promise<void>; getHistory(): Promise<unknown[]> };

/** A streamed chat completion with `content` as the whole answer. */
const completion = (content: string) => {
	const chunk = (choice: object) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, ...choice }] })}\n\n`;
	return new Response(`${chunk({ delta: { role: "assistant", content } })}${chunk({ delta: {}, finish_reason: "stop" })}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};

describe("task router", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	/** A private chat whose router answers `route.answer`. */
	async function open() {
		const sent: string[] = [];
		const route = { answer: "current" as string | undefined, asked: 0, delay: 0, title: "no name" };
		harness = await createHarness({
			// One OpenAI-compatible endpoint serves the chat model and the router, so both go through the real provider.
			bindings: { TELEGRAM_BOT_TOKEN: "bot-token", IRIS_MODEL_PROVIDER: "custom", IRIS_MODEL_BASE_URL: "https://ai.example.com/v1", IRIS_MODEL: "fake", IRIS_MODEL_API_KEY: "key" },
			outboundService: async (request) => {
				const body = JSON.parse(await request.text());
				if (request.url.startsWith("https://ai.example.com/")) {
					if (JSON.stringify(body.messages[0]).includes("Name the task")) return completion(route.title);
					if (!JSON.stringify(body.messages[0]).includes("You sort a chat message")) return completion("Hello from the fake model.");
					route.asked++;
					await new Promise((resolve) => setTimeout(resolve, route.delay));
					return route.answer === undefined ? new Response("broken", { status: 400 }) : completion(route.answer);
				}
				if (body.text) sent.push(body.text);
				return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
			},
		});
		const channel = (await harness.stub("IRIS_CHANNEL", "tg-42")) as unknown as Channel;
		let update = 0;
		const say = (text: string, operationId = `u${++update}`) => channel.receiveTelegram(text, operationId);
		/** A message, waiting for the stub model's answer. */
		const ask = async (text: string, operationId?: string) => {
			const answers = () => sent.filter((s) => s.startsWith("Hello")).length;
			const before = answers();
			await say(text, operationId);
			await expect.poll(answers, { timeout: 10_000 }).toBeGreaterThan(before);
		};
		return { channel, sent, route, say, ask };
	}

	it("starts and switches tasks, announces it, and /back undoes it", async () => {
		const { sent, route, say, ask } = await open();
		await ask("find flights to Tokyo");
		expect(route.asked).toBe(0); // nothing to compare the first message with

		route.answer = "new: Tax return";
		await ask("help me with my tax return", "taxes");
		expect(sent).toContain("Started task 2 (Tax return). /back undoes.");

		route.answer = "task 1";
		await ask("any news on the Tokyo flights?");
		expect(sent).toContain("Switched to task 1 (find flights to Tokyo). /back undoes.");

		await say("/back");
		expect(sent.at(-1)).toBe("Back to task 2. Send your message again to run it here.");
		const asked = route.asked;
		await ask("any news on the Tokyo flights?"); // the user's choice stands
		await say("help me with my tax return", "taxes"); // a retry is not routed again
		await ask("yes please"); // a short follow-up
		expect(route.asked).toBe(asked);
		await say("/tasks");
		expect(sent.at(-1)).toContain("2. Tax return (current)");
		await say("/back");
		expect(sent.at(-1)).toBe("There is no automatic switch to undo.");
	});

	it("names an unnamed task from its first real message", async () => {
		const { sent, route, say, ask } = await open();
		route.title = 'title: "Swiggy login."';
		await ask("open Swiggy and attempt to log in");
		await expect.poll(async () => (await say("/tasks"), sent.at(-1))).toContain("1. Swiggy login (current)");
	});

	it("does not let /new overtake a message still being routed", async () => {
		const { channel, sent, route, say, ask } = await open();
		await ask("find flights to Tokyo");
		route.delay = 1000;
		const message = say("which of those is the cheapest");
		await expect.poll(() => route.asked).toBe(1);
		await say("/new");
		await message;
		await say("/tasks");
		// Not the last message: the first task's answer can arrive after the list.
		expect(sent).toContainEqual(expect.stringContaining("2. Untitled (current)"));
		expect(await channel.getHistory()).toEqual([]); // the new task
	});

	it("forgets the switch once another message follows it", async () => {
		const { sent, route, say, ask } = await open();
		await ask("find flights to Tokyo");
		route.answer = "new: Tax return";
		await ask("help me with my tax return");
		route.answer = "current";
		await ask("which forms will I need for that");
		await say("/back");
		expect(sent.at(-1)).toBe("There is no automatic switch to undo.");
	});

	it("stops the misrouted run on /back, without reporting a failure", async () => {
		const { sent, route, say, ask } = await open();
		await ask("find flights to Tokyo");
		route.answer = "new: Tax return";
		await say("help me with my tax return");
		await say("/back");
		await new Promise((resolve) => setTimeout(resolve, 2000));
		expect(sent.filter((s) => s.startsWith("I couldn't get an answer"))).toEqual([]);
	});

	it("stays put when the router fails, and tells API callers which task answered", async () => {
		const { route } = await open();
		const { id } = await harness.createSession();
		const first = await harness.sendMessage(id, "find flights to Tokyo");
		expect(first).toMatchObject({ task: 1 });

		route.answer = undefined;
		expect(await harness.sendMessage(id, "help me with my tax return")).toMatchObject({ status: "done", task: 1 });

		route.answer = "new: Lasagne";
		const moved = await harness.sendMessage(id, "a vegetarian lasagne recipe please", { operationId: "lasagne" });
		expect(moved).toMatchObject({ status: "done", task: 2, switchedFrom: 1 });
		const operation = await harness.callRoute(`/sessions/${id}/operations/lasagne`);
		expect(await operation.json()).toMatchObject({ status: "done", task: 2 });
	});
});
