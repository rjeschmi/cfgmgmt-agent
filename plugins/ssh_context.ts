/**
 * SSHContext — ExecutionContext for swamp extension models.
 *
 * Runs commands over SSH using @adam/cfgmgmt/_lib/ssh.ts utilities,
 * with optional sudo privilege escalation.
 *
 * Usage in extension models:
 *
 *   import { createSSHContext } from "../../plugins/ssh_context.ts";
 *   import { pluginRegistry } from "../../plugins/mod.ts";
 *   import { getConnection, wrapSudo, writeFileAs } from "./adam/cfgmgmt/_lib/ssh.ts";
 *
 *   const client = await getConnection({ host, port, username, privateKeyPath });
 *   const ctx = createSSHContext(client, { exec, wrapSudo, writeFileAs }, sudoOpts);
 *   const plugin = pluginRegistry.get("apt")!;
 *   const result = await plugin.handle(ctx, { packages: ["nginx"], ensure: "present" });
 */

import type { ExecutionContext, ExecResult } from "./types.ts";

/** Sudo options matching @adam/cfgmgmt patterns */
export interface SudoOpts {
  become?: boolean;
  becomeUser?: string;
  becomePassword?: string;
}

/**
 * SSH utility functions — passed in so this module doesn't directly
 * depend on @adam/cfgmgmt (which lives in .swamp/bundles/).
 */
export interface SSHFunctions {
  /** Execute a command string on the SSH client, returns { stdout, stderr, exitCode } */
  exec(client: unknown, command: string): Promise<ExecResult>;
  /** Wrap a command with sudo if needed */
  wrapSudo(command: string, opts: SudoOpts): string;
  /** Write file content to a remote path via SSH */
  writeFileAs(
    client: unknown,
    path: string,
    content: string,
    opts: SudoOpts,
  ): Promise<void>;
}

/** Create an SSH execution context for use in swamp extension models */
export function createSSHContext(
  client: unknown,
  sshFns: SSHFunctions,
  sudoOpts: SudoOpts = {},
): ExecutionContext {
  return {
    async sh(command: string): Promise<ExecResult> {
      return sshFns.exec(client, sshFns.wrapSudo(command, sudoOpts));
    },

    async writeFile(path: string, content: string): Promise<void> {
      await sshFns.writeFileAs(client, path, content, sudoOpts);
    },
  };
}
