import { SHA_PATTERN } from "../lib/values.ts";

export const DELIVERY_WORKFLOW = "delivery-artifact.yml";
export const DELIVERY_WORKFLOW_PATH = `.github/workflows/${DELIVERY_WORKFLOW}`;

/** The protected, lightweight ref pushed atomically with a gated main update. */
export function admissionRef(sha: string): string {
  if (!SHA_PATTERN.test(sha)) {
    throw new Error("invalid delivery admission SHA");
  }
  return `refs/tags/delivery-kit-admitted/${sha}`;
}
