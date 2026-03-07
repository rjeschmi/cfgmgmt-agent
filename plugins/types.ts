/**
 * Shared plugin interfaces for cfgmgmt resource handlers.
 *
 * The ExecutionContext abstracts away HOW commands run (locally vs SSH),
 * allowing the same resource plugin logic to work in both the on-node
 * agent and the swamp extension models.
 */

/** Result of running a shell command */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Execution context — the transport abstraction.
 *
 * Implementations:
 *   - LocalContext  (agent/agent.ts)  → runs commands via Deno.Command
 *   - SSHContext    (extension models) → runs commands via SSH + sudo
 */
export interface ExecutionContext {
  /** Run a shell command on the target system */
  sh(command: string): Promise<ExecResult>;

  /** Write file content to a path on the target system */
  writeFile(path: string, content: string): Promise<void>;
}

/** Result of handling a single resource */
export interface ResourceResult {
  kind: string;
  name: string;
  status: "compliant" | "applied" | "failed" | "skipped";
  changes: string[];
  error?: string;
}

/** A resource plugin that can gather current state, detect drift, and apply changes */
export interface ResourcePlugin {
  kind: string;
  handle(
    ctx: ExecutionContext,
    spec: Record<string, unknown>,
  ): Promise<ResourceResult>;
}

/** Throw if a plugin result indicates failure */
export function assertOk(result: ResourceResult): void {
  if (result.status === "failed") {
    throw new Error(`${result.kind}/${result.name}: ${result.error}`);
  }
}
