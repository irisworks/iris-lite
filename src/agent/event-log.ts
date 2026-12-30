import type { SqlStorage } from "../secrets/secret-store";
import type { StreamEvent } from "./stream";

export interface LoggedEvent extends StreamEvent {
	/** The SSE id: rises across the whole conversation. */
	readonly seq: number;
}

type Row = { seq: number; kind: StreamEvent["kind"]; data: string };

/** What the stream has sent, per task, so a client can resume. Events are masked before they get here. */
export class EventLog {
	constructor(private readonly sql: SqlStorage) {
		this.#create();
	}

	#create(): void {
		// AUTOINCREMENT: a seq is never reused after a clear, so a client's Last-Event-ID cannot skip new events.
		this.sql.exec("CREATE TABLE IF NOT EXISTS iris_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)");
		this.sql.exec("CREATE INDEX IF NOT EXISTS iris_events_task ON iris_events (task, seq)");
	}

	append(task: string, event: StreamEvent): LoggedEvent {
		// shortcut: only the current run is kept; the next one replaces it. A run already marked running is the
		// same one, joined again after a restart.
		if (startsRun(event) && !this.#running(task)) this.clear(task);
		const row = this.sql.exec("INSERT INTO iris_events (task, kind, data) VALUES (?, ?, ?) RETURNING seq", task, event.kind, JSON.stringify(event.data)).toArray()[0] as { seq: number };
		return { ...event, seq: row.seq };
	}

	/** What a client is owed: all after `lastId`, or, with none, the run in progress. */
	replay(task: string, lastId?: number): LoggedEvent[] {
		if (lastId === undefined && !this.#running(task)) return [];
		const rows = this.sql.exec("SELECT seq, kind, data FROM iris_events WHERE task = ? AND seq > ? ORDER BY seq", task, lastId ?? 0).toArray() as Row[];
		return rows.map((row) => ({ seq: row.seq, kind: row.kind, data: JSON.parse(row.data) }));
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

const startsRun = (event: StreamEvent) => event.kind === "status" && (event.data as { status?: string }).status === "running";
