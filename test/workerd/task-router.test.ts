// The router in a real conversation object: it moves an idle chat's message, says so, and can be undone. The
// router model, the chat model and the Bot API are one fake outbound endpoint.
import { Response } from "miniflare";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";

type Channel = { receiveTelegram(text: string, operationId: string): Promise<void>; getHistory(): Promise<unknown[]> };

describe("task router", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	/** A private chat whose router answers `route.answer`. */
	async function open() {
		const sent: string[] = [];
		const route = { answer: "current" as string | undefined, asked: 0, delay: 0 };
		harness = await createHarness({
			fakeAi: true,
			bindings: { TELEGRAM_BOT_TOKEN: "bot-token" },
			outboundService: async (request) => {
				if (request.url === "https://ai.test/run") {
					route.asked++;
					await new Promise((resolve) => setTimeout(resolve, route.delay));
					if (route.answer === undefined) return new Response("broken", { status: 500 });
					return new Response(JSON.stringify({ response: route.answer }));
				}
				const { text } = JSON.parse(await request.text()) as { text?: string };
				if (text) sent.push(text);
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

	it("does not let /new overtake a message still being routed", async () => {
		const { channel, sent, route, say, ask } = await open();
		await ask("find flights to Tokyo");
		route.delay = 1000;
		const message = say("which of those is the cheapest");
		await expect.poll(() => route.asked).toBe(1);
		await say("/new");
		await message;
		await say("/tasks");
		expect(sent.at(-1)).toContain("2. Untitled (current)");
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
