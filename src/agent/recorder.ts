import type { ConversationView, ConversationWatch } from "@earendil-works/pi-durable";
import type { EventLog } from "./event-log";
import { diffView, redactEvent, type Mask, type StreamEvent } from "./stream";

export interface Listener {
	event(event: StreamEvent & { seq?: number }): void;
	/** The run can no longer be followed: the client should reconnect. */
	failed(error: unknown): void;
}

/** How often a view is tried before its listeners are told. */
const ATTEMPTS = 3;

interface Watching {
	readonly watch: ConversationWatch;
	/** Settles once every view seen so far is recorded. */
	drained(): Promise<void>;
}

/**
 * Watches each task from before its run starts and logs what changed, whether or not a client is connected,
 * so a stream can be resumed. A watch lives as long as this instance of the object, or until a reset.
 */
export class Recorder {
	readonly #watches = new Map<string, Promise<Watching | undefined>>();
	readonly #listeners = new Map<Listener, string>();

	constructor(
		private readonly log: EventLog,
		private readonly watch: (task: string) => Promise<ConversationWatch>,
		/** Loads what masking needs. A view is not recorded unless this succeeds. */
		private readonly mask: () => Promise<Mask>,
	) {}

	/** Safe to call again. Never rejects: a run must not fail because it could not be recorded. False when it cannot be. */
	async ensure(task: string): Promise<boolean> {
		let watching = this.#watches.get(task);
		if (!watching) {
			watching = this.#start(task).catch((error) => {
				console.error("could not record the run", error);
				this.#watches.delete(task);
				return undefined;
			});
			this.#watches.set(task, watching);
		}
		return (await watching) !== undefined;
	}

	/** Sends what the client is owed, then every new event. Synchronous, so nothing falls between the two. */
	subscribe(task: string, lastId: number | undefined, listener: Listener): () => void {
		for (const event of this.log.replay(task, lastId)) listener.event(event);
		this.#listeners.set(listener, task);
		return () => void this.#listeners.delete(listener);
	}

	/** Stops watching `task` and waits out what is being recorded, so a clear afterwards is final. */
	async forget(task: string): Promise<void> {
		const watching = await this.#watches.get(task);
		this.#watches.delete(task);
		await watching?.watch.stop();
		await watching?.drained();
	}

	/** Tells listeners the run is over without logging it: for a reset, which leaves no log. */
	idle(task: string): void {
		this.#publish(task, { kind: "status", data: { status: "idle" } });
	}

	async stop(): Promise<void> {
		await Promise.all([...this.#watches.keys()].map((task) => this.forget(task)));
	}

	async #start(task: string): Promise<Watching> {
		const watch = await this.watch(task);
		// Joining a run already going (after a restart): report its live state. Old entries are never new.
		const running = (watch.value.docs["pi.live"] as { run?: unknown } | undefined)?.run;
		if (!running) this.log.close(task);
		let previous: ConversationView = running ? { ...watch.value, docs: {} } : watch.value;
		// One at a time, in arrival order: a later view must not overtake an earlier one.
		let queue: Promise<void> = Promise.resolve();
		const record = async (view: ConversationView) => {
			const mask = await this.mask();
			for (const event of diffView(previous, view, mask)) {
				const logged = this.log.append(task, redactEvent(event, mask.redact));
				if (logged) this.#publish(task, logged);
			}
			previous = view;
		};
		// Retried, because no later view may come to carry what a failed one held.
		const retried = async (view: ConversationView) => {
			for (let attempt = 1; ; attempt++) {
				try {
					return await record(view);
				} catch (error) {
					console.error("could not record an event", error);
					if (attempt === ATTEMPTS) break;
					await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
				}
			}
			for (const [listener, wanted] of this.#listeners) {
				if (wanted !== task) continue;
				this.#listeners.delete(listener);
				listener.failed(new Error("the run could not be recorded"));
			}
		};
		const enqueue = (view: ConversationView) => (queue = queue.then(() => retried(view)));
		if (running) void enqueue(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") await enqueue(call.value);
		});
		return { watch, drained: () => queue };
	}

	#publish(task: string, event: StreamEvent & { seq?: number }): void {
		for (const [listener, wanted] of this.#listeners) if (wanted === task) listener.event(event);
	}
}
