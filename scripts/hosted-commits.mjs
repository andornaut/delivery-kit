// Print the commits whose hosted workflow code equals COMMIT's, one per line: COMMIT and every
// release tagged since that code last changed. A project may pin its hosted references to any of them.
// Usage: node scripts/hosted-commits.mjs COMMIT (in a clone with full history and tags).
import { execFileSync } from "node:child_process";

const HOSTED = [
  ".github/actions",
  ".github/cloudflare-delivery",
  ".github/workflows/cloudflare-delivery.yml",
  ":(exclude)*.test.mjs",
];

const [commit] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/u.test(commit ?? "")) {
  throw new Error("usage: hosted-commits.mjs COMMIT");
}
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("rev-parse", "--is-shallow-repository") !== "false") {
  throw new Error("hosted-commits.mjs needs the full history");
}
const changed = git("log", "-1", "--format=%H", commit, "--", ...HOSTED);
const releases = git(
  "for-each-ref",
  "--sort=version:refname",
  `--contains=${changed}`,
  `--merged=${commit}`,
  "--format=%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)",
  "refs/tags/v*",
);
const earlier = new Set(releases.split("\n").filter((sha) => sha !== "" && sha !== commit));
process.stdout.write(`${[...earlier, commit].join("\n")}\n`);
