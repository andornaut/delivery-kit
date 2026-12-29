const FORBIDDEN_NAMES = [
  /^(?:\.git|\.gitconfig|\.git-credentials|\.ssh|\.private|\.aws|\.gnupg)$/iu,
  /^(?:\.npmrc|\.netrc|\.claude|\.codex)$/iu,
  // Match instruction file names case-sensitively so lowercase role notes remain deliverable.
  /^(?:AGENTS|GEMINI|CLAUDE(?:\.local)?)\.md$/u,
  /^\.env(?:\..+)?$/iu,
  /^(?:credentials?|secrets?)(?:\.(?:json|ya?ml|toml|ini|env|conf|cfg|txt|xml))?$/iu,
  /^id_(?:rsa|ed25519|ecdsa)(?:\.|$)/iu,
  /\.(?:pem|key|p12|pfx|jks|keystore|crt|cer)$/iu,
];
const ALLOWED_NAMES = /^\.env\.example$/iu;

const SKILL_TREES = [".claude/skills", ".codex/skills"];

export class ForbiddenTrackedPath extends Error {
  constructor(path: string) {
    super(`forbidden tracked path: ${path}`);
    this.name = "ForbiddenTrackedPath";
  }
}

/**
 * Check every component. The root skill directories are allowed, but their contents
 * still have to pass the same name checks.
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
