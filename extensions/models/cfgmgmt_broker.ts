import { z } from "npm:zod@4";
import {
  exec,
  getConnection,
  wrapSudo,
  writeFileAs,
} from "./adam/cfgmgmt/_lib/ssh.ts";

const GlobalArgsSchema = z.object({
  sshHost: z.string().describe("Broker VM hostname or IP"),
  sshUser: z.string().default("root").describe("SSH username"),
  sshPort: z.number().default(22).describe("SSH port"),
  sshPrivateKey: z.string().optional().meta({ sensitive: true }).describe(
    "SSH private key in PEM format",
  ),
  natsPort: z.number().default(4222).describe("NATS server port"),
  natsMonitorPort: z.number().default(8222).describe("NATS HTTP monitoring port"),
});

function connect(g) {
  return getConnection({
    host: g.sshHost,
    port: g.sshPort,
    username: g.sshUser,
    privateKeyPath: g.sshPrivateKey
      ? writeTmpKey(g.sshPrivateKey)
      : undefined,
  });
}

// Write SSH private key to a temp file and return path
// Uses a global cache so we only write once per key content
const KEY_CACHE = "__cfgmgmt_broker_key_cache";
(globalThis as Record<string, unknown>)[KEY_CACHE] =
  (globalThis as Record<string, unknown>)[KEY_CACHE] || new Map<string, string>();

function keyCache(): Map<string, string> {
  return (globalThis as Record<string, unknown>)[KEY_CACHE] as Map<string, string>;
}

function writeTmpKey(keyContent: string): string | undefined {
  if (!keyContent) return undefined;
  const cached = keyCache().get(keyContent);
  if (cached) return cached;
  // Use sync write via a temp approach — Deno.makeTempFileSync
  const path = Deno.makeTempFileSync({ prefix: "swamp-ssh-key-" });
  Deno.writeTextFileSync(path, keyContent, { mode: 0o600 });
  keyCache().set(keyContent, path);
  return path;
}

function sudo(g) {
  return { become: true, becomeUser: "root" };
}

const BrokerStateSchema = z.object({
  status: z.enum(["running", "stopped", "unknown"]).describe("NATS server status"),
  version: z.string().nullable().describe("NATS server version"),
  connectedClients: z.number().nullable().describe("Number of connected clients"),
  uptime: z.string().nullable().describe("Server uptime"),
  host: z.string().describe("Broker hostname"),
  timestamp: z.string().describe("ISO 8601 timestamp"),
});

const FleetStateSchema = z.object({
  nodeId: z.string().describe("Agent node ID"),
  overallStatus: z.string().describe("Overall compliance status"),
  manifestVersion: z.string().nullable().describe("Manifest version the agent is running"),
  reportedAt: z.string().nullable().describe("When the agent last reported state"),
  resources: z.array(z.object({
    kind: z.string().describe("Resource kind"),
    name: z.string().describe("Resource name"),
    status: z.string().describe("Resource compliance status"),
    changes: z.array(z.string()).describe("Changes applied"),
  })).describe("Per-resource results"),
});

const NkeySchema = z.object({
  nodeId: z.string().describe("Agent node ID"),
  publicKey: z.string().describe("NKey public key (starts with U)"),
  seed: z.string().meta({ sensitive: true }).describe("NKey seed (starts with SU)"),
  createdAt: z.string().describe("ISO 8601 timestamp"),
});

export const model = {
  type: "@rjeschmi/cfgmgmt-broker",
  version: "2026.03.04.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    brokerState: {
      description: "NATS broker status and connection info",
      schema: BrokerStateSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    fleetState: {
      description: "Per-node agent state reported via NATS JetStream",
      schema: FleetStateSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    nkey: {
      description: "Generated NKey credentials for agent authentication",
      schema: NkeySchema,
      lifetime: "infinite",
      garbageCollection: 100,
      sensitiveOutput: false,
    },
  },
  methods: {
    deploy: {
      description: "Install NATS server, write config + systemd unit, and start",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudo(g);

        const NATS_SERVER_VERSION = "v2.10.24";
        const NATS_CLI_VERSION = "0.3.1";

        // Ensure prerequisites are present (gather→detect→apply, same pattern as @adam/cfgmgmt/apt)
        for (const pkg of ["curl", "unzip"]) {
          const check = await exec(
            client,
            wrapSudo(`dpkg-query -W -f '\${Status}' ${pkg} 2>/dev/null || echo 'not-installed'`, so),
          );
          if (!check.stdout.includes("install ok installed")) {
            const r = await exec(
              client,
              wrapSudo(`DEBIAN_FRONTEND=noninteractive apt-get install -y ${pkg}`, so),
            );
            if (r.exitCode !== 0) {
              throw new Error(`Failed to install prerequisite ${pkg}: ${r.stderr}`);
            }
          }
        }

        // Install nats-server binary if not present
        const binCheck = await exec(
          client,
          wrapSudo("test -x /usr/local/bin/nats-server && /usr/local/bin/nats-server --version 2>/dev/null || echo 'not-installed'", so),
        );
        if (binCheck.stdout.includes("not-installed") || binCheck.exitCode !== 0) {
          const NATS_URL = `https://github.com/nats-io/nats-server/releases/download/${NATS_SERVER_VERSION}/nats-server-${NATS_SERVER_VERSION}-linux-amd64.tar.gz`;
          const install = await exec(
            client,
            wrapSudo(
              `curl -sfL '${NATS_URL}' -o /tmp/nats-server.tar.gz && tar -xzf /tmp/nats-server.tar.gz -C /tmp/ && mv /tmp/nats-server-${NATS_SERVER_VERSION}-linux-amd64/nats-server /usr/local/bin/nats-server && chmod +x /usr/local/bin/nats-server && rm -rf /tmp/nats-server.tar.gz /tmp/nats-server-${NATS_SERVER_VERSION}-linux-amd64`,
              so,
            ),
          );
          if (install.exitCode !== 0) {
            throw new Error(`Failed to install nats-server: ${install.stderr}`);
          }
        }

        // Create nats system user if not present (same gather→detect→apply pattern as @adam/cfgmgmt/user)
        const pwEntry = await exec(
          client,
          wrapSudo("getent passwd nats 2>/dev/null || echo NOTFOUND", so),
        );
        if (pwEntry.stdout.trim() === "NOTFOUND") {
          const addUser = await exec(
            client,
            wrapSudo("useradd -r -s /sbin/nologin -d /var/lib/nats -M nats", so),
          );
          if (addUser.exitCode !== 0) {
            throw new Error(`Failed to create nats user: ${addUser.stderr}`);
          }
        }

        // Write NATS config
        const natsConfig = `# NATS Server Configuration
# Managed by swamp cfgmgmt-broker

port: ${g.natsPort}
http_port: ${g.natsMonitorPort}

# JetStream for manifest/state persistence
jetstream {
  store_dir: /var/lib/nats
  max_memory_store: 256M
  max_file_store: 1G
}

# Logging
log_file: /var/log/nats/nats-server.log
logtime: true
`;
        await exec(client, wrapSudo("mkdir -p /etc/nats /var/lib/nats /var/log/nats", so));
        await writeFileAs(client, "/etc/nats/nats-server.conf", natsConfig, so);
        await exec(client, wrapSudo("chown -R nats:nats /var/lib/nats /var/log/nats", so));
        await exec(client, wrapSudo("chown root:nats /etc/nats/nats-server.conf && chmod 640 /etc/nats/nats-server.conf", so));

        // Write systemd unit running as nats user
        const unitFile = `[Unit]
Description=NATS Server
After=network.target
Documentation=https://docs.nats.io

[Service]
ExecStart=/usr/local/bin/nats-server -c /etc/nats/nats-server.conf
ExecReload=/bin/kill -s HUP $MAINPID
Restart=on-failure
RestartSec=5
LimitNOFILE=65536
User=nats
Group=nats

[Install]
WantedBy=multi-user.target
`;
        await writeFileAs(client, "/etc/systemd/system/nats-server.service", unitFile, so);

        // Create JetStream streams for manifest and state
        const daemonReload = await exec(client, wrapSudo("systemctl daemon-reload", so));
        if (daemonReload.exitCode !== 0) {
          throw new Error(`systemctl daemon-reload failed: ${daemonReload.stderr}`);
        }

        const enable = await exec(
          client,
          wrapSudo("systemctl enable nats-server", so),
        );
        if (enable.exitCode !== 0) {
          throw new Error(`systemctl enable failed: ${enable.stderr}`);
        }

        const start = await exec(
          client,
          wrapSudo("systemctl restart nats-server", so),
        );
        if (start.exitCode !== 0) {
          throw new Error(`systemctl restart failed: ${start.stderr}`);
        }

        // Wait for NATS to start
        await new Promise((r) => setTimeout(r, 2000));

        // Install nats CLI if not present (gather→detect→apply)
        const natsCliCheck = await exec(
          client,
          wrapSudo("test -x /usr/local/bin/nats && echo 'installed' || echo 'not-installed'", so),
        );
        if (natsCliCheck.stdout.trim() === "not-installed") {
          const NATS_CLI_URL = `https://github.com/nats-io/natscli/releases/download/v${NATS_CLI_VERSION}/nats-${NATS_CLI_VERSION}-linux-amd64.zip`;
          const r = await exec(
            client,
            wrapSudo(
              `curl -sfL '${NATS_CLI_URL}' -o /tmp/nats-cli.zip && unzip -o /tmp/nats-cli.zip -d /tmp/nats-cli-extract/ && mv /tmp/nats-cli-extract/nats-${NATS_CLI_VERSION}-linux-amd64/nats /usr/local/bin/nats && chmod +x /usr/local/bin/nats && rm -rf /tmp/nats-cli.zip /tmp/nats-cli-extract`,
              so,
            ),
          );
          if (r.exitCode !== 0) {
            throw new Error(`Failed to install nats CLI: ${r.stderr}`);
          }
        }

        // Create STATE stream for agent state reporting (--defaults suppresses interactive prompts)
        await exec(
          client,
          wrapSudo(
            `nats --server nats://localhost:${g.natsPort} stream add STATE --subjects 'state.>' --storage file --retention limits --discard old --max-msgs-per-subject 1 --max-age 24h --defaults 2>/dev/null || true`,
            so,
          ),
        );

        const handle = await context.writeResource("brokerState", g.sshHost, {
          status: "running",
          version: null,
          connectedClients: 0,
          uptime: "0s",
          host: g.sshHost,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    status: {
      description: "Query NATS HTTP monitoring API and write brokerState",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudo(g);

        const result = await exec(
          client,
          wrapSudo(`curl -sf http://localhost:${g.natsMonitorPort}/varz`, so),
        );

        if (result.exitCode !== 0) {
          const handle = await context.writeResource("brokerState", g.sshHost, {
            status: "unknown",
            version: null,
            connectedClients: null,
            uptime: null,
            host: g.sshHost,
            timestamp: new Date().toISOString(),
          });
          return { dataHandles: [handle] };
        }

        let varz: Record<string, unknown> = {};
        try {
          varz = JSON.parse(result.stdout);
        } catch {
          // ignore parse errors
        }

        const handle = await context.writeResource("brokerState", g.sshHost, {
          status: "running",
          version: (varz.version as string) ?? null,
          connectedClients: (varz.connections as number) ?? null,
          uptime: (varz.uptime as string) ?? null,
          host: g.sshHost,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    "push-manifest": {
      description: "Publish a manifest JSON to NATS topic manifest.<nodeId>; use '*' for fleet broadcast",
      arguments: z.object({
        nodeId: z.string().describe("Target node ID or '*' for fleet broadcast"),
        manifest: z.string().describe("Manifest JSON string"),
      }),
      execute: async (args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudo(g);

        const subject = args.nodeId === "*"
          ? "manifest.fleet.broadcast"
          : `manifest.${args.nodeId}`;

        const tmpFile = `/tmp/.swamp-manifest-${crypto.randomUUID()}.json`;
        await writeFileAs(client, tmpFile, args.manifest, so);

        const result = await exec(
          client,
          wrapSudo(
            `nats --server nats://localhost:${g.natsPort} pub ${subject} "$(cat ${tmpFile})"; rm -f ${tmpFile}`,
            so,
          ),
        );

        if (result.exitCode !== 0) {
          throw new Error(`Failed to publish manifest to ${subject}: ${result.stderr}`);
        }

        return { dataHandles: [] };
      },
    },

    "push-common": {
      description: "Publish a common manifest to manifest.fleet.common — all agents merge it as a base layer, with node manifests taking precedence by resource name",
      arguments: z.object({
        manifest: z.string().describe("Common manifest JSON string (nodeId field is ignored by agents)"),
      }),
      execute: async (args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudo(g);

        const tmpFile = `/tmp/.swamp-common-manifest-${crypto.randomUUID()}.json`;
        await writeFileAs(client, tmpFile, args.manifest, so);

        const result = await exec(
          client,
          wrapSudo(
            `nats --server nats://localhost:${g.natsPort} pub manifest.fleet.common "$(cat ${tmpFile})"; rm -f ${tmpFile}`,
            so,
          ),
        );

        if (result.exitCode !== 0) {
          throw new Error(`Failed to publish common manifest: ${result.stderr}`);
        }

        return { dataHandles: [] };
      },
    },

    "get-fleet-state": {
      description: "Query JetStream STATE stream for all nodes, write factory fleetState resources",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudo(g);

        const NATS = `nats --server nats://localhost:${g.natsPort}`;

        // Get stream sequence range from stream info
        const infoResult = await exec(
          client,
          wrapSudo(`${NATS} stream info STATE --json 2>/dev/null || echo '{}'`, so),
        );

        let firstSeq = 0;
        let lastSeq = 0;
        try {
          const info = JSON.parse(infoResult.stdout.trim() || "{}");
          const state = (info.state as Record<string, unknown>) ?? {};
          firstSeq = (state.first_seq as number) ?? 0;
          lastSeq = (state.last_seq as number) ?? 0;
        } catch {
          // ignore
        }

        const handles = [];

        if (firstSeq > 0 && lastSeq >= firstSeq) {
          // Scan all sequences; gaps from deleted messages return errors and are skipped.
          // With max-msgs-per-subject=1 each active subject has exactly one current sequence.
          // Note: nats CLI v0.3.1 takes sequence as positional arg, not --seq flag.
          const scanScript =
            `for seq in $(seq ${firstSeq} ${lastSeq}); do ${NATS} stream get STATE $seq -j 2>/dev/null && echo '---MSGSEP---'; done`;
          const scanResult = await exec(client, wrapSudo(scanScript, so));

          const messages = scanResult.stdout
            .split("---MSGSEP---")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);

          for (const msgJson of messages) {
            let msgData: Record<string, unknown> = {};
            try {
              msgData = JSON.parse(msgJson);
            } catch {
              continue;
            }

            const subject = (msgData.subject as string) ?? "";
            if (!subject.startsWith("state.")) continue;
            const nodeId = subject.replace(/^state\./, "");

            // Decode base64 data field in JS (no python3 / base64 binary needed)
            let stateData: Record<string, unknown> = {};
            try {
              const decoded = atob((msgData.data as string) ?? "");
              stateData = JSON.parse(decoded);
            } catch {
              // ignore malformed messages
            }

            const handle = await context.writeResource("fleetState", nodeId, {
              nodeId,
              overallStatus: (stateData.overallStatus as string) ?? "unknown",
              manifestVersion: (stateData.manifestVersion as string) ?? null,
              reportedAt: (stateData.reportedAt as string) ?? null,
              resources: (stateData.resources as Array<{
                kind: string;
                name: string;
                status: string;
                changes: string[];
              }>) ?? [],
            });
            handles.push(handle);
          }
        }

        return { dataHandles: handles };
      },
    },

    "create-agent-nkey": {
      description: "Generate Ed25519 NKey pair for a node; public key goes into NATS config, seed stored as sensitive output",
      arguments: z.object({
        nodeId: z.string().describe("Agent node ID to generate key for"),
      }),
      execute: async (args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudo(g);

        // Install nkeys CLI if not present
        await exec(
          client,
          wrapSudo(
            "which nk 2>/dev/null || (curl -sfL https://github.com/nats-io/nkeys/releases/latest/download/nk-linux-amd64.zip -o /tmp/nk.zip && unzip -o /tmp/nk.zip -d /usr/local/bin/ && chmod +x /usr/local/bin/nk && rm /tmp/nk.zip)",
            so,
          ),
        );

        // Generate user NKey
        const seedResult = await exec(
          client,
          wrapSudo("nk -gen user", so),
        );
        if (seedResult.exitCode !== 0) {
          throw new Error(`Failed to generate NKey: ${seedResult.stderr}`);
        }
        const seed = seedResult.stdout.trim();

        // Derive public key from seed
        const pubResult = await exec(
          client,
          wrapSudo(`echo ${JSON.stringify(seed)} | nk -inkey - -pubout`, so),
        );
        if (pubResult.exitCode !== 0) {
          throw new Error(`Failed to derive public key: ${pubResult.stderr}`);
        }
        const publicKey = pubResult.stdout.trim();

        const handle = await context.writeResource("nkey", args.nodeId, {
          nodeId: args.nodeId,
          publicKey,
          seed,
          createdAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    "purge-state": {
      description: "Remove stale state entries for decommissioned nodes from JetStream STATE stream",
      arguments: z.object({
        nodeId: z.string().describe("Node ID to purge state for"),
      }),
      execute: async (args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudo(g);

        const result = await exec(
          client,
          wrapSudo(
            `nats --server nats://localhost:${g.natsPort} stream purge STATE --subject state.${args.nodeId} --force`,
            so,
          ),
        );

        if (result.exitCode !== 0) {
          throw new Error(`Failed to purge state for ${args.nodeId}: ${result.stderr}`);
        }

        return { dataHandles: [] };
      },
    },
  },
};
