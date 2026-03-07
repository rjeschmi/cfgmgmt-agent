import type { ExecutionContext, ResourcePlugin, ResourceResult } from "./types.ts";

/** user handler — check/apply system user */
export const userPlugin: ResourcePlugin = {
  kind: "user",

  async handle(
    ctx: ExecutionContext,
    spec: Record<string, unknown>,
  ): Promise<ResourceResult> {
    const username = spec.username as string;
    const ensure = (spec.ensure as string) ?? "present";
    const changes: string[] = [];

    const pw = await ctx.sh(
      `getent passwd ${JSON.stringify(username)} 2>/dev/null || echo NOTFOUND`,
    );
    const exists =
      pw.stdout.trim() !== "NOTFOUND" && pw.stdout.trim() !== "";

    if (ensure === "absent") {
      if (exists) {
        changes.push("remove user");
        const flags = spec.managehome ? "-r" : "";
        const r = await ctx.sh(
          `userdel ${flags} ${JSON.stringify(username)}`,
        );
        if (r.exitCode !== 0) {
          return {
            kind: "user",
            name: String(spec.name ?? username),
            status: "failed",
            changes,
            error: r.stderr,
          };
        }
      }
      return {
        kind: "user",
        name: String(spec.name ?? username),
        status: changes.length > 0 ? "applied" : "compliant",
        changes,
      };
    }

    if (!exists) {
      changes.push("create user");
      const args: string[] = [];
      if (spec.uid !== undefined) args.push("-u", String(spec.uid));
      if (spec.gid !== undefined) args.push("-g", String(spec.gid));
      if (
        spec.groups &&
        Array.isArray(spec.groups) &&
        spec.groups.length > 0
      ) {
        args.push("-G", (spec.groups as string[]).join(","));
      }
      if (spec.home) args.push("-d", spec.home as string);
      if (spec.shell) args.push("-s", spec.shell as string);
      if (spec.system) args.push("-r");
      if (spec.managehome) args.push("-m");
      args.push(username);
      const r = await ctx.sh(`useradd ${args.join(" ")}`);
      if (r.exitCode !== 0) {
        return {
          kind: "user",
          name: String(spec.name ?? username),
          status: "failed",
          changes,
          error: r.stderr,
        };
      }
    }

    return {
      kind: "user",
      name: String(spec.name ?? username),
      status: changes.length > 0 ? "applied" : "compliant",
      changes,
    };
  },
};
