import type { ExecutionContext, ResourcePlugin, ResourceResult } from "./types.ts";

/** directory handler — check/apply directory presence, owner, mode */
export const directoryPlugin: ResourcePlugin = {
  kind: "directory",

  async handle(
    ctx: ExecutionContext,
    spec: Record<string, unknown>,
  ): Promise<ResourceResult> {
    const path = spec.path as string;
    const ensure = (spec.ensure as string) ?? "present";
    const owner = spec.owner as string | undefined;
    const group = spec.group as string | undefined;
    const mode = spec.mode as string | undefined;
    const changes: string[] = [];

    const statResult = await ctx.sh(
      `stat -c '%F|%U|%G|%a' ${JSON.stringify(path)} 2>/dev/null || echo NOTFOUND`,
    );
    const statLine = statResult.stdout.trim();
    const exists = statLine !== "NOTFOUND";

    if (ensure === "absent") {
      if (exists) {
        changes.push("remove directory");
        const r = await ctx.sh(`rm -rf ${JSON.stringify(path)}`);
        if (r.exitCode !== 0) {
          return {
            kind: "directory",
            name: String(spec.name ?? path),
            status: "failed",
            changes,
            error: r.stderr,
          };
        }
      }
      return {
        kind: "directory",
        name: String(spec.name ?? path),
        status: changes.length > 0 ? "applied" : "compliant",
        changes,
      };
    }

    if (!exists) {
      changes.push("create directory");
      const r = await ctx.sh(`mkdir -p ${JSON.stringify(path)}`);
      if (r.exitCode !== 0) {
        return {
          kind: "directory",
          name: String(spec.name ?? path),
          status: "failed",
          changes,
          error: r.stderr,
        };
      }
    }

    const [_ft, curOwner, curGroup, curMode] =
      statLine !== "NOTFOUND" ? statLine.split("|") : ["", "", "", ""];

    if (owner || group) {
      const ownerOk = !owner || curOwner === owner;
      const groupOk = !group || curGroup === group;
      if (!ownerOk || !groupOk || !exists) {
        const ownership = group ? `${owner || ""}:${group}` : owner!;
        changes.push(`chown ${ownership}`);
        await ctx.sh(
          `chown ${JSON.stringify(ownership)} ${JSON.stringify(path)}`,
        );
      }
    }

    if (mode) {
      const normalMode = mode.startsWith("0") ? mode : `0${mode}`;
      const normalCurMode = curMode ? `0${curMode}` : "";
      if (!exists || normalCurMode !== normalMode) {
        changes.push(`chmod ${mode}`);
        await ctx.sh(`chmod ${mode} ${JSON.stringify(path)}`);
      }
    }

    return {
      kind: "directory",
      name: String(spec.name ?? path),
      status: changes.length > 0 ? "applied" : "compliant",
      changes,
    };
  },
};
