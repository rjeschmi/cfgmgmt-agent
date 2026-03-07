/**
 * Plugin registry — maps resource kinds to their handlers.
 *
 * Usage:
 *   import { pluginRegistry } from "../plugins/mod.ts";
 *   const plugin = pluginRegistry.get(resource.kind);
 *   const result = await plugin.handle(ctx, spec);
 */

export type {
  ExecResult,
  ExecutionContext,
  ResourcePlugin,
  ResourceResult,
} from "./types.ts";

export { assertOk } from "./types.ts";

export { aptPlugin } from "./apt.ts";
export { directoryPlugin } from "./directory.ts";
export { execPlugin } from "./exec.ts";
export { filePlugin } from "./file.ts";
export { systemdPlugin } from "./systemd.ts";
export { userPlugin } from "./user.ts";

import type { ResourcePlugin } from "./types.ts";
import { aptPlugin } from "./apt.ts";
import { directoryPlugin } from "./directory.ts";
import { execPlugin } from "./exec.ts";
import { filePlugin } from "./file.ts";
import { systemdPlugin } from "./systemd.ts";
import { userPlugin } from "./user.ts";

/** Registry of all built-in resource plugins, keyed by kind */
export const pluginRegistry: ReadonlyMap<string, ResourcePlugin> = new Map([
  [aptPlugin.kind, aptPlugin],
  [filePlugin.kind, filePlugin],
  [systemdPlugin.kind, systemdPlugin],
  [userPlugin.kind, userPlugin],
  [directoryPlugin.kind, directoryPlugin],
  [execPlugin.kind, execPlugin],
]);
