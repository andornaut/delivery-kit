// A fake Coordination Kit CLI for contract cases, installed at the workspace's
// node_modules/@andornaut/coordination-kit/dist/cli.js. It reads DK_FAKE_DIR/coordination-kit.json
// on every invocation: `fail` (sends left to fail with exit 1) and `hang` (seconds a send waits
// before storing). `session list` reports the projects in DK_FAKE_DIR/coordination-kit-projects.json (project ID
// to absolute path or null).
// Each invocation appends its argv, body, PID and any agent
// session variables to coordination-kit-calls.jsonl. Like Coordination Kit 34, it refuses
// `--version --json` and `--default-crew` as unknown options. It also refuses a call without `--format json`. Sends store each key once in
// coordination-kit-store.json and report a repeated key as a duplicate.
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const named = args[0] === "--workspace";
const words = named ? args.slice(2) : args;
const dir = process.env.DK_FAKE_DIR;
if (!dir) {
  process.stderr.write("fake coordination-kit: DK_FAKE_DIR is required\n");
  process.exit(97);
}
const controlFile = join(dir, "coordination-kit.json");
const storeFile = join(dir, "coordination-kit-store.json");

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function option(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

const control = readJson(controlFile, {});
const bodyFile = option("--body-file");
appendFileSync(
  join(dir, "coordination-kit-calls.jsonl"),
  `${JSON.stringify({
    args,
    body: bodyFile === undefined ? null : readFileSync(bodyFile, "utf8"),
    pid: process.pid,
    session: ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"].filter((name) => name in process.env),
  })}\n`,
);

const removed = ["--json", "--default-crew"].find((name) => args.includes(name));
if (removed !== undefined) {
  process.stderr.write(
    `coordination-kit: unknown option ${removed}\nHint: run coordination-kit --help\n`,
  );
  process.exit(2);
}
if (option("--format") !== "json") {
  process.stderr.write(`fake coordination-kit: Delivery Kit reads only JSON: ${args.join(" ")}\n`);
  process.exit(2);
}
if (words[0] === "--version") {
  process.stdout.write(
    `${JSON.stringify({ schema: 1, distSha256: "0".repeat(64), interface: 6, version: "0.38.0" })}\n`,
  );
  process.exit(0);
}
if (words[0] === "session" && words[1] === "list") {
  const workspace = named ? args[1] : process.cwd();
  const projects = Object.entries(readJson(join(dir, "coordination-kit-projects.json"), {}))
    .filter(([project]) => words[2] === "--format" || words[2] === project)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([project, path]) => ({ project, name: project, path }));
  process.stdout.write(
    `${JSON.stringify({ schema: 3, revision: 1, workspace, stateDir: join(workspace, "var"), codexControlSocket: null, projects })}\n`,
  );
  process.exit(0);
}
if (words[0] !== "msg" || words[1] !== "send") {
  process.stderr.write(
    `coordination-kit: unexpected ${args.join(" ")}\nHint: run coordination-kit --help\n`,
  );
  process.exit(2);
}
if ((control.fail ?? 0) > 0) {
  writeFileSync(controlFile, JSON.stringify({ ...control, fail: control.fail - 1 }));
  process.stderr.write("fake coordination-kit: store busy\n");
  process.exit(1);
}
if ((control.hang ?? 0) > 0) {
  await new Promise((resolve) => setTimeout(resolve, control.hang * 1000));
}
const key = option("--key");
const store = readJson(storeFile, {});
const duplicate = Object.hasOwn(store, key);
if (!duplicate) {
  store[key] = { from: option("--from"), to: option("--to") };
  // Readers poll this file, so replace it whole rather than truncating it in place.
  writeFileSync(`${storeFile}.${process.pid}`, JSON.stringify(store));
  renameSync(`${storeFile}.${process.pid}`, storeFile);
}
process.stdout.write(`${JSON.stringify({ schema: 1, duplicate })}\n`);
