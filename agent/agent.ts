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
import { pluginRegistry } from "../plugins/mod.ts";
import type { ResourceResult } from "../plugins/types.ts";
import { createLocalContext } from "../plugins/local_context.ts";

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

// ── Manifest Merging ─────────────────────────────────────────────────────────

// Merge common + node resources. Node resources override common by name.
function mergeManifest(node: Manifest, common: Manifest | null): Manifest {
  if (!common || common.resources.length === 0) return node;
  const nodeNames = new Set(node.resources.map((r) => r.name));
  const base = common.resources.filter((r) => !nodeNames.has(r.name));
  return { ...node, resources: [...base, ...node.resources] };
}


// ── Reconcile ────────────────────────────────────────────────────────────────

// Create the local execution context once (used for all reconcile cycles)
const ctx = createLocalContext();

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
      const plugin = pluginRegistry.get(resource.kind);
      let result: ResourceResult;
      if (plugin) {
        result = await plugin.handle(ctx, { name: resource.name, ...resource.spec });
      } else {
        result = {
          kind: resource.kind,
          name: resource.name,
          status: "failed",
          changes: [],
          error: `Unknown resource kind: ${resource.kind}`,
        };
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
