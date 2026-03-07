import type { ExecutionContext, ResourcePlugin, ResourceResult } from "./types.ts";

/** systemd handler — check/apply service state */
export const systemdPlugin: ResourcePlugin = {
  kind: "systemd",

  async handle(
    ctx: ExecutionContext,
    spec: Record<string, unknown>,
  ): Promise<ResourceResult> {
    const service = spec.service as string;
    const ensure = spec.ensure as string | undefined;
    const enabled = spec.enabled as boolean | undefined;
    const unitFile = spec.unitFile as string | undefined;
    const changes: string[] = [];
    const errors: string[] = [];

    // Get current state
    const showResult = await ctx.sh(
      `systemctl show ${JSON.stringify(service)} --property=LoadState,ActiveState,UnitFileState --no-pager`,
    );
    const props = new Map<string, string>();
    for (const line of showResult.stdout.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) props.set(line.slice(0, eq), line.slice(eq + 1).trim());
    }
    const active = props.get("ActiveState") ?? "unknown";
    const unitFileState = props.get("UnitFileState") ?? "unknown";

    // Deploy unit file if provided
    if (unitFile !== undefined) {
      const unitPath = service.includes(".")
        ? `/etc/systemd/system/${service}`
        : `/etc/systemd/system/${service}.service`;
      const catResult = await ctx.sh(
        `cat ${JSON.stringify(unitPath)} 2>/dev/null`,
      );
      if (catResult.exitCode !== 0 || catResult.stdout !== unitFile) {
        changes.push(
          catResult.exitCode !== 0 ? "create unit file" : "update unit file",
        );
        await ctx.writeFile(unitPath, unitFile);
        const r = await ctx.sh("systemctl daemon-reload");
        if (r.exitCode !== 0)
          errors.push(`daemon-reload: ${r.stderr.trim()}`);
      }
    }

    // Enable/disable
    if (enabled !== undefined) {
      const isEnabled = unitFileState === "enabled";
      if (enabled && !isEnabled) {
        changes.push("enable service");
        const r = await ctx.sh(
          `systemctl enable ${JSON.stringify(service)}`,
        );
        if (r.exitCode !== 0) errors.push(`enable: ${r.stderr.trim()}`);
      } else if (!enabled && isEnabled) {
        changes.push("disable service");
        const r = await ctx.sh(
          `systemctl disable ${JSON.stringify(service)}`,
        );
        if (r.exitCode !== 0) errors.push(`disable: ${r.stderr.trim()}`);
      }
    }

    // Start/stop
    if (ensure !== undefined) {
      const isActive = active === "active";
      if (ensure === "running" && !isActive) {
        changes.push("start service");
        const r = await ctx.sh(
          `systemctl start ${JSON.stringify(service)}`,
        );
        if (r.exitCode !== 0) errors.push(`start: ${r.stderr.trim()}`);
      } else if (ensure === "stopped" && isActive) {
        changes.push("stop service");
        const r = await ctx.sh(
          `systemctl stop ${JSON.stringify(service)}`,
        );
        if (r.exitCode !== 0) errors.push(`stop: ${r.stderr.trim()}`);
      }
    }

    if (errors.length > 0) {
      return {
        kind: "systemd",
        name: String(spec.name ?? service),
        status: "failed",
        changes,
        error: errors.join("; "),
      };
    }
    return {
      kind: "systemd",
      name: String(spec.name ?? service),
      status: changes.length > 0 ? "applied" : "compliant",
      changes,
    };
  },
};
