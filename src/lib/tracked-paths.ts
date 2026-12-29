// Tracked path names the gate's source admission refuses: Git metadata, agent instructions and
// secret files. A name that only contains a word such as "secret" (secret-room.ts) is ordinary
// source. Tracked submodule metadata and the root agent skill trees are admitted.
const FORBIDDEN_NAMES = [
  /^(?:\.git|\.gitconfig|\.git-credentials|\.ssh|\.private|\.aws|\.gnupg)$/iu,
  /^(?:\.npmrc|\.netrc|\.claude|\.codex)$/iu,
  // In the case that agents read: claude.md is an ordinary name, such as of the notes of a role.
  /^(?:AGENTS|GEMINI|CLAUDE(?:\.local)?)\.md$/u,
  /^\.env(?:\..+)?$/iu,
  /^(?:credentials?|secrets?)(?:\.(?:json|ya?ml|toml|ini|env|conf|cfg|txt|xml))?$/iu,
  /^id_(?:rsa|ed25519|ecdsa)(?:\.|$)/iu,
  /\.(?:pem|key|p12|pfx|jks|keystore|crt|cer)$/iu,
];
const ALLOWED_NAMES = /^\.env\.example$/iu;

/** Agent skill trees at the checkout root that the gate admits, apart from forbidden names. */
const SKILL_TREES = [".claude/skills", ".codex/skills"];

/** The gate refuses a tracked path with a forbidden name. */
export class ForbiddenTrackedPath extends Error {
  constructor(path: string) {
    super(`forbidden tracked path: ${path}`);
    this.name = "ForbiddenTrackedPath";
  }
}

/**
 * The first tracked path the gate refuses, or undefined when every path is admitted. A path is
 * refused when a component has a forbidden name. `.gitmodules` is not one, and a path in the root
 * `.claude/skills` or `.codex/skills` tree is checked only below that tree.
 */
export function forbiddenPath(paths: Iterable<string>): string | undefined {
  for (const path of paths) {
    const tree = SKILL_TREES.find((root) => path === root || path.startsWith(`${root}/`));
    const parts = path.split("/").slice(tree === undefined ? 0 : 2);
    const refused = parts.some(
      (part) => !ALLOWED_NAMES.test(part) && FORBIDDEN_NAMES.some((name) => name.test(part)),
    );
    if (refused) {
      return path;
    }
  }
  return undefined;
}
