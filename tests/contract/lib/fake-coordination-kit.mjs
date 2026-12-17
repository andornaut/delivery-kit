// A fake Coordination Kit CLI for contract cases, installed at the workspace's
// node_modules/@andornaut/coordination-kit/dist/cli.js. It reads DK_FAKE_DIR/coordination-kit.json
// on every invocation: `version` for --version --json, `fail` (sends left to fail with exit 1),
// `refuse` (recipient address to the error code its sends exit 3 with) and `hang` (seconds a send
// waits before storing). Each invocation appends its argv, body, PID and any agent
// session variables to coordination-kit-calls.jsonl. Sends store each key once in
// coordination-kit-store.json and report a repeated key as a duplicate.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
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

if (args.includes("--version")) {
  process.stdout.write(
    `${JSON.stringify({ schema: 1, version: control.version ?? "20.0.0", distSha256: "0".repeat(64) })}\n`,
  );
  process.exit(0);
}
if (args[2] !== "msg" || args[3] !== "send") {
  process.stderr.write(`fake coordination-kit: unexpected ${args.join(" ")}\n`);
  process.exit(2);
}
const refusal = control.refuse?.[option("--to")];
if (refusal !== undefined) {
  process.stderr.write(`${JSON.stringify({ error: refusal })}\n`);
  process.exit(3);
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
  writeFileSync(storeFile, JSON.stringify(store));
}
process.stdout.write(`${JSON.stringify({ schema: 1, duplicate })}\n`);
