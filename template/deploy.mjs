// `npm run deploy`, which the Deploy button's build runs: deploys, then ends the log with what to do next.
import { spawn } from "node:child_process";

const child = spawn("wrangler", ["deploy", ...process.argv.slice(2)], { stdio: ["inherit", "pipe", "inherit"] });
let output = "";
child.stdout.on("data", (chunk) => {
	output += chunk;
	process.stdout.write(chunk);
});
child.on("close", (code) => {
	process.exitCode = code ?? 1;
	if (code !== 0) return;
	const url = /https:\/\/[\w.-]+\.workers\.dev/.exec(output)?.[0] ?? "<your Worker's workers.dev address>";
	// The log is plain text, so "big" is block letters. Bold yellow where the viewer shows colour.
	const big = [
		"#   #  #####  #   #  #####      ####  #####  #####  ####",
		"##  #  #       # #     #       #        #    #      #   #",
		"# # #  ####     #      #        ###     #    ####   ####",
		"#  ##  #       # #     #           #    #    #      #",
		"#   #  #####  #   #    #       ####     #    #####  #",
	];
	const lines = ["", ...big, "", "👉👉👉  OPEN THIS TO FINISH SETTING UP IRIS  👈👈👈", "", `      ${url}/setup`, "", "      then enter the password you chose.", ""];
	console.log(lines.map((line) => (line ? `\u001b[1;33m${line}\u001b[0m` : line)).join("\n"));
});
