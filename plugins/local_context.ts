/**
 * LocalContext — ExecutionContext for the on-node agent.
 *
 * Runs commands directly via Deno.Command (the agent process
 * runs on the same machine it manages).
 */

import type { ExecutionContext, ExecResult } from "./types.ts";

/** Create a local execution context that runs commands via /bin/sh */
export function createLocalContext(): ExecutionContext {
  return {
    async sh(command: string): Promise<ExecResult> {
      const proc = new Deno.Command("/bin/sh", {
        args: ["-c", command],
        stdout: "piped",
        stderr: "piped",
      });
      const out = await proc.output();
      return {
        stdout: new TextDecoder().decode(out.stdout),
        stderr: new TextDecoder().decode(out.stderr),
        exitCode: out.code,
      };
    },

    async writeFile(path: string, content: string): Promise<void> {
      await Deno.writeTextFile(path, content);
    },
  };
}
