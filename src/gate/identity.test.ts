import { describe, expect, it } from "vitest";

import { approvedGateConfigBlob } from "./identity.ts";

const DIGEST = "0123456789abcdef0123456789abcdef01234567";
const APPROVED: readonly (readonly [string, string])[] = [
  ["core.repositoryformatversion", "0"],
  ["core.filemode", "true"],
  ["core.bare", "false"],
  ["core.logallrefupdates", "false"],
  ["core.fsmonitor", "false"],
  ["core.untrackedcache", "false"],
  ["core.hookspath", "/dev/null"],
];

/** `git config --null --list` entries followed by the `printf "%s\n"` config blob. */
function output(entries: readonly (readonly [string, string])[], digest = `${DIGEST}\n`): string {
  return `${entries.map(([key, value]) => `${key}\n${value}\0`).join("")}${digest}`;
}

function replaced(key: string, value: string): (readonly [string, string])[] {
  return APPROVED.map((entry) => (entry[0] === key ? [key, value] : entry));
}

function without(key: string): (readonly [string, string])[] {
  return APPROVED.filter(([name]) => name !== key);
}

describe("approvedGateConfigBlob", () => {
  it.each<[string, string]>([
    ["the exact allowlist", output(APPROVED)],
    ["the allowlist in another order", output([...APPROVED].reverse())],
    ["any printable hooks path", output(replaced("core.hookspath", "/opt/hooks dir"))],
  ])("returns the config blob for %s", (_name, text) => {
    expect(approvedGateConfigBlob(text)).toBe(DIGEST);
  });

  it.each<[string, string]>([
    ["an empty response", ""],
    ["no config blob", output(APPROVED, "")],
    ["a config blob without its newline", output(APPROVED, DIGEST)],
    ["an uppercase config blob", output(APPROVED, `${DIGEST.toUpperCase()}\n`)],
    ["a short config blob", output(APPROVED, `${DIGEST.slice(1)}\n`)],
    ["a response over 16 KiB", output(replaced("core.hookspath", "h".repeat(16_384)))],
    ["a missing hooks path", output(without("core.hookspath"))],
    ["a missing allowlisted key", output(without("core.bare"))],
    ["an empty hooks path", output(replaced("core.hookspath", ""))],
    ["a hooks path with a control character", output(replaced("core.hookspath", "/a\tb"))],
    ["a hooks path with DEL", output(replaced("core.hookspath", "/a\x7fb"))],
    ["a changed allowlisted value", output(replaced("core.fsmonitor", "true"))],
    ["a differently cased value", output(replaced("core.bare", "FALSE"))],
    ["an extra key", output([...APPROVED, ["core.sshcommand", "ssh"]])],
    ["an include", output([...APPROVED, ["include.path", "/tmp/extra"]])],
    ["a credential helper", output([...APPROVED, ["credential.helper", "store"]])],
    ["a duplicated key", output([...APPROVED, ["core.bare", "false"]])],
    ["an entry without a value separator", `core.bare\0${output(APPROVED)}`],
    ["an entry with an empty key", output([...APPROVED, ["", "value"]])],
  ])("rejects %s", (_name, text) => {
    expect(approvedGateConfigBlob(text)).toBeUndefined();
  });
});
