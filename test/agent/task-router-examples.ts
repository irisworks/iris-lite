// Messages with the routing a person would expect. Run against the real router model by task-router.live.test.ts.
import type { RouterTask } from "../../src/agent/task-router";

const flights = { title: "Flights to Tokyo", summary: "Is the morning flight cheaper?" };
const taxes = { title: "Tax return", summary: "Which receipts can I deduct?" };
const server = { title: "", summary: "The nginx config gives a 502 on /api" };

/** The index with task `current` active. */
const index = (current: number): RouterTask[] => [flights, taxes, server].map((task, i) => ({ n: i + 1, ...task, active: i + 1 === current }));

const talk = {
	1: [
		{ isBot: false, text: "Find me flights to Tokyo in April" },
		{ isBot: true, text: "There is a direct flight on the 3rd and a cheaper one with a stop on the 4th." },
	],
	2: [
		{ isBot: false, text: "Help me with my tax return" },
		{ isBot: true, text: "Start with your income statements. Do you have any deductible expenses?" },
	],
	3: [
		{ isBot: false, text: "The nginx config gives a 502 on /api" },
		{ isBot: true, text: "A 502 means the upstream is not answering. Is the app listening on port 3000?" },
	],
};

const example = (current: 1 | 2 | 3, message: string, expected: "current" | "new" | `task ${number}`) => ({
	tasks: index(current),
	recent: talk[current],
	message,
	expected,
});

export const EXAMPLES = [
	example(1, "and what about the return on the 12th?", "current"),
	example(1, "does that one include a checked bag?", "current"),
	example(2, "yes, I have some from my home office", "current"),
	example(3, "it is listening, I just checked with curl", "current"),
	example(1, "back to the tax return, is my laptop deductible?", "task 2"),
	example(2, "any news on the Tokyo flights?", "task 1"),
	example(1, "the /api route is still returning 502", "task 3"),
	example(1, "give me a recipe for a vegetarian lasagne", "new"),
	example(2, "write a birthday message for my sister", "new"),
	example(3, "what is a good beginner plan for running 5k?", "new"),
];
