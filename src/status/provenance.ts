// Compare the root runner's token-attested startup evidence with the Delivery Kit package on disk.
import { SHA_PATTERN } from "../lib/values.ts";
import { packageIdentity } from "../state/pin.ts";

interface Evidence {
  readonly cliSha256: string | null;
  readonly sourceCommit: string | null;
  readonly version: string | null;
}

interface Attestation {
  readonly identity: Record<string, unknown> | null;
  readonly identityStatus: string;
  readonly loopHeld: boolean;
}

export interface ProvenanceReport {
  readonly installed: Evidence;
  readonly resident: Evidence;
  readonly residentStatus: "attested" | "unknown";
}

function evidence(cliSha256: unknown, sourceCommit: unknown, version: unknown): Evidence {
  return {
    cliSha256: typeof cliSha256 === "string" && /^[a-f0-9]{64}$/.test(cliSha256) ? cliSha256 : null,
    sourceCommit:
      typeof sourceCommit === "string" && SHA_PATTERN.test(sourceCommit) ? sourceCommit : null,
    version: typeof version === "string" && version.trim() !== "" ? version : null,
  };
}

/**
 * The resident runner's startup evidence from runner.json, attested only while the identity is
 * current and the loop lock is held, beside the installed package's evidence.
 */
export function provenanceReport(
  toolRoot: string | undefined,
  attestation: Attestation,
): ProvenanceReport {
  const { identity, identityStatus, loopHeld } = attestation;
  const startup = evidence(identity?.cli_sha256, identity?.source_commit, identity?.version);
  const attested = identityStatus === "current" && loopHeld && startup.cliSha256 !== null;
  const current = toolRoot === undefined ? null : packageIdentity(toolRoot);
  return {
    installed: evidence(current?.cliSha256, current?.sourceCommit, current?.version),
    resident: attested ? startup : evidence(null, null, null),
    residentStatus: attested ? "attested" : "unknown",
  };
}
