import type { ExecutionContext, ResourcePlugin, ResourceResult } from "./types.ts";

/** Compute SHA-256 hex digest of a string (Web Crypto API — works in Deno, Node, browsers) */
async function sha256(content: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(content),
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** file handler — check/apply file presence, content, owner, mode */
export const filePlugin: ResourcePlugin = {
  kind: "file",

  async handle(
    ctx: ExecutionContext,
    spec: Record<string, unknown>,
  ): Promise<ResourceResult> {
    const path = spec.path as string;
    const ensure = (spec.ensure as string) ?? "present";
    const content = spec.content as string | undefined;
    const owner = spec.owner as string | undefined;
    const group = spec.group as string | undefined;
    const mode = spec.mode as string | undefined;
    const changes: string[] = [];

    if (ensure === "absent") {
      const exists = await ctx.sh(`test -e ${JSON.stringify(path)}`);
      if (exists.exitCode === 0) {
        changes.push("remove file");
        const r = await ctx.sh(`rm -f ${JSON.stringify(path)}`);
        if (r.exitCode !== 0) {
          return {
            kind: "file",
            name: String(spec.name ?? path),
            status: "failed",
            changes,
            error: r.stderr,
          };
        }
      }
      return {
        kind: "file",
        name: String(spec.name ?? path),
        status: changes.length > 0 ? "applied" : "compliant",
        changes,
      };
    }

    // ensure === "present"
    const statResult = await ctx.sh(
      `stat -c '%F|%U|%G|%a' ${JSON.stringify(path)} 2>/dev/null || echo NOTFOUND`,
    );
    const statLine = statResult.stdout.trim();
    const exists = statLine !== "NOTFOUND";

    if (!exists) {
      changes.push("create file");
      const dir = path.substring(0, path.lastIndexOf("/"));
      if (dir) await ctx.sh(`mkdir -p ${JSON.stringify(dir)}`);
      if (content !== undefined) {
        await ctx.writeFile(path, content);
      } else {
        await ctx.sh(`touch ${JSON.stringify(path)}`);
      }
    } else if (content !== undefined) {
      // Compare content via SHA-256
      const hashResult = await ctx.sh(
        `sha256sum ${JSON.stringify(path)} 2>/dev/null | awk '{print $1}'`,
      );
      const currentHash = hashResult.stdout.trim();
      const desiredHash = await sha256(content);
      if (currentHash !== desiredHash) {
        changes.push("content differs");
        await ctx.writeFile(path, content);
      }
    }

    // Apply ownership
    if (owner || group) {
      const [_fileType, curOwner, curGroup] =
        statLine !== "NOTFOUND" ? statLine.split("|") : ["", "", ""];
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

    // Apply mode
    if (mode) {
      const [_ft, _o, _g, curMode] =
        statLine !== "NOTFOUND" ? statLine.split("|") : ["", "", "", ""];
      const normalMode = mode.startsWith("0") ? mode : `0${mode}`;
      const normalCurMode = curMode ? `0${curMode}` : "";
      if (!exists || normalCurMode !== normalMode) {
        changes.push(`chmod ${mode}`);
        await ctx.sh(`chmod ${mode} ${JSON.stringify(path)}`);
      }
    }

    return {
      kind: "file",
      name: String(spec.name ?? path),
      status: changes.length > 0 ? "applied" : "compliant",
      changes,
    };
  },
};
