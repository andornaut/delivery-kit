import type { ProjectConfig } from "@andornaut/coordination-kit/build/shared";

export function hostedBranchProblem(config: ProjectConfig): string | undefined {
  return config.deploy.mode === "cloudflare" && config.git.main !== "main"
    ? "hosted Cloudflare delivery requires refs/heads/main"
    : undefined;
}
