import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve("template/scripts/deploy.mjs");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

// A stand-in for `wrangler`: logs each call and its config, and fails the way a Free account does when the config still has `browser`.
function run(failure: "free-plan" | "other" | "none", args: string[] = [], config?: string) {
	const dir = mkdtempSync(join(tmpdir(), "deploy-script-"));
	dirs.push(dir);
	mkdirSync(join(dir, "bin"));
	copyFileSync(resolve("template/wrangler.jsonc"), join(dir, "wrangler.jsonc"));
	if (config) writeFileSync(join(dir, "custom.jsonc"), config);
	const fake = `#!/usr/bin/env bash
cfg=wrangler.jsonc; prev=; for a in "$@"; do [ "$prev" = "-c" ] && cfg="$a"; prev="$a"; done
echo "call: $*" >> calls.log
cp "$cfg" "seen-$(wc -l < calls.log).cfg"
${failure === "none" ? "" : failure === "other" ? `echo "some other build error"; exit 1` : `if grep -q '"browser"' "$cfg"; then echo "In order to use Dynamic Workers, you must switch to a paid plan [code: 10195]"; exit 1; fi`}
echo "Deployed"
`;
	writeFileSync(join(dir, "bin", "wrangler"), fake);
	chmodSync(join(dir, "bin", "wrangler"), 0o755);
	const result = spawnSync("node", [SCRIPT, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` } });
	const calls = existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : [];
	return { dir, result, calls };
}

// shortcut: the fake wrangler is a bash script, so no Windows; write it in Node with a .cmd shim to cover that.
describe.skipIf(process.platform === "win32")("template deploy script", () => {
	it("deploys once and changes nothing on an account that accepts the config", () => {
		const { result, calls, dir } = run("none");
		expect(result.status).toBe(0);
		expect(calls).toEqual(["call: deploy"]);
		expect(existsSync(join(dir, "wrangler.free.generated.json"))).toBe(false);
	});

	it("on a Free account, deploys again without the browser and run_code bindings, and cleans up", () => {
		const { result, calls, dir } = run("free-plan");
		expect(result.status).toBe(0);
		expect(calls).toEqual(["call: deploy", "call: deploy -c wrangler.free.generated.json"]);
		expect(result.stdout).toContain("Free plan");

		const retried = JSON.parse(readFileSync(join(dir, "seen-2.cfg"), "utf8"));
		expect(retried.browser).toBeUndefined();
		expect(retried.worker_loaders).toBeUndefined();
		expect(retried.durable_objects.bindings).toHaveLength(2);
		expect(retried.ai).toEqual({ binding: "AI" });
		expect(retried.migrations[0].new_sqlite_classes).toEqual(["IrisChannel", "IrisWorkspace"]);
		expect(existsSync(join(dir, "wrangler.free.generated.json"))).toBe(false);
	});

	it("ends with the next step after a deploy that worked, and only then", () => {
		expect(run("none").result.stdout).toContain("ONE MORE STEP");
		expect(run("free-plan").result.stdout).toContain("ONE MORE STEP");
		expect(run("other").result.stdout).not.toContain("ONE MORE STEP");
	});

	it("passes the caller's flags to both deploys", () => {
		const { calls } = run("free-plan", ["--dry-run"]);
		expect(calls).toEqual(["call: deploy --dry-run", "call: deploy -c wrangler.free.generated.json --dry-run"]);
	});

	it("retries from the caller's config, including its environments, and leaves strings alone", () => {
		const config = `{ "browser": {}, "env": { "staging": { "browser": {}, "worker_loaders": [] } }, "vars": { "P": "as {a, }", }, }`;
		const { calls, dir } = run("free-plan", ["--config", "custom.jsonc", "--env", "staging"], config);
		expect(calls[1]).toBe("call: deploy -c wrangler.free.generated.json --env staging");
		expect(JSON.parse(readFileSync(join(dir, "seen-2.cfg"), "utf8"))).toEqual({ env: { staging: {} }, vars: { P: "as {a, }" } });
	});

	it("does not retry when the failure is something else, and fails the build", () => {
		const { result, calls } = run("other");
		expect(result.status).toBe(1);
		expect(calls).toEqual(["call: deploy"]);
	});
});

// template/ is copied out on its own and cannot import from scripts/, so the fallback exists twice.
describe("installer and template Free-plan fallback", () => {
	const read = (file: string) => readFileSync(resolve(file), "utf8");
	it("use the same paid-only keys, error pattern and JSONC reader", () => {
		const template = read("template/scripts/deploy.mjs");
		const installer = read("scripts/install/wrangler.mjs");
		for (const name of ["PAID_ONLY_KEYS", "PAID_PLAN_ERROR", "GENERATED_CONFIG"]) {
			const line = new RegExp(`^const ${name} = .*$`, "m");
			expect(template.match(line)?.[0]).toBeDefined();
			expect(template.match(line)?.[0]).toBe(installer.match(line)?.[0]);
		}
		const stripper = read("scripts/install/jsonc.mjs").replace("export function", "function").trim();
		expect(template).toContain(stripper);
	});
});
