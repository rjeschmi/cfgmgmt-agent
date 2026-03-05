# cfgmgmt-agent

A Salt-minion-inspired remote configuration management system built on [swamp](https://github.com/systeminit/swamp). Manages fleets of Linux VMs through a NATS message broker, with agents that reconcile configuration locally and report state back.

## Architecture

```
  SWAMP (local workstation / CI)
  ┌──────────────────────────────────┐
  │  cfgmgmt-broker model            │  ← push-manifest, get-fleet-state
  │  cfgmgmt-agent model             │  ← deploy, logs, get-state
  └────────────┬─────────────────────┘
               │ SSH (deploy only)
               ▼
  ┌──────────────────────────────────┐
  │  BROKER VM                       │
  │  NATS Server + JetStream         │
  │  Topics:                         │
  │    manifest.<nodeId>  ← push     │
  │    manifest.fleet.*   ← broadcast│
  │    state.<nodeId>     ← report   │
  └────────┬─────────────────────────┘
           │ NATS
     ┌─────┴──────┬──────────────┐
     ▼            ▼              ▼
  [agent-01]  [agent-02]  ... [agent-N]
  daemon reconciles from disk manifest
  even when broker is offline
```

## Components

### `extensions/models/cfgmgmt_broker.ts`

Swamp model type `@rjeschmi/cfgmgmt-broker`. Manages the NATS broker VM via SSH.

| Method | Description |
|---|---|
| `deploy` | Install nats-server + nats CLI, create `nats` system user, write config + systemd unit, create STATE JetStream stream |
| `status` | Query NATS HTTP monitoring API, report version/clients/uptime |
| `push-manifest` | Publish a manifest JSON to `manifest.<nodeId>` (or `manifest.fleet.*` for broadcast) |
| `get-fleet-state` | Scan JetStream STATE stream, decode per-node state, write `fleetState` factory resources |
| `create-agent-nkey` | Generate Ed25519 NKey pair for agent authentication |
| `purge-state` | Remove stale state entries for decommissioned nodes |

### `extensions/models/cfgmgmt_agent.ts`

Swamp model type `@rjeschmi/cfgmgmt-agent`. Manages the agent daemon on each node via SSH.

| Method | Description |
|---|---|
| `deploy` | SCP binary, write config + systemd unit, enable + start service |
| `get-state` | SSH into node, read `/var/lib/cfgmgmt-agent/state.json` |
| `start` / `stop` / `restart` | `systemctl` wrappers |
| `upgrade` | SCP new binary and restart |
| `logs` | Fetch recent `journalctl` output |

### `agent/agent.ts`

Standalone Deno daemon compiled to a self-contained Linux binary. Runs on each managed node.

**On-VM layout:**
```
/usr/local/bin/cfgmgmt-agent
/etc/cfgmgmt-agent/config.json      ← nodeId, brokerUrl, reconcileIntervalSeconds
/var/lib/cfgmgmt-agent/manifest.json ← last received manifest (persisted to disk)
/var/lib/cfgmgmt-agent/state.json    ← last state report (persisted to disk)
```

**Main loop:**
1. Load config + last manifest from disk
2. Connect to NATS broker (non-blocking, retries with exponential backoff)
3. Subscribe to `manifest.<nodeId>` and `manifest.fleet.*`
4. Reconcile on a timer (default every 300s)
5. On manifest message: persist to disk, trigger immediate reconcile
6. On reconcile: check/apply each resource, persist state, publish to `state.<nodeId>`
7. **Offline**: continues reconciling from disk manifest — NATS connection is optional

**Compile:**
```bash
deno compile --allow-all --no-check \
  --target x86_64-unknown-linux-gnu \
  --output /tmp/cfgmgmt-agent-linux-amd64 \
  agent/agent.ts
```

### `workflows/deploy-fleet.yaml`

End-to-end fleet deployment workflow:

1. **deploy-broker** — Install NATS on broker VM
2. **broker-status** — Verify broker is healthy
3. **deploy-agents** — Deploy agent binary to each node (parallel, `forEach`)
4. **push-manifests** — Push manifest to each node via NATS (parallel, `forEach`)
5. **collect-state** — Query fleet state from JetStream

## Manifest Format

Manifests are JSON objects pushed over NATS. Author in YAML, serialize to JSON for delivery.

```yaml
apiVersion: cfgmgmt/v1
nodeId: swamp-agent-01
manifestVersion: "2026.03.04.3"
resources:
  - kind: apt
    name: base-packages
    spec:
      packages: [curl, git, htop, unzip]
      ensure: present

  - kind: directory
    name: opt-cfgmgmt
    spec:
      path: /opt/cfgmgmt
      owner: root
      mode: "0755"

  - kind: file
    name: motd
    spec:
      path: /etc/motd
      ensure: present
      owner: root
      mode: "0644"
      content: |
        Managed by cfgmgmt-agent

  - kind: systemd
    name: ssh
    spec:
      service: ssh
      ensure: running
      enabled: true
```

**Supported resource kinds:** `apt`, `file`, `directory`, `systemd`, `user`, `exec`

## State Report

After each reconcile the agent publishes to `state.<nodeId>` and writes to disk:

```json
{
  "nodeId": "swamp-agent-01",
  "manifestVersion": "2026.03.04.3",
  "overallStatus": "compliant",
  "resources": [
    { "kind": "apt",       "name": "base-packages", "status": "compliant", "changes": [] },
    { "kind": "directory", "name": "opt-cfgmgmt",   "status": "compliant", "changes": [] },
    { "kind": "file",      "name": "motd",           "status": "applied",   "changes": ["content differs"] },
    { "kind": "systemd",   "name": "ssh",            "status": "compliant", "changes": [] }
  ],
  "lastReconcileAt": "2026-03-05T00:10:27.775Z",
  "brokerConnected": true,
  "agentVersion": "2026.03.04.1"
}
```

## Quick Start

### 1. Deploy the broker

Create a `broker-host` model instance:

```yaml
# .swamp/definitions/@rjeschmi/cfgmgmt-broker/<id>.yaml
type: '@rjeschmi/cfgmgmt-broker'
name: broker-host
globalArguments:
  sshHost: 192.168.1.10
  sshUser: ubuntu
  natsPort: 4222
  natsMonitorPort: 8222
```

```bash
swamp model method run broker-host deploy
swamp model method run broker-host status
```

### 2. Deploy an agent

Create a `cfgmgmt-agent-<name>` model instance:

```yaml
type: '@rjeschmi/cfgmgmt-agent'
name: cfgmgmt-agent-node-01
globalArguments:
  nodeHost: 192.168.1.11
  nodeUser: ubuntu
  brokerUrl: nats://192.168.1.10:4222
  nodeId: node-01
  become: true
  becomeUser: root
  reconcileIntervalSeconds: 300
```

```bash
swamp model method run cfgmgmt-agent-node-01 deploy \
  --input '{"binaryPath": "/tmp/cfgmgmt-agent-linux-amd64"}'
```

### 3. Push a manifest

```bash
swamp model method run broker-host push-manifest \
  --input '{"nodeId": "node-01", "manifest": "{...}"}'
```

### 4. Check fleet state

```bash
swamp model method run broker-host get-fleet-state
swamp model output get broker-host
```

## Technology

| Component | Choice | Rationale |
|---|---|---|
| Broker | NATS + JetStream | Single binary, `LastPerSubject` for offline manifest replay, wildcard fan-out |
| Agent runtime | Deno → compiled binary | Single static binary, consistent with swamp stack |
| Auth | NATS NKeys (Ed25519) | No CA needed, per-node identity (Phase 3) |
| State collection | JetStream STATE stream | No extra DB; NATS already the message bus |
| Orchestration | swamp + `forEach` workflows | One publish reaches all agents |
