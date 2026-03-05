import { z } from "npm:zod@4";
import {
  exec,
  getConnection,
  wrapSudo,
  writeFileAs,
} from "./adam/cfgmgmt/_lib/ssh.ts";

const GlobalArgsSchema = z.object({
  nodeHost: z.string().describe("Hostname or IP of the agent VM"),
  nodeUser: z.string().default("root").describe("SSH username"),
  nodePort: z.number().default(22).describe("SSH port"),
  nodeIdentityFile: z.string().optional().meta({ sensitive: true }).describe(
    "Path to SSH private key for agent VM",
  ),
  brokerUrl: z.string().describe(
    "NATS broker URL (e.g. nats://192.168.1.10:4222)",
  ),
  nodeId: z.string().describe("Unique node identifier for NATS subjects"),
  nkeyPath: z.string().default("/etc/cfgmgmt-agent/nkey.seed").describe(
    "Path to NKey seed file on the agent VM",
  ),
  reconcileIntervalSeconds: z.number().default(300).describe(
    "How often the agent reconciles (seconds)",
  ),
  become: z.boolean().default(false).describe(
    "Enable sudo privilege escalation",
  ),
  becomeUser: z.string().default("root").describe("User to become via sudo"),
  becomePassword: z.string().optional().meta({ sensitive: true }).describe(
    "Password for sudo -S",
  ),
});

function sudoOpts(g) {
  return {
    become: g.become,
    becomeUser: g.becomeUser,
    becomePassword: g.becomePassword,
  };
}

function connect(g) {
  return getConnection({
    host: g.nodeHost,
    port: g.nodePort,
    username: g.nodeUser,
    privateKeyPath: g.nodeIdentityFile,
  });
}

const AgentStateSchema = z.object({
  nodeId: z.string().describe("Agent node ID"),
  nodeHost: z.string().describe("Agent VM hostname"),
  version: z.string().nullable().describe("Agent binary version"),
  status: z.enum(["running", "stopped", "failed", "unknown"]).describe(
    "Systemd service status",
  ),
  brokerConnected: z.boolean().describe(
    "Whether the agent is connected to NATS broker",
  ),
  lastReconcileAt: z.string().nullable().describe(
    "ISO 8601 timestamp of last reconciliation",
  ),
  manifestVersion: z.string().nullable().describe(
    "Manifest version currently applied",
  ),
  error: z.string().nullable().describe("Error message if status is failed"),
  timestamp: z.string().describe("ISO 8601 timestamp"),
});

const AGENT_BINARY_URL_PLACEHOLDER =
  "https://github.com/rjeschmi/cfgmgmt-agent/releases/latest/download/cfgmgmt-agent-linux-amd64";
const AGENT_BINARY_PATH = "/usr/local/bin/cfgmgmt-agent";
const AGENT_CONFIG_PATH = "/etc/cfgmgmt-agent/config.json";
const AGENT_STATE_PATH = "/var/lib/cfgmgmt-agent/state.json";
const AGENT_SERVICE = "cfgmgmt-agent";

function agentSystemdUnit(): string {
  return `[Unit]
Description=cfgmgmt-agent - Configuration Management Agent
After=network.target
Documentation=https://github.com/rjeschmi/cfgmgmt-agent

[Service]
ExecStart=${AGENT_BINARY_PATH}
Restart=on-failure
RestartSec=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=cfgmgmt-agent

[Install]
WantedBy=multi-user.target
`;
}

function agentConfig(g): string {
  return JSON.stringify(
    {
      nodeId: g.nodeId,
      brokerUrl: g.brokerUrl,
      nkeySeedPath: g.nkeyPath,
      reconcileIntervalSeconds: g.reconcileIntervalSeconds,
    },
    null,
    2,
  );
}

async function getServiceStatus(client, service, g): Promise<string> {
  const so = sudoOpts(g);
  const r = await exec(
    client,
    wrapSudo(
      `systemctl is-active ${JSON.stringify(service)} 2>/dev/null || echo 'unknown'`,
      so,
    ),
  );
  const active = r.stdout.trim();
  if (active === "active") return "running";
  if (active === "inactive") return "stopped";
  if (active === "failed") return "failed";
  return "unknown";
}

export const model = {
  type: "@rjeschmi/cfgmgmt-agent",
  version: "2026.03.04.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    agentState: {
      description: "Agent service status and reconciliation state",
      schema: AgentStateSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    deploy: {
      description:
        "SCP compiled agent binary, write config, install systemd unit, and start",
      arguments: z.object({
        binaryPath: z.string().optional().describe(
          "Local path to agent binary (omit to download from GitHub releases)",
        ),
        nkeySeed: z.string().optional().meta({ sensitive: true }).describe(
          "NKey seed to write to nkeyPath on the agent (omit if already present)",
        ),
      }),
      execute: async (args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudoOpts(g);

        // Create directories
        await exec(
          client,
          wrapSudo(
            "mkdir -p /etc/cfgmgmt-agent /var/lib/cfgmgmt-agent",
            so,
          ),
        );

        // Deploy binary
        if (args.binaryPath) {
          // SCP local binary to remote
          const tmpPath = `/tmp/.cfgmgmt-agent-${crypto.randomUUID()}`;
          const scpArgs = [
            "-o",
            `ControlPath=/tmp/cfgmgmt-ssh/${g.nodeHost}-${g.nodePort}-${g.nodeUser}`,
            "-P",
            String(g.nodePort),
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "BatchMode=yes",
          ];
          if (g.nodeIdentityFile) scpArgs.push("-i", g.nodeIdentityFile);
          scpArgs.push(args.binaryPath, `${g.nodeUser}@${g.nodeHost}:${tmpPath}`);

          const scp = new Deno.Command("scp", {
            args: scpArgs,
            stdout: "piped",
            stderr: "piped",
          });
          const scpOut = await scp.output();
          if (scpOut.code !== 0) {
            throw new Error(
              `scp binary failed: ${new TextDecoder().decode(scpOut.stderr)}`,
            );
          }

          await exec(
            client,
            wrapSudo(`mv ${tmpPath} ${AGENT_BINARY_PATH} && chmod +x ${AGENT_BINARY_PATH}`, so),
          );
        } else {
          // Download from GitHub releases
          const download = await exec(
            client,
            wrapSudo(
              `curl -sfL ${AGENT_BINARY_URL_PLACEHOLDER} -o ${AGENT_BINARY_PATH} && chmod +x ${AGENT_BINARY_PATH}`,
              so,
            ),
          );
          if (download.exitCode !== 0) {
            throw new Error(`Failed to download agent binary: ${download.stderr}`);
          }
        }

        // Write NKey seed if provided
        if (args.nkeySeed) {
          await writeFileAs(client, g.nkeyPath, args.nkeySeed + "\n", so);
          await exec(
            client,
            wrapSudo(`chmod 600 ${g.nkeyPath}`, so),
          );
        }

        // Write config
        await writeFileAs(client, AGENT_CONFIG_PATH, agentConfig(g), so);
        await exec(
          client,
          wrapSudo(`chmod 600 ${AGENT_CONFIG_PATH}`, so),
        );

        // Install systemd unit
        await writeFileAs(
          client,
          `/etc/systemd/system/${AGENT_SERVICE}.service`,
          agentSystemdUnit(),
          so,
        );

        // Enable and start
        const reload = await exec(client, wrapSudo("systemctl daemon-reload", so));
        if (reload.exitCode !== 0) {
          throw new Error(`systemctl daemon-reload failed: ${reload.stderr}`);
        }

        await exec(client, wrapSudo(`systemctl enable ${AGENT_SERVICE}`, so));

        const start = await exec(
          client,
          wrapSudo(`systemctl restart ${AGENT_SERVICE}`, so),
        );
        if (start.exitCode !== 0) {
          throw new Error(
            `systemctl restart ${AGENT_SERVICE} failed: ${start.stderr}`,
          );
        }

        // Read version
        const ver = await exec(
          client,
          wrapSudo(`${AGENT_BINARY_PATH} --version 2>/dev/null || echo 'unknown'`, so),
        );

        const handle = await context.writeResource("agentState", g.nodeHost, {
          nodeId: g.nodeId,
          nodeHost: g.nodeHost,
          version: ver.stdout.trim() || null,
          status: "running",
          brokerConnected: false,
          lastReconcileAt: null,
          manifestVersion: null,
          error: null,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    "get-state": {
      description:
        "SSH into agent VM and read /var/lib/cfgmgmt-agent/state.json",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudoOpts(g);

        const serviceStatus = await getServiceStatus(client, AGENT_SERVICE, g);

        const stateResult = await exec(
          client,
          wrapSudo(`cat ${AGENT_STATE_PATH} 2>/dev/null || echo '{}'`, so),
        );

        let stateData: Record<string, unknown> = {};
        try {
          stateData = JSON.parse(stateResult.stdout.trim() || "{}");
        } catch {
          // ignore
        }

        const handle = await context.writeResource("agentState", g.nodeHost, {
          nodeId: g.nodeId,
          nodeHost: g.nodeHost,
          version: (stateData.agentVersion as string) ?? null,
          status: serviceStatus as "running" | "stopped" | "failed" | "unknown",
          brokerConnected: (stateData.brokerConnected as boolean) ?? false,
          lastReconcileAt: (stateData.lastReconcileAt as string) ?? null,
          manifestVersion: (stateData.manifestVersion as string) ?? null,
          error: (stateData.error as string) ?? null,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    start: {
      description: "Start the cfgmgmt-agent systemd service",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudoOpts(g);

        const r = await exec(
          client,
          wrapSudo(`systemctl start ${AGENT_SERVICE}`, so),
        );
        if (r.exitCode !== 0) {
          throw new Error(`systemctl start failed: ${r.stderr}`);
        }

        const status = await getServiceStatus(client, AGENT_SERVICE, g);
        const handle = await context.writeResource("agentState", g.nodeHost, {
          nodeId: g.nodeId,
          nodeHost: g.nodeHost,
          version: null,
          status: status as "running" | "stopped" | "failed" | "unknown",
          brokerConnected: false,
          lastReconcileAt: null,
          manifestVersion: null,
          error: null,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    stop: {
      description: "Stop the cfgmgmt-agent systemd service",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudoOpts(g);

        const r = await exec(
          client,
          wrapSudo(`systemctl stop ${AGENT_SERVICE}`, so),
        );
        if (r.exitCode !== 0) {
          throw new Error(`systemctl stop failed: ${r.stderr}`);
        }

        const handle = await context.writeResource("agentState", g.nodeHost, {
          nodeId: g.nodeId,
          nodeHost: g.nodeHost,
          version: null,
          status: "stopped",
          brokerConnected: false,
          lastReconcileAt: null,
          manifestVersion: null,
          error: null,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    restart: {
      description: "Restart the cfgmgmt-agent systemd service",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudoOpts(g);

        const r = await exec(
          client,
          wrapSudo(`systemctl restart ${AGENT_SERVICE}`, so),
        );
        if (r.exitCode !== 0) {
          throw new Error(`systemctl restart failed: ${r.stderr}`);
        }

        await new Promise((res) => setTimeout(res, 1000));
        const status = await getServiceStatus(client, AGENT_SERVICE, g);

        const handle = await context.writeResource("agentState", g.nodeHost, {
          nodeId: g.nodeId,
          nodeHost: g.nodeHost,
          version: null,
          status: status as "running" | "stopped" | "failed" | "unknown",
          brokerConnected: false,
          lastReconcileAt: null,
          manifestVersion: null,
          error: null,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    upgrade: {
      description: "SCP new agent binary to the VM and restart the service",
      arguments: z.object({
        binaryPath: z.string().describe("Local path to new agent binary"),
      }),
      execute: async (args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudoOpts(g);

        const tmpPath = `/tmp/.cfgmgmt-agent-upgrade-${crypto.randomUUID()}`;
        const scpArgs = [
          "-o",
          `ControlPath=/tmp/cfgmgmt-ssh/${g.nodeHost}-${g.nodePort}-${g.nodeUser}`,
          "-P",
          String(g.nodePort),
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          "BatchMode=yes",
        ];
        if (g.nodeIdentityFile) scpArgs.push("-i", g.nodeIdentityFile);
        scpArgs.push(args.binaryPath, `${g.nodeUser}@${g.nodeHost}:${tmpPath}`);

        const scp = new Deno.Command("scp", {
          args: scpArgs,
          stdout: "piped",
          stderr: "piped",
        });
        const scpOut = await scp.output();
        if (scpOut.code !== 0) {
          throw new Error(
            `scp binary failed: ${new TextDecoder().decode(scpOut.stderr)}`,
          );
        }

        await exec(
          client,
          wrapSudo(
            `mv ${tmpPath} ${AGENT_BINARY_PATH} && chmod +x ${AGENT_BINARY_PATH}`,
            so,
          ),
        );

        const restart = await exec(
          client,
          wrapSudo(`systemctl restart ${AGENT_SERVICE}`, so),
        );
        if (restart.exitCode !== 0) {
          throw new Error(`systemctl restart failed: ${restart.stderr}`);
        }

        const ver = await exec(
          client,
          wrapSudo(
            `${AGENT_BINARY_PATH} --version 2>/dev/null || echo 'unknown'`,
            so,
          ),
        );

        const handle = await context.writeResource("agentState", g.nodeHost, {
          nodeId: g.nodeId,
          nodeHost: g.nodeHost,
          version: ver.stdout.trim() || null,
          status: "running",
          brokerConnected: false,
          lastReconcileAt: null,
          manifestVersion: null,
          error: null,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    logs: {
      description: "Fetch recent journalctl logs for cfgmgmt-agent",
      arguments: z.object({
        lines: z.number().default(200).describe("Number of journal lines to fetch"),
      }),
      execute: async (args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const so = sudoOpts(g);

        const r = await exec(
          client,
          wrapSudo(
            `journalctl -u ${AGENT_SERVICE} --no-pager -n ${args.lines}`,
            so,
          ),
        );

        // Write logs as state with the journal output embedded
        const handle = await context.writeResource("agentState", g.nodeHost, {
          nodeId: g.nodeId,
          nodeHost: g.nodeHost,
          version: null,
          status: "unknown",
          brokerConnected: false,
          lastReconcileAt: null,
          manifestVersion: null,
          error: r.exitCode !== 0 ? r.stderr : null,
          timestamp: new Date().toISOString(),
        });

        // Log the output so it appears in swamp output logs
        context.logger.info("=== cfgmgmt-agent journal logs ===\n" + r.stdout);

        return { dataHandles: [handle] };
      },
    },
  },
};
