import type { ConversationView, ConversationWatch } from "@earendil-works/pi-durable";
import type { EventLog, LoggedEvent } from "./event-log";
import { diffView, redactEvent, type Mask } from "./stream";

type Listener = (event: LoggedEvent) => void;

/**
 * Watches each task from before its run starts and logs what changed, whether or not a client is connected,
 * so a stream can be resumed. A watch lives as long as this instance of the object.
 */
export class Recorder {
	readonly #watches = new Map<string, Promise<ConversationWatch | undefined>>();
	readonly #listeners = new Map<Listener, string>();

	constructor(
		private readonly log: EventLog,
		private readonly watch: (task: string) => Promise<ConversationWatch>,
		/** Loads what masking needs. A view is not recorded unless this succeeds. */
		private readonly mask: () => Promise<Mask>,
	) {}

	/** Safe to call again. Never rejects: a run must not fail because it could not be recorded. */
	async ensure(task: string): Promise<void> {
		let watching = this.#watches.get(task);
		if (!watching) {
			watching = this.#start(task).catch((error) => {
				console.error("could not record the run", error);
				this.#watches.delete(task);
				return undefined;
			});
			this.#watches.set(task, watching);
		}
		await watching;
	}

	/** Sends what the client is owed, then every new event. Synchronous, so nothing falls between the two. */
	subscribe(task: string, lastId: number | undefined, listener: Listener): () => void {
		for (const event of this.log.replay(task, lastId)) listener(event);
		this.#listeners.set(listener, task);
		return () => void this.#listeners.delete(listener);
	}

	async stop(): Promise<void> {
		const watches = [...this.#watches.values()];
		this.#watches.clear();
		await Promise.all(watches.map(async (watching) => (await watching)?.stop()));
	}

	async #start(task: string): Promise<ConversationWatch> {
		const watch = await this.watch(task);
		// Joining a run already going (after a restart): report its live state. Old entries are never new.
		const running = (watch.value.docs["pi.live"] as { run?: unknown } | undefined)?.run;
		let previous: ConversationView = running ? { ...watch.value, docs: {} } : watch.value;
		// One at a time, in arrival order: a later view must not overtake an earlier one.
		let queue: Promise<void> = Promise.resolve();
		const record = async (view: ConversationView) => {
			const mask = await this.mask();
			for (const event of diffView(previous, view, mask)) this.#publish(task, this.log.append(task, redactEvent(event, mask.redact)));
			previous = view;
		};
		const enqueue = (view: ConversationView) => {
			queue = queue.then(() => record(view)).catch((error) => console.error("could not record an event", error));
			return queue;
		};
		if (running) void enqueue(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") await enqueue(call.value);
		});
		return watch;
	}

	#publish(task: string, event: LoggedEvent): void {
		for (const [listener, wanted] of this.#listeners) if (wanted === task) listener(event);
	}
}
