import { describe, expect, it } from "vitest";
import { Tasks } from "../../src/agent/tasks";
import { nodeSql } from "../node-sql";

describe("Tasks", () => {
	it("starts with the root session active, also for a chat that predates tasks", () => {
		const sql = nodeSql();
		expect(new Tasks(sql).active()).toBe("1");
		expect(new Tasks(sql).of("op:before-the-upgrade")).toBe("1"); // the next wake changes nothing
	});

	it("makes the last used task active and keeps it across a wake", () => {
		const sql = nodeSql();
		const tasks = new Tasks(sql);
		tasks.use("7", "trip");
		expect(tasks.active()).toBe("7");
		tasks.use("1");
		expect(new Tasks(sql).active()).toBe("1");
	});

	it("keeps an operation on the task it was first linked to", () => {
		const tasks = new Tasks(nodeSql());
		expect(tasks.link("op:a", "1")).toBe("1");
		expect(tasks.link("op:a", "7")).toBe("1");
		expect(tasks.of("op:a")).toBe("1");
	});
});
