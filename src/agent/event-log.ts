import type { SqlStorage } from "../secrets/secret-store";
import type { StreamEvent } from "./stream";

export interface LoggedEvent extends StreamEvent {
	/** The SSE id: rises across the whole conversation. */
	readonly seq: number;
}

/** How many runs of each task are kept. */
const KEPT_RUNS = 100;

/** One run: what led to its reply. */
export interface Turn {
	/** The seq of its first event. */
	readonly turn: number;
	/** The reply's `ts` in /history; absent when the run produced none. */
	readonly replyTs?: string;
	readonly events: LoggedEvent[];
}

type Row = { seq: number; kind: StreamEvent["kind"]; data: string };

/** What the stream has sent, per task, so a client can resume or look back. Events are masked before they get here. */
export class EventLog {
	constructor(private readonly sql: SqlStorage) {
		this.#create();
	}

	#create(): void {
		// AUTOINCREMENT: a seq is never reused after a clear, so a client's Last-Event-ID cannot skip new events.
		this.sql.exec("CREATE TABLE IF NOT EXISTS iris_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)");
		this.sql.exec("CREATE INDEX IF NOT EXISTS iris_events_task ON iris_events (task, seq)");
	}

	/** Undefined when there is nothing to add: a run already marked running, joined again after a restart. */
	append(task: string, event: StreamEvent): LoggedEvent | undefined {
		if (startsRun(event) && this.#running(task)) return undefined;
		if (startsRun(event)) this.#trim(task);
		const row = this.sql.exec("INSERT INTO iris_events (task, kind, data) VALUES (?, ?, ?) RETURNING seq", task, event.kind, JSON.stringify(event.data)).toArray()[0] as { seq: number };
		return { ...event, seq: row.seq };
	}

	/** What a client is owed: all after `lastId`, or, with none, the run in progress. */
	replay(task: string, lastId?: number): LoggedEvent[] {
		if (lastId !== undefined) return this.#between(task, lastId + 1);
		return this.#running(task) ? this.#between(task, this.#runStarts(task, 1)[0] ?? 0) : [];
	}

	/** Past runs, newest first, `limit` at a time; `before` is the `turn` to continue from. */
	turns(task: string, limit: number, before = Number.MAX_SAFE_INTEGER): Turn[] {
		let end = before;
		return this.#runStarts(task, limit, before).map((start) => {
			const events = this.#between(task, start, end);
			end = start;
			const reply = [...events].reverse().find((event) => event.kind === "final")?.data as { ts?: string } | undefined;
			return { turn: start, replyTs: reply?.ts, events };
		});
	}

	/** Makes room for a new run: a chat that is never reset must not grow for ever. */
	#trim(task: string): void {
		const oldest = this.#runStarts(task, KEPT_RUNS - 1).at(KEPT_RUNS - 2);
		if (oldest !== undefined) this.sql.exec("DELETE FROM iris_events WHERE task = ? AND seq < ?", task, oldest);
	}

	#between(task: string, from: number, to = Number.MAX_SAFE_INTEGER): LoggedEvent[] {
		const rows = this.sql.exec("SELECT seq, kind, data FROM iris_events WHERE task = ? AND seq >= ? AND seq < ? ORDER BY seq", task, from, to).toArray() as Row[];
		return rows.map((row) => ({ seq: row.seq, kind: row.kind, data: JSON.parse(row.data) }));
	}

	#runStarts(task: string, limit: number, before = Number.MAX_SAFE_INTEGER): number[] {
		const rows = this.sql.exec("SELECT seq FROM iris_events WHERE task = ? AND kind = 'status' AND data = ? AND seq < ? ORDER BY seq DESC LIMIT ?", task, RUNNING, before, limit).toArray() as { seq: number }[];
		return rows.map((row) => row.seq);
	}

	#running(task: string): boolean {
		const last = this.sql.exec("SELECT data FROM iris_events WHERE task = ? AND kind = 'status' ORDER BY seq DESC LIMIT 1", task).toArray()[0] as { data: string } | undefined;
		return last !== undefined && (JSON.parse(last.data) as { status: string }).status === "running";
	}

	/** Ends a run left marked running: it stopped while nothing was recording (a restart, then a stop or its finish). */
	close(task: string): void {
		if (this.#running(task)) this.append(task, { kind: "status", data: { status: "idle" } });
	}

	clear(task: string): void {
		this.sql.exec("DELETE FROM iris_events WHERE task = ?", task);
	}
}

const RUNNING = JSON.stringify({ status: "running" });

const startsRun = (event: StreamEvent) => event.kind === "status" && (event.data as { status?: string }).status === "running";
