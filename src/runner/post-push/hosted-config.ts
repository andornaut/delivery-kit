import type { ProjectConfig } from "@andornaut/coordination-kit/build/shared";

export function hostedBranchProblem(config: ProjectConfig): string | undefined {
  return config.deploy.mode === "wrangler" && config.git.main !== "main"
    ? "hosted Wrangler delivery requires refs/heads/main"
    : undefined;
}
