// Tracked path names the gate's source admission refuses: Git metadata, agent instructions and
// secret files. A name that only contains a word such as "secret" (secret-room.ts) is ordinary
// source. Tracked submodule metadata and the root agent skill trees are admitted.
const FORBIDDEN_NAMES = [
  /^(?:\.git|\.gitconfig|\.git-credentials|\.ssh|\.private|\.aws|\.gnupg)$/iu,
  /^(?:\.npmrc|\.netrc|\.claude|\.codex|agents\.md|gemini\.md|claude(?:\.local)?\.md)$/iu,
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
  readonly path: string;

  constructor(path: string) {
    super(`forbidden tracked path: ${path}`);
    this.name = "ForbiddenTrackedPath";
    this.path = path;
  }
}

/**
 * The first tracked path the gate refuses, or undefined when every path is admitted. A path is
 * refused when a component has a forbidden name; a `.gitmodules` file and the entries of the root
 * `.claude/skills` and `.codex/skills` trees are checked below the tree.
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
