#!/usr/bin/env -S deno run --allow-all
/**
 * cfgmgmt-agent — Configuration Management Agent
 *
 * Standalone Deno daemon that:
 * 1. Loads config + last manifest from disk
 * 2. Connects to NATS (non-blocking, retry with backoff)
 * 3. Subscribes to manifest.<nodeId> and manifest.fleet.*
 * 4. Runs reconciliation on a timer (default 300s)
 * 5. On manifest message: persist to disk, trigger immediate reconcile
 * 6. On reconcile: check/apply each resource, persist state, publish to state.<nodeId>
 * 7. Offline: continues reconciling from disk manifest — NATS is optional
 *
 * Compile:
 *   deno compile --allow-all --target x86_64-unknown-linux-gnu \
 *     --output cfgmgmt-agent-linux-amd64 agent/agent.ts
 */

import { connect } from "jsr:@nats-io/transport-deno@3";
import type { NatsConnection } from "jsr:@nats-io/nats-core@3";

// ── Types ────────────────────────────────────────────────────────────────────

interface AgentConfig {
  nodeId: string;
  brokerUrl: string;
  nkeySeedPath?: string;
  reconcileIntervalSeconds: number;
}

interface ResourceSpec {
  kind: string;
  name: string;
  spec: Record<string, unknown>;
}

interface Manifest {
  apiVersion: string;
  nodeId: string;
  manifestVersion: string;
  resources: ResourceSpec[];
}

interface ResourceResult {
  kind: string;
  name: string;
  status: "compliant" | "applied" | "failed" | "skipped";
  changes: string[];
  error?: string;
}

interface AgentState {
  nodeId: string;
  manifestVersion: string | null;
  overallStatus: "compliant" | "applied" | "failed" | "unknown";
  resources: ResourceResult[];
  lastReconcileAt: string;
  brokerConnected: boolean;
  agentVersion: string;
  error?: string;
  reportedAt: string;
}

// ── Config & Paths ───────────────────────────────────────────────────────────

const CONFIG_PATH = "/etc/cfgmgmt-agent/config.json";
const MANIFEST_PATH = "/var/lib/cfgmgmt-agent/manifest.json";
const COMMON_MANIFEST_PATH = "/var/lib/cfgmgmt-agent/common-manifest.json";
const STATE_PATH = "/var/lib/cfgmgmt-agent/state.json";
const AGENT_VERSION = "2026.03.06.2";

// ── Utilities ────────────────────────────────────────────────────────────────

function log(level: string, msg: string, ...args: unknown[]): void {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${level.toUpperCase()}] ${msg}`, ...args);
}

async function runCommand(
  cmd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "piped",
  });
  const out = await proc.output();
  return {
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
    exitCode: out.code,
  };
}

async function sh(
  command: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return runCommand("/bin/sh", ["-c", command]);
}

async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    const text = await Deno.readTextFile(path);
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function writeJsonFile(path: string, data: unknown): Promise<void> {
  const dir = path.substring(0, path.lastIndexOf("/"));
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(path, JSON.stringify(data, null, 2));
}

// ── Resource Handlers ────────────────────────────────────────────────────────

// apt handler — check/apply package installation
async function handleApt(spec: Record<string, unknown>): Promise<ResourceResult> {
  const packages = (spec.packages as string[]) ?? [];
  const ensure = (spec.ensure as string) ?? "present";
  const changes: string[] = [];
  const errors: string[] = [];

  for (const pkg of packages) {
    const check = await sh(
      `dpkg-query -W -f '\${Status} \${Version}' ${JSON.stringify(pkg)} 2>/dev/null`,
    );
    const installed = check.exitCode === 0 &&
      check.stdout.includes("install ok installed");

    if (ensure === "present" && !installed) {
      changes.push(`install ${pkg}`);
      const r = await sh(
        `DEBIAN_FRONTEND=noninteractive apt-get install -y ${JSON.stringify(pkg)}`,
      );
      if (r.exitCode !== 0) errors.push(`apt install ${pkg}: ${r.stderr.trim()}`);
    } else if (ensure === "absent" && installed) {
      changes.push(`remove ${pkg}`);
      const r = await sh(
        `DEBIAN_FRONTEND=noninteractive apt-get remove -y ${JSON.stringify(pkg)}`,
      );
      if (r.exitCode !== 0) errors.push(`apt remove ${pkg}: ${r.stderr.trim()}`);
    }
  }

  if (errors.length > 0) {
    return { kind: "apt", name: String(spec.name ?? "apt"), status: "failed", changes, error: errors.join("; ") };
  }
  return {
    kind: "apt",
    name: String(spec.name ?? "apt"),
    status: changes.length > 0 ? "applied" : "compliant",
    changes,
  };
}

// file handler — check/apply file presence, content, owner, mode
async function handleFile(spec: Record<string, unknown>): Promise<ResourceResult> {
  const path = spec.path as string;
  const ensure = (spec.ensure as string) ?? "present";
  const content = spec.content as string | undefined;
  const owner = spec.owner as string | undefined;
  const group = spec.group as string | undefined;
  const mode = spec.mode as string | undefined;
  const changes: string[] = [];

  if (ensure === "absent") {
    const exists = await sh(`test -e ${JSON.stringify(path)}`);
    if (exists.exitCode === 0) {
      changes.push("remove file");
      const r = await sh(`rm -f ${JSON.stringify(path)}`);
      if (r.exitCode !== 0) {
        return { kind: "file", name: String(spec.name ?? path), status: "failed", changes, error: r.stderr };
      }
    }
    return { kind: "file", name: String(spec.name ?? path), status: changes.length > 0 ? "applied" : "compliant", changes };
  }

  // ensure === "present"
  const statResult = await sh(
    `stat -c '%F|%U|%G|%a' ${JSON.stringify(path)} 2>/dev/null || echo NOTFOUND`,
  );
  const statLine = statResult.stdout.trim();
  const exists = statLine !== "NOTFOUND";

  if (!exists) {
    changes.push("create file");
    const dir = path.substring(0, path.lastIndexOf("/"));
    if (dir) await sh(`mkdir -p ${JSON.stringify(dir)}`);
    if (content !== undefined) {
      await Deno.writeTextFile(path, content);
    } else {
      await sh(`touch ${JSON.stringify(path)}`);
    }
  } else if (content !== undefined) {
    // Compare content
    const hashResult = await sh(
      `sha256sum ${JSON.stringify(path)} 2>/dev/null | awk '{print $1}'`,
    );
    const currentHash = hashResult.stdout.trim();
    const encoder = new TextEncoder();
    const desiredHashBuf = await crypto.subtle.digest("SHA-256", encoder.encode(content));
    const desiredHash = Array.from(new Uint8Array(desiredHashBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (currentHash !== desiredHash) {
      changes.push("content differs");
      await Deno.writeTextFile(path, content);
    }
  }

  // Apply ownership
  if (owner || group) {
    const [fileType, curOwner, curGroup] = statLine !== "NOTFOUND"
      ? statLine.split("|")
      : ["", "", ""];
    const ownerOk = !owner || curOwner === owner;
    const groupOk = !group || curGroup === group;
    if (!ownerOk || !groupOk || !exists) {
      const ownership = group ? `${owner || ""}:${group}` : owner!;
      changes.push(`chown ${ownership}`);
      await sh(`chown ${JSON.stringify(ownership)} ${JSON.stringify(path)}`);
    }
  }

  // Apply mode
  if (mode) {
    const [_ft, _o, _g, curMode] = statLine !== "NOTFOUND"
      ? statLine.split("|")
      : ["", "", "", ""];
    const normalMode = mode.startsWith("0") ? mode : `0${mode}`;
    const normalCurMode = curMode ? `0${curMode}` : "";
    if (!exists || normalCurMode !== normalMode) {
      changes.push(`chmod ${mode}`);
      await sh(`chmod ${mode} ${JSON.stringify(path)}`);
    }
  }

  return {
    kind: "file",
    name: String(spec.name ?? path),
    status: changes.length > 0 ? "applied" : "compliant",
    changes,
  };
}

// systemd handler — check/apply service state
async function handleSystemd(spec: Record<string, unknown>): Promise<ResourceResult> {
  const service = spec.service as string;
  const ensure = spec.ensure as string | undefined;
  const enabled = spec.enabled as boolean | undefined;
  const unitFile = spec.unitFile as string | undefined;
  const changes: string[] = [];
  const errors: string[] = [];

  // Get current state
  const showResult = await sh(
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
    const catResult = await sh(`cat ${JSON.stringify(unitPath)} 2>/dev/null`);
    if (catResult.exitCode !== 0 || catResult.stdout !== unitFile) {
      changes.push(catResult.exitCode !== 0 ? "create unit file" : "update unit file");
      await Deno.writeTextFile(unitPath, unitFile);
      const r = await sh("systemctl daemon-reload");
      if (r.exitCode !== 0) errors.push(`daemon-reload: ${r.stderr.trim()}`);
    }
  }

  // Enable/disable
  if (enabled !== undefined) {
    const isEnabled = unitFileState === "enabled";
    if (enabled && !isEnabled) {
      changes.push("enable service");
      const r = await sh(`systemctl enable ${JSON.stringify(service)}`);
      if (r.exitCode !== 0) errors.push(`enable: ${r.stderr.trim()}`);
    } else if (!enabled && isEnabled) {
      changes.push("disable service");
      const r = await sh(`systemctl disable ${JSON.stringify(service)}`);
      if (r.exitCode !== 0) errors.push(`disable: ${r.stderr.trim()}`);
    }
  }

  // Start/stop
  if (ensure !== undefined) {
    const isActive = active === "active";
    if (ensure === "running" && !isActive) {
      changes.push("start service");
      const r = await sh(`systemctl start ${JSON.stringify(service)}`);
      if (r.exitCode !== 0) errors.push(`start: ${r.stderr.trim()}`);
    } else if (ensure === "stopped" && isActive) {
      changes.push("stop service");
      const r = await sh(`systemctl stop ${JSON.stringify(service)}`);
      if (r.exitCode !== 0) errors.push(`stop: ${r.stderr.trim()}`);
    }
  }

  if (errors.length > 0) {
    return { kind: "systemd", name: String(spec.name ?? service), status: "failed", changes, error: errors.join("; ") };
  }
  return {
    kind: "systemd",
    name: String(spec.name ?? service),
    status: changes.length > 0 ? "applied" : "compliant",
    changes,
  };
}

// user handler — check/apply system user
async function handleUser(spec: Record<string, unknown>): Promise<ResourceResult> {
  const username = spec.username as string;
  const ensure = (spec.ensure as string) ?? "present";
  const changes: string[] = [];

  const pw = await sh(
    `getent passwd ${JSON.stringify(username)} 2>/dev/null || echo NOTFOUND`,
  );
  const exists = pw.stdout.trim() !== "NOTFOUND" && pw.stdout.trim() !== "";

  if (ensure === "absent") {
    if (exists) {
      changes.push("remove user");
      const flags = spec.managehome ? "-r" : "";
      const r = await sh(`userdel ${flags} ${JSON.stringify(username)}`);
      if (r.exitCode !== 0) {
        return { kind: "user", name: String(spec.name ?? username), status: "failed", changes, error: r.stderr };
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
    if (spec.groups && Array.isArray(spec.groups) && spec.groups.length > 0) {
      args.push("-G", (spec.groups as string[]).join(","));
    }
    if (spec.home) args.push("-d", spec.home as string);
    if (spec.shell) args.push("-s", spec.shell as string);
    if (spec.system) args.push("-r");
    if (spec.managehome) args.push("-m");
    args.push(username);
    const r = await sh(`useradd ${args.join(" ")}`);
    if (r.exitCode !== 0) {
      return { kind: "user", name: String(spec.name ?? username), status: "failed", changes, error: r.stderr };
    }
  }

  return {
    kind: "user",
    name: String(spec.name ?? username),
    status: changes.length > 0 ? "applied" : "compliant",
    changes,
  };
}

// directory handler — check/apply directory presence
async function handleDirectory(spec: Record<string, unknown>): Promise<ResourceResult> {
  const path = spec.path as string;
  const ensure = (spec.ensure as string) ?? "present";
  const owner = spec.owner as string | undefined;
  const group = spec.group as string | undefined;
  const mode = spec.mode as string | undefined;
  const changes: string[] = [];

  const statResult = await sh(
    `stat -c '%F|%U|%G|%a' ${JSON.stringify(path)} 2>/dev/null || echo NOTFOUND`,
  );
  const statLine = statResult.stdout.trim();
  const exists = statLine !== "NOTFOUND";

  if (ensure === "absent") {
    if (exists) {
      changes.push("remove directory");
      const r = await sh(`rm -rf ${JSON.stringify(path)}`);
      if (r.exitCode !== 0) {
        return { kind: "directory", name: String(spec.name ?? path), status: "failed", changes, error: r.stderr };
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
    const r = await sh(`mkdir -p ${JSON.stringify(path)}`);
    if (r.exitCode !== 0) {
      return { kind: "directory", name: String(spec.name ?? path), status: "failed", changes, error: r.stderr };
    }
  }

  const [_ft, curOwner, curGroup, curMode] = statLine !== "NOTFOUND"
    ? statLine.split("|")
    : ["", "", "", ""];

  if (owner || group) {
    const ownerOk = !owner || curOwner === owner;
    const groupOk = !group || curGroup === group;
    if (!ownerOk || !groupOk || !exists) {
      const ownership = group ? `${owner || ""}:${group}` : owner!;
      changes.push(`chown ${ownership}`);
      await sh(`chown ${JSON.stringify(ownership)} ${JSON.stringify(path)}`);
    }
  }

  if (mode) {
    const normalMode = mode.startsWith("0") ? mode : `0${mode}`;
    const normalCurMode = curMode ? `0${curMode}` : "";
    if (!exists || normalCurMode !== normalMode) {
      changes.push(`chmod ${mode}`);
      await sh(`chmod ${mode} ${JSON.stringify(path)}`);
    }
  }

  return {
    kind: "directory",
    name: String(spec.name ?? path),
    status: changes.length > 0 ? "applied" : "compliant",
    changes,
  };
}

// exec handler — run a command with optional guards
async function handleExec(spec: Record<string, unknown>): Promise<ResourceResult> {
  const command = spec.command as string;
  const onlyIf = spec.onlyIf as string | undefined;
  const notIf = spec.notIf as string | undefined;

  if (onlyIf !== undefined) {
    const r = await sh(onlyIf);
    if (r.exitCode !== 0) {
      return { kind: "exec", name: String(spec.name ?? command), status: "skipped", changes: [] };
    }
  }
  if (notIf !== undefined) {
    const r = await sh(notIf);
    if (r.exitCode === 0) {
      return { kind: "exec", name: String(spec.name ?? command), status: "skipped", changes: [] };
    }
  }

  const r = await sh(command);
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
}

// ── Manifest Merging ─────────────────────────────────────────────────────────

// Merge common + node resources. Node resources override common by name.
function mergeManifest(node: Manifest, common: Manifest | null): Manifest {
  if (!common || common.resources.length === 0) return node;
  const nodeNames = new Set(node.resources.map((r) => r.name));
  const base = common.resources.filter((r) => !nodeNames.has(r.name));
  return { ...node, resources: [...base, ...node.resources] };
}

// ── Plugin Handler ───────────────────────────────────────────────────────────

const PLUGIN_DIR = "/etc/cfgmgmt-agent/plugins";

// plugin handler — delegate to an executable in PLUGIN_DIR/<kind>
// Protocol: spec JSON written to stdin, ResourceResult JSON read from stdout
async function handlePlugin(kind: string, spec: Record<string, unknown>): Promise<ResourceResult | null> {
  const pluginPath = `${PLUGIN_DIR}/${kind}`;
  try {
    await Deno.stat(pluginPath);
  } catch {
    return null; // plugin not found
  }

  const input = JSON.stringify(spec);
  const proc = new Deno.Command(pluginPath, {
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = proc.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();

  const out = await child.output();
  const stdout = new TextDecoder().decode(out.stdout).trim();
  const stderr = new TextDecoder().decode(out.stderr).trim();

  if (out.code !== 0) {
    return {
      kind,
      name: String(spec.name ?? kind),
      status: "failed",
      changes: [],
      error: stderr || `plugin exited with code ${out.code}`,
    };
  }

  try {
    const result = JSON.parse(stdout) as ResourceResult;
    return { ...result, kind, name: String(spec.name ?? kind) };
  } catch {
    return {
      kind,
      name: String(spec.name ?? kind),
      status: "failed",
      changes: [],
      error: `plugin returned invalid JSON: ${stdout}`,
    };
  }
}

// ── Reconcile ────────────────────────────────────────────────────────────────

async function reconcile(
  manifest: Manifest,
  config: AgentConfig,
  brokerConnected: boolean,
  nc: NatsConnection | null,
): Promise<AgentState> {
  log("info", `Reconciling manifest version ${manifest.manifestVersion} (${manifest.resources.length} resources)`);

  const results: ResourceResult[] = [];

  for (const resource of manifest.resources) {
    log("info", `  [${resource.kind}] ${resource.name}`);
    try {
      let result: ResourceResult;
      switch (resource.kind) {
        case "apt":
          result = await handleApt({ name: resource.name, ...resource.spec });
          break;
        case "file":
          result = await handleFile({ name: resource.name, ...resource.spec });
          break;
        case "systemd":
          result = await handleSystemd({ name: resource.name, ...resource.spec });
          break;
        case "user":
          result = await handleUser({ name: resource.name, ...resource.spec });
          break;
        case "directory":
          result = await handleDirectory({ name: resource.name, ...resource.spec });
          break;
        case "exec":
          result = await handleExec({ name: resource.name, ...resource.spec });
          break;
        default: {
          const pluginResult = await handlePlugin(resource.kind, { name: resource.name, ...resource.spec });
          result = pluginResult ?? {
            kind: resource.kind,
            name: resource.name,
            status: "failed",
            changes: [],
            error: `Unknown resource kind: ${resource.kind} (no plugin found at ${PLUGIN_DIR}/${resource.kind})`,
          };
          break;
        }
      }
      log("info", `    → ${result.status}${result.changes.length > 0 ? ` (${result.changes.join(", ")})` : ""}`);
      results.push(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log("error", `    → failed: ${msg}`);
      results.push({
        kind: resource.kind,
        name: resource.name,
        status: "failed",
        changes: [],
        error: msg,
      });
    }
  }

  const hasFailures = results.some((r) => r.status === "failed");
  const hasChanges = results.some((r) => r.status === "applied");
  const overallStatus = hasFailures ? "failed" : hasChanges ? "applied" : "compliant";

  const state: AgentState = {
    nodeId: config.nodeId,
    manifestVersion: manifest.manifestVersion,
    overallStatus,
    resources: results,
    lastReconcileAt: new Date().toISOString(),
    brokerConnected,
    agentVersion: AGENT_VERSION,
    reportedAt: new Date().toISOString(),
  };

  // Persist state to disk
  await writeJsonFile(STATE_PATH, state);
  log("info", `Reconcile complete: ${overallStatus}`);

  // Publish state to NATS if connected
  if (nc && brokerConnected) {
    try {
      await nc.publish(`state.${config.nodeId}`, new TextEncoder().encode(JSON.stringify(state)));
      log("info", `Published state to state.${config.nodeId}`);
    } catch (err) {
      log("warn", `Failed to publish state: ${err}`);
    }
  }

  return state;
}

// ── NATS Connection ──────────────────────────────────────────────────────────

async function connectNats(
  config: AgentConfig,
): Promise<NatsConnection | null> {
  const opts: Record<string, unknown> = {
    servers: [config.brokerUrl],
    reconnect: true,
    maxReconnectAttempts: -1, // infinite
    reconnectTimeWait: 5000,
    timeout: 5000,
  };

  // Load NKey seed if configured
  if (config.nkeySeedPath) {
    try {
      const seed = (await Deno.readTextFile(config.nkeySeedPath)).trim();
      if (seed) {
        // nkeys auth — requires jsr:@nats-io/nkeys
        // For Phase 1 (no TLS/auth), we skip nkey auth and connect plain
        // When NKey support is added, decode seed and set authenticator here
        log("info", `NKey seed loaded from ${config.nkeySeedPath} (auth not yet active)`);
      }
    } catch {
      log("warn", `Could not read NKey seed from ${config.nkeySeedPath}`);
    }
  }

  try {
    const nc = await connect(opts as Parameters<typeof connect>[0]);
    log("info", `Connected to NATS at ${config.brokerUrl}`);
    return nc;
  } catch (err) {
    log("warn", `Could not connect to NATS: ${err}. Will retry in background.`);
    return null;
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  log("info", `cfgmgmt-agent v${AGENT_VERSION} starting`);

  // Load config
  const config = await readJsonFile<AgentConfig>(CONFIG_PATH);
  if (!config) {
    log("error", `Could not read config from ${CONFIG_PATH}`);
    Deno.exit(1);
  }
  log("info", `Node ID: ${config.nodeId}, Broker: ${config.brokerUrl}`);

  // Load last manifest from disk (enables offline operation)
  let manifest = await readJsonFile<Manifest>(MANIFEST_PATH);
  if (manifest) {
    log("info", `Loaded manifest version ${manifest.manifestVersion} from disk`);
  } else {
    log("info", "No manifest on disk — waiting for first delivery");
  }

  // Load common manifest from disk
  let commonManifest = await readJsonFile<Manifest>(COMMON_MANIFEST_PATH);
  if (commonManifest) {
    log("info", `Loaded common manifest version ${commonManifest.manifestVersion} from disk`);
  }

  // Connect to NATS (non-blocking)
  let nc: NatsConnection | null = await connectNats(config);
  let brokerConnected = nc !== null;

  // Set up subscriptions and status monitoring on a live connection
  function attachSubscriptions(conn: NatsConnection) {
    const nodeSub = conn.subscribe(`manifest.${config.nodeId}`);
    (async () => {
      for await (const msg of nodeSub) {
        log("info", `Received manifest on manifest.${config.nodeId}`);
        try {
          const received = JSON.parse(new TextDecoder().decode(msg.data)) as Manifest;
          manifest = received;
          await writeJsonFile(MANIFEST_PATH, manifest);
          log("info", `Manifest v${manifest.manifestVersion} persisted — triggering reconcile`);
          await reconcile(mergeManifest(manifest, commonManifest), config, brokerConnected, conn);
        } catch (err) {
          log("error", `Failed to process manifest message: ${err}`);
        }
      }
    })();

    const fleetSub = conn.subscribe("manifest.fleet.*");
    (async () => {
      for await (const msg of fleetSub) {
        log("info", `Received fleet broadcast on ${msg.subject}`);
        try {
          const received = JSON.parse(new TextDecoder().decode(msg.data)) as Manifest;
          // manifest.fleet.common updates the shared base; everything else is a broadcast
          if (msg.subject === "manifest.fleet.common") {
            commonManifest = received;
            await writeJsonFile(COMMON_MANIFEST_PATH, commonManifest);
            log("info", `Common manifest v${commonManifest.manifestVersion} persisted`);
            if (manifest) {
              await reconcile(mergeManifest(manifest, commonManifest), config, brokerConnected, conn);
            }
          } else {
            manifest = received;
            await writeJsonFile(MANIFEST_PATH, manifest);
            log("info", `Fleet manifest v${manifest.manifestVersion} persisted — triggering reconcile`);
            await reconcile(mergeManifest(manifest, commonManifest), config, brokerConnected, conn);
          }
        } catch (err) {
          log("error", `Failed to process fleet manifest: ${err}`);
        }
      }
    })();

    (async () => {
      for await (const s of conn.status()) {
        if (s.type === "disconnect") {
          brokerConnected = false;
          log("warn", "NATS disconnected — continuing to reconcile from disk");
        } else if (s.type === "reconnect") {
          brokerConnected = true;
          log("info", "NATS reconnected");
          const stateData = await readJsonFile<AgentState>(STATE_PATH);
          if (stateData) {
            try {
              conn.publish(`state.${config.nodeId}`, new TextEncoder().encode(JSON.stringify(stateData)));
              log("info", "Published buffered state after reconnect");
            } catch { /* ignore */ }
          }
        }
      }
    })();
  }

  if (nc) {
    attachSubscriptions(nc);
  } else {
    // Background retry with exponential backoff
    (async () => {
      let delay = 5000;
      while (!nc) {
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 60000);
        log("info", "Attempting NATS reconnect...");
        nc = await connectNats(config);
        if (nc) {
          brokerConnected = true;
          log("info", "NATS connection established after retry");
          attachSubscriptions(nc);
        }
      }
    })();
  }

  // Initial reconcile if manifest available
  if (manifest) {
    await reconcile(mergeManifest(manifest, commonManifest), config, brokerConnected, nc);
  }

  // Reconciliation timer
  const intervalMs = (config.reconcileIntervalSeconds ?? 300) * 1000;
  log("info", `Reconcile timer: every ${config.reconcileIntervalSeconds}s`);

  setInterval(async () => {
    if (!manifest) {
      log("info", "No manifest — skipping scheduled reconcile");
      return;
    }
    await reconcile(mergeManifest(manifest, commonManifest), config, brokerConnected, nc);
  }, intervalMs);

  // Keep process alive
  await new Promise<never>(() => {});
}

// ── Entry Point ───────────────────────────────────────────────────────────────

if (import.meta.main) {
  if (Deno.args.includes("--version")) {
    console.log(AGENT_VERSION);
    Deno.exit(0);
  }
  main().catch((err) => {
    console.error("Fatal error:", err);
    Deno.exit(1);
  });
}
