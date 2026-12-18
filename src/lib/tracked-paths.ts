// Tracked path names that no delivery admits: shared by the gate's source admission and the
// source identity library.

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

/** Whether one path component names Git metadata, agent instructions or a secret file. */
export function forbiddenName(part: string): boolean {
  return !ALLOWED_NAMES.test(part) && FORBIDDEN_NAMES.some((pattern) => pattern.test(part));
}

/** The first tracked path with a forbidden component, or undefined when every path is allowed. */
export function forbiddenPath(paths: Iterable<string>): string | undefined {
  for (const path of paths) {
    if (path.split("/").some(forbiddenName)) {
      return path;
    }
  }
  return undefined;
}
