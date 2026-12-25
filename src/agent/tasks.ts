import type { SqlStorage } from "../secrets/secret-store";

import type { RouterTask } from "./task-router";

/** pi's root session. A chat that predates tasks keeps its transcript there, as task 1. */
const FIRST_TASK = "1";

/** A task as users see it. `n` is its number for /switch: creation order, so it never moves. */
export interface TaskInfo {
	n: number;
	title: string;
	active: boolean;
}

/**
 * One chat's tasks, each a pi session in the chat's own object. The active task is the last one used. The links
 * remember which task an operation or a reminder belongs to, so a later switch cannot move it.
 */
export class Tasks {
	constructor(private readonly sql: SqlStorage) {
		sql.exec(
			"CREATE TABLE IF NOT EXISTS iris_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', last_used INTEGER NOT NULL DEFAULT 0)",
		);
		sql.exec("CREATE TABLE IF NOT EXISTS iris_task_links (key TEXT PRIMARY KEY, task_id TEXT NOT NULL)");
		sql.exec("INSERT OR IGNORE INTO iris_tasks (id) VALUES (?)", FIRST_TASK);
	}

	active(): string {
		return (this.sql.exec("SELECT id FROM iris_tasks ORDER BY last_used DESC LIMIT 1").toArray()[0] as { id: string }).id;
	}

	list(): TaskInfo[] {
		const active = this.active();
		const rows = this.sql.exec("SELECT rowid AS n, id, title FROM iris_tasks ORDER BY rowid").toArray() as { n: number; id: string; title: string }[];
		return rows.map(({ n, id, title }) => ({ n, title, active: id === active }));
	}

	numberOf(id: string): number | undefined {
		return (this.sql.exec("SELECT rowid AS n FROM iris_tasks WHERE id = ?", id).toArray()[0] as { n: number } | undefined)?.n;
	}

	/** Makes task number `n` the active one; false when there is none. */
	switchTo(n: number): boolean {
		const row = this.sql.exec("SELECT id FROM iris_tasks WHERE rowid = ?", n).toArray()[0] as { id: string } | undefined;
		if (row) this.use(row.id);
		return row !== undefined;
	}

	/** Makes `id` the active task, adding it first when it is new. */
	use(id: string, title = ""): void {
		this.sql.exec("INSERT OR IGNORE INTO iris_tasks (id, title) VALUES (?, ?)", id, title);
		// One past the newest, so two switches within the same millisecond still order.
		this.sql.exec("UPDATE iris_tasks SET last_used = MAX(?, (SELECT MAX(last_used) + 1 FROM iris_tasks)) WHERE id = ?", Date.now(), id);
	}

	/** What the router chooses from: the most recently used tasks, in number order. */
	index(): (RouterTask & { id: string })[] {
		const active = this.active();
		// shortcut: only the 20 last used are offered, until old tasks can be archived.
		const rows = this.sql.exec("SELECT rowid AS n, id, title, summary FROM iris_tasks ORDER BY last_used DESC LIMIT 20").toArray() as Omit<RouterTask & { id: string }, "active">[];
		return rows.map((row) => ({ ...row, active: row.id === active })).sort((a, b) => a.n - b.n);
	}

	untitled(id: string): boolean {
		return this.sql.exec("SELECT 1 FROM iris_tasks WHERE id = ? AND title = ''", id).toArray().length > 0;
	}

	/** Names a task nobody has named. */
	name(id: string, title: string): void {
		this.sql.exec("UPDATE iris_tasks SET title = ? WHERE id = ? AND title = ''", title, id);
	}

	/** Keeps the task's latest message, which tells the router what an untitled task is about. */
	note(id: string, text: string): void {
		this.sql.exec("UPDATE iris_tasks SET summary = ? WHERE id = ?", text.slice(0, 2000), id);
	}

	/** The number of the task `key` was linked to; undefined when it never was. */
	linked(key: string): number | undefined {
		const row = this.sql.exec("SELECT t.rowid AS n FROM iris_task_links l JOIN iris_tasks t ON t.id = l.task_id WHERE l.key = ?", key).toArray()[0] as { n: number } | undefined;
		return row?.n;
	}

	/** The task `key` was linked to; the first task for anything never linked (it predates tasks). */
	of(key: string): string {
		const row = this.sql.exec("SELECT task_id FROM iris_task_links WHERE key = ?", key).toArray()[0] as { task_id: string } | undefined;
		return row?.task_id ?? FIRST_TASK;
	}

	/** Links `key` to `task` unless it already has one, and returns the one it has. */
	link(key: string, task: string): string {
		this.sql.exec("INSERT OR IGNORE INTO iris_task_links (key, task_id) VALUES (?, ?)", key, task);
		return this.of(key);
	}
}
