# Architecture

## Overview

**cfgmgmt-agent** is a Salt-minion-inspired remote configuration management system built on the [swamp](https://github.com/systeminit/swamp) framework. It manages fleets of Linux VMs through a NATS message broker, with agents that reconcile configuration locally and report state back.

## Two-Tier Architecture

```
SWAMP (Local Workstation / CI)
├─ cfgmgmt-broker model (extension)
│  └─ Methods: deploy, status, push-manifest, get-fleet-state, create-agent-nkey, purge-state
└─ cfgmgmt-agent model (extension)
   └─ Methods: deploy, get-state, start, stop, restart, upgrade, logs

        ↓ SSH (deploy only)

BROKER VM
├─ NATS Server (message broker)
├─ JetStream (persistent storage)
└─ Topics: manifest.<nodeId>, manifest.fleet.*, state.<nodeId>

        ↓ NATS (reconciliation loop)

Agent VMs (Fleet)
├─ cfgmgmt-agent daemon (Deno-compiled binary)
├─ /etc/cfgmgmt-agent/config.json
├─ /var/lib/cfgmgmt-agent/manifest.json
└─ /var/lib/cfgmgmt-agent/state.json
```

## Directory Structure

```
cfgmgmt-agent/
├── agent/
│   └── agent.ts                          ← Main daemon (Deno, compiled to static binary)
├── extensions/models/
│   ├── cfgmgmt_broker.ts                 ← Broker extension model (NATS deploy/manage)
│   ├── cfgmgmt_agent.ts                  ← Agent extension model (deploy/manage agents)
│   ├── upstream_extensions.json           ← Dependency lockfile
│   └── adam/                              ← Upstream cfgmgmt handlers (from bundle)
├── plugins/
│   ├── types.ts                           ← Plugin interfaces (ExecutionContext, ResourceResult)
│   ├── mod.ts                             ← Plugin registry
│   ├── local_context.ts                   ← LocalContext (Deno.Command)
│   ├── ssh_context.ts                     ← SSHContext (remote via SSH)
│   ├── apt.ts                             ← Package management plugin
│   ├── file.ts                            ← File management plugin (SHA-256 drift detection)
│   ├── directory.ts                       ← Directory management plugin
│   ├── systemd.ts                         ← Service management plugin
│   ├── user.ts                            ← User account management plugin
│   ├── exec.ts                            ← Command execution plugin (onlyIf/notIf guards)
│   └── plugins_test.ts                    ← Unit tests
├── workflows/
│   └── deploy-fleet.yaml                  ← End-to-end fleet deployment workflow
├── models/                                ← Model instances (symlinks to .swamp/definitions/)
├── .swamp/                                ← Swamp framework (definitions, bundles, vault)
└── README.md
```

## Core Components

### 1. Agent Daemon (`agent/agent.ts`)

Standalone Deno binary that runs on each managed node. Main loop:

1. Load config from `/etc/cfgmgmt-agent/config.json`
2. Connect to NATS broker (non-blocking, infinite retries with backoff)
3. Subscribe to `manifest.<nodeId>` and `manifest.fleet.*`
4. Run periodic reconciliation (default 300s interval)
5. On manifest message: persist to disk, trigger immediate reconcile
6. Execute each resource via plugin registry
7. Persist state to disk, publish to `state.<nodeId>` if connected

**Offline capability**: Continues reconciling from disk-persisted manifest even when broker is unreachable.

### 2. Plugin System (`plugins/`)

Transport-agnostic resource handlers. All plugins implement the same interface and work in both local (agent) and remote (SSH) contexts.

**Plugin Interface:**
```typescript
interface ResourcePlugin {
  kind: string;
  handle(ctx: ExecutionContext, spec: Record<string, unknown>): Promise<ResourceResult>;
}

interface ExecutionContext {
  sh(command: string): Promise<ExecResult>;
  writeFile(path: string, content: string): Promise<void>;
}

interface ResourceResult {
  kind: string;
  name: string;
  status: "compliant" | "applied" | "failed" | "skipped";
  changes: string[];
  error?: string;
}
```

**Available Plugins (6):** `apt`, `file`, `directory`, `systemd`, `user`, `exec`

**Two ExecutionContext implementations:**
- `LocalContext` — wraps `Deno.Command` for on-node execution (used by agent)
- `SSHContext` — wraps SSH client with optional sudo (used by extension models)

### 3. Extension Models (`extensions/models/`)

Swamp extension models that bridge the CLI to remote VMs via SSH.

**cfgmgmt-broker** (`@rjeschmi/cfgmgmt-broker`):
- Deploys/manages NATS server on broker VM
- Methods: `deploy`, `status`, `push-manifest`, `get-fleet-state`, `create-agent-nkey`, `purge-state`
- Global args: `sshHost`, `sshUser`, `sshPort`, `sshPrivateKey`, `natsPort`, `natsMonitorPort`
- Resources: `brokerState`, `fleetState`, `nkey`

**cfgmgmt-agent** (`@rjeschmi/cfgmgmt-agent`):
- Deploys/manages agent daemon on fleet nodes
- Methods: `deploy`, `get-state`, `start`, `stop`, `restart`, `upgrade`, `logs`
- Global args: `nodeHost`, `nodeUser`, `nodePort`, `nodeIdentityFile`, `brokerUrl`, `nodeId`, `nkeyPath`, `reconcileIntervalSeconds`, `become`, `becomeUser`, `becomePassword`
- Resources: `agentState`

### 4. Workflow System (`workflows/`)

**deploy-fleet.yaml** — End-to-end orchestration:
1. `deploy-broker` → Install NATS on broker VM (conditional)
2. `broker-status` → Verify broker health
3. `deploy-agents` → Deploy agent binary (parallel forEach)
4. `push-manifests` → Push manifest to each node (parallel forEach)
5. `collect-state` → Query fleet state from JetStream

### 5. Manifest Format

```yaml
apiVersion: cfgmgmt/v1
nodeId: swamp-agent-01
manifestVersion: "2026.03.04.3"
resources:
  - kind: apt
    name: base-packages
    spec: { packages: [curl, git], ensure: present }
  - kind: file
    name: motd
    spec: { path: /etc/motd, content: "...", owner: root, mode: "0644" }
  - kind: systemd
    name: ssh
    spec: { service: ssh, ensure: running, enabled: true }
```

## Key Patterns

- **ExecutionContext abstraction** — Same plugin code runs locally or via SSH
- **Idempotency** — All plugins check current state before acting (SHA-256 for files, dpkg-query for apt, etc.)
- **Zod schemas** — All extension model arguments validated with Zod (sensitive fields marked with `.meta({ sensitive: true })`)
- **Resource result pattern** — Every plugin returns structured `{status, changes, error}` for fleet-wide visibility
- **Plugin registry** — Central `Map<string, ResourcePlugin>` in `mod.ts`
- **NATS topic structure** — `manifest.<nodeId>`, `manifest.fleet.*`, `state.<nodeId>`, `STATE` JetStream stream
- **Disk-persisted state** — Manifest and state survive restarts and network outages

## Dependencies

**Agent:** `@nats-io/transport-deno@3`, `@nats-io/nats-core@3` (compiled into single binary)

**Extension Models:** `zod@4`, upstream SSH utilities from `@adam/cfgmgmt` bundle

**Upstream Extensions:** `@adam/cfgmgmt` (resource handlers), `@rjeschmi/vm` (VM providers)

## Build

```bash
deno compile --allow-all --no-check \
  --target x86_64-unknown-linux-gnu \
  --output /tmp/cfgmgmt-agent-linux-amd64 \
  agent/agent.ts
```

Output: Single static Linux binary (~50MB), no runtime dependencies.
