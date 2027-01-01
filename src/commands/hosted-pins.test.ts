import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { hostedPinProblems } from "./hosted-pins.ts";

const CURRENT = "a".repeat(40);
const OTHER = "c".repeat(40);
const HOSTED: ReadonlySet<string> = new Set([CURRENT]);

/** A checkout whose one hosted workflow, `delivery.yaml`, holds `lines`. */
function checkout(...lines: string[]) {
  const repo = mkdtempSync(join(tmpdir(), "dk-hosted-pins-"));
  const folder = join(repo, ".github", "workflows");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "delivery.yaml");
  writeFileSync(file, lines.join("\n"));
  return { file, folder, repo };
}

it("reports each reusable workflow and action call of other or unnamed hosted code", () => {
  const { file, repo } = checkout(
    "jobs:",
    "  deploy:",
    `    uses: Andornaut/Delivery-Kit/.github/workflows/cloudflare-delivery.yml@${OTHER}`,
    "  test:",
    "    steps:",
    `      - uses: andornaut/delivery-kit/.github/actions/delivery-admission@${CURRENT}`,
    "      - uses: andornaut/delivery-kit/.github/actions/delivery-admission",
  );
  const problem = (reference: string) => ({
    code: "workflow-pin-mismatch",
    message:
      `Delivery Kit reference ${reference} has other hosted code than the installed release; ` +
      `pin ${CURRENT}`,
    path: file,
  });
  expect(hostedPinProblems(HOSTED, repo)).toEqual([problem(OTHER), problem("(missing revision)")]);
});

it("reports workflows that it cannot read or parse instead of passing them", () => {
  const { file, folder, repo } = checkout("jobs: [", "# andornaut/delivery-kit/");
  expect(hostedPinProblems(HOSTED, repo)).toMatchObject([
    { code: "workflow-unreadable", path: file },
  ]);
  rmSync(folder, { recursive: true });
  writeFileSync(folder, "");
  expect(hostedPinProblems(HOSTED, repo)).toMatchObject([
    { code: "workflows-unreadable", path: folder },
  ]);
});
