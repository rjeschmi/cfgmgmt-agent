import type { ExecutionContext, ResourcePlugin, ResourceResult } from "./types.ts";

/** exec handler — run a command with optional onlyIf/notIf guards */
export const execPlugin: ResourcePlugin = {
  kind: "exec",

  async handle(
    ctx: ExecutionContext,
    spec: Record<string, unknown>,
  ): Promise<ResourceResult> {
    const command = spec.command as string;
    const onlyIf = spec.onlyIf as string | undefined;
    const notIf = spec.notIf as string | undefined;

    if (onlyIf !== undefined) {
      const r = await ctx.sh(onlyIf);
      if (r.exitCode !== 0) {
        return {
          kind: "exec",
          name: String(spec.name ?? command),
          status: "skipped",
          changes: [],
        };
      }
    }
    if (notIf !== undefined) {
      const r = await ctx.sh(notIf);
      if (r.exitCode === 0) {
        return {
          kind: "exec",
          name: String(spec.name ?? command),
          status: "skipped",
          changes: [],
        };
      }
    }

    const r = await ctx.sh(command);
    if (r.exitCode !== 0) {
      return {
        kind: "exec",
        name: String(spec.name ?? command),
        status: "failed",
        changes: [`exec: ${command}`],
        error: r.stderr.trim() || `exit code ${r.exitCode}`,
      };
    }
    return {
      kind: "exec",
      name: String(spec.name ?? command),
      status: "applied",
      changes: [`exec: ${command}`],
    };
  },
};
