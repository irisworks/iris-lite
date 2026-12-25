// Deploys the Worker. The browser and run_code bindings need the Workers Paid plan, and Cloudflare refuses a
// deploy that has them on a Free account. When that is the only problem, deploy again without those two
// bindings, so a Free account gets a working Iris instead of a failed build. Any other failure stops here.
import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

const PAID_ONLY_KEYS = ["browser", "worker_loaders"];
const PAID_PLAN_ERROR = /\[code: 10195\]|switch to a paid plan|only available on Workers Paid/i;
const GENERATED_CONFIG = "wrangler.free.generated.json";

// Runs wrangler with its output streaming to the build log as usual, and keeps a copy to look for the paid-plan error.
function wrangler(args) {
	return new Promise((resolve) => {
		let output = "";
		const child = spawn("wrangler", args, { shell: process.platform === "win32", stdio: ["inherit", "pipe", "pipe"] });
		child.stdout.on("data", (chunk) => { output += chunk; process.stdout.write(chunk); });
		child.stderr.on("data", (chunk) => { output += chunk; process.stderr.write(chunk); });
		child.on("error", (error) => resolve({ ok: false, output: String(error) }));
		child.on("close", (code) => resolve({ ok: code === 0, output }));
	});
}

/** Removes // and block comments and trailing commas outside strings, so wrangler.jsonc can be read as JSON. */
function stripJsonc(text) {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		const next = text[i + 1];
		if (inString) {
			out += c;
			if (c === "\\") out += text[++i];
			else if (c === '"') inString = false;
		} else if (c === '"') {
			inString = true;
			out += c;
		} else if (c === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i++;
		} else out += c;
	}
	return out.replace(/,(\s*[}\]])/g, "$1");
}

const first = await wrangler(["deploy"]);
if (first.ok) process.exit(0);
if (!PAID_PLAN_ERROR.test(first.output)) process.exit(1);

console.log("\nThis Cloudflare account is on the Free plan, and the browser and run-code tools need the Workers Paid plan.");
console.log("Deploying again without them. Everything else works; upgrade to Workers Paid and redeploy to get them.\n");

const config = JSON.parse(stripJsonc(readFileSync("wrangler.jsonc", "utf8")));
for (const key of PAID_ONLY_KEYS) delete config[key];
writeFileSync(GENERATED_CONFIG, JSON.stringify(config, null, "\t"));
try {
	process.exitCode = (await wrangler(["deploy", "-c", GENERATED_CONFIG])).ok ? 0 : 1;
} finally {
	rmSync(GENERATED_CONFIG, { force: true });
}
