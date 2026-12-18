// Tracked path names that no delivery admits: shared by the gate's source admission and the
// source identity library. The gate also admits tracked submodule metadata and agent skill
// trees; the library refuses both, since it supports no gitlink or symbolic link.

// Names of Git metadata, agent instructions and secret files. A name that only contains a word
// such as "secret" (secret-room.ts) is ordinary source.
const FORBIDDEN_NAMES = [
  /^(?:\.git|\.gitmodules|\.gitconfig|\.git-credentials|\.ssh|\.private|\.aws|\.gnupg)$/iu,
  /^(?:\.npmrc|\.netrc|\.claude|\.codex|agents\.md|gemini\.md|claude(?:\.local)?\.md)$/iu,
  /^\.env(?:\..+)?$/iu,
  /^(?:credentials?|secrets?)(?:\.(?:json|ya?ml|toml|ini|env|conf|cfg|txt|xml))?$/iu,
  /^id_(?:rsa|ed25519|ecdsa)(?:\.|$)/iu,
  /\.(?:pem|key|p12|pfx|jks|keystore|crt|cer)$/iu,
];
const ALLOWED_NAMES = /^\.env\.example$/iu;

/** Agent skill trees at the checkout root that the gate admits, apart from forbidden names. */
const SKILL_TREES = [".claude/skills", ".codex/skills"];

/** Whether one path component names Git metadata, agent instructions or a secret file. */
export function forbiddenName(part: string): boolean {
  return !ALLOWED_NAMES.test(part) && FORBIDDEN_NAMES.some((pattern) => pattern.test(part));
}

/**
 * Whether the gate refuses one tracked path: a component with a forbidden name, except a
 * `.gitmodules` file and the root `.claude/skills` and `.codex/skills` trees, whose own entries
 * are still checked.
 */
function gateRefuses(path: string): boolean {
  const tree = SKILL_TREES.find((root) => path === root || path.startsWith(`${root}/`));
  const parts = path.split("/").slice(tree === undefined ? 0 : 2);
  return parts.some((part) => part !== ".gitmodules" && forbiddenName(part));
}

/** The first tracked path the gate refuses, or undefined when every path is admitted. */
export function forbiddenPath(paths: Iterable<string>): string | undefined {
  for (const path of paths) {
    if (gateRefuses(path)) {
      return path;
    }
  }
  return undefined;
}
