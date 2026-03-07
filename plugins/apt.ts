import type { ExecutionContext, ResourcePlugin, ResourceResult } from "./types.ts";

/** apt handler — check/apply package installation */
export const aptPlugin: ResourcePlugin = {
  kind: "apt",

  async handle(
    ctx: ExecutionContext,
    spec: Record<string, unknown>,
  ): Promise<ResourceResult> {
    const packages = (spec.packages as string[]) ?? [];
    const ensure = (spec.ensure as string) ?? "present";
    const changes: string[] = [];
    const errors: string[] = [];

    for (const pkg of packages) {
      const check = await ctx.sh(
        `dpkg-query -W -f '\${Status} \${Version}' ${JSON.stringify(pkg)} 2>/dev/null`,
      );
      const installed =
        check.exitCode === 0 && check.stdout.includes("install ok installed");

      if (ensure === "present" && !installed) {
        changes.push(`install ${pkg}`);
        const r = await ctx.sh(
          `DEBIAN_FRONTEND=noninteractive apt-get install -y ${JSON.stringify(pkg)}`,
        );
        if (r.exitCode !== 0)
          errors.push(`apt install ${pkg}: ${r.stderr.trim()}`);
      } else if (ensure === "absent" && installed) {
        changes.push(`remove ${pkg}`);
        const r = await ctx.sh(
          `DEBIAN_FRONTEND=noninteractive apt-get remove -y ${JSON.stringify(pkg)}`,
        );
        if (r.exitCode !== 0)
          errors.push(`apt remove ${pkg}: ${r.stderr.trim()}`);
      }
    }

    if (errors.length > 0) {
      return {
        kind: "apt",
        name: String(spec.name ?? "apt"),
        status: "failed",
        changes,
        error: errors.join("; "),
      };
    }
    return {
      kind: "apt",
      name: String(spec.name ?? "apt"),
      status: changes.length > 0 ? "applied" : "compliant",
      changes,
    };
  },
};
