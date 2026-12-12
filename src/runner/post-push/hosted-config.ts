import type { ProjectConfig } from "../../lib/project-config.ts";

export function hostedBranchProblem(config: ProjectConfig): string | undefined {
  return config.deploy.mode === "cloudflare" && config.git.main !== "main"
    ? "hosted Cloudflare delivery requires refs/heads/main"
    : undefined;
}
