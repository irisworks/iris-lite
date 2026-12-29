import { describe, expect, it } from "vitest";
import { EventLog } from "../../src/agent/event-log";
import { nodeSql } from "../node-sql";

describe("EventLog", () => {
	it("keeps the last 100 runs of each task", () => {
		const log = new EventLog(nodeSql());
		const run = (task: string) => {
			log.append(task, { kind: "status", data: { status: "running" } });
			log.append(task, { kind: "status", data: { status: "idle" } });
		};
		run("2");
		for (let i = 0; i < 105; i++) run("1");
		expect(log.turns("1", 200)).toHaveLength(100);
		expect(log.turns("2", 200)).toHaveLength(1);
	});
});
