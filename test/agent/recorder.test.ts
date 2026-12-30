// What the recorder does when runs fold together, die unrecorded, fail to be masked, or are reset.
import { describe, expect, it, vi } from "vitest";
import type { ConversationView, ConversationWatch } from "@earendil-works/pi-durable";
import { EventLog } from "../../src/agent/event-log";
import { Recorder } from "../../src/agent/recorder";
import { diffView } from "../../src/agent/stream";
import { nodeSql } from "../node-sql";

const view = (live: object, entries: object[] = []) => ({ conversation: {}, entries, docs: { "pi.live": live } }) as unknown as ConversationView;
const answer = (id: number) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: `answer ${id}` }] }] });
const running = { kind: "status", data: { status: "running" } };
const statuses = (events: { kind: string; data: unknown }[]) => events.map((e) => (e.kind === "status" ? (e.data as { status: string }).status : e.kind));

function fakeWatch(value: ConversationView) {
	let send: (call: { kind: string; value: ConversationView }) => Promise<void> = async () => {};
	const watch = { value, start: (listener: typeof send) => (send = listener), stop: async () => {} } as unknown as ConversationWatch;
	return { watch, push: (next: ConversationView) => send({ kind: "value", value: next }) };
}

describe("runs the watch folds together", () => {
	it("closes one run before the next when a run for other inputs has replaced it", () => {
		const events = diffView(view({ run: { taskId: 1, inputs: [1] } }), view({ run: { taskId: 2, inputs: [2] } }, [answer(3)]));
		expect(statuses(events)).toEqual(["final", "idle", "running"]);
	});

	it("stays one run when a tool round hands it to a new task, or a message steers it", () => {
		expect(diffView(view({ run: { taskId: 1, inputs: [1] } }), view({ run: { taskId: 2, inputs: [1, 4] } }))).toEqual([]);
	});

	it("does not split a run whose final commit empties its inputs", () => {
		expect(statuses(diffView(view({ run: { inputs: [1] } }), view({ run: { inputs: [] } }, [answer(3)])))).toEqual(["final"]);
	});

	it("still records a run that came and went between two views", () => {
		expect(statuses(diffView(view({}), view({}, [answer(3)])))).toEqual(["running", "final", "idle"]);
	});
});

describe("Recorder", () => {
	const mask = { redact: (t: string) => t, hold: 0 };

	it("ends a run that finished while nothing was recording", async () => {
		const log = new EventLog(nodeSql());
		log.append("1", running as never);
		await new Recorder(log, async () => fakeWatch(view({})).watch, async () => mask).ensure("1");
		expect(statuses(log.replay("1", 0))).toEqual(["running", "idle"]);
		expect(log.replay("1")).toEqual([]);
	});

	it("tells its listeners when a view cannot be masked", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { watch, push } = fakeWatch(view({}));
		const recorder = new Recorder(new EventLog(nodeSql()), async () => watch, async () => Promise.reject(new Error("no secrets")));
		await recorder.ensure("1");
		const failed = vi.fn();
		recorder.subscribe("1", undefined, { event: () => {}, failed });
		void push(view({ run: { taskId: 1 } }));
		await vi.runAllTimersAsync();
		expect(failed).toHaveBeenCalledOnce();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
});
