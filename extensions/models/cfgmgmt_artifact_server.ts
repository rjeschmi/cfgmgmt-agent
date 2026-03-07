import { z } from "npm:zod@4";
import {
  exec,
  getConnection,
  wrapSudo,
  writeFileAs,
} from "./adam/cfgmgmt/_lib/ssh.ts";

const GlobalArgsSchema = z.object({
  sshHost: z.string().describe("Artifact server hostname or IP (broker VM)"),
  sshUser: z.string().default("root").describe("SSH username"),
  sshPort: z.number().default(22).describe("SSH port"),
  sshPrivateKey: z.string().optional().meta({ sensitive: true }).describe(
    "SSH private key in PEM format",
  ),
  artifactsDir: z.string().default("/var/lib/cfgmgmt-artifacts").describe(
    "Root directory for stored artifacts",
  ),
  servePort: z.number().default(8080).describe(
    "HTTP port nginx serves artifacts on",
  ),
});

const ArtifactServerStateSchema = z.object({
  status: z.enum(["running", "stopped", "unknown"]),
  host: z.string(),
  port: z.number(),
  artifactsDir: z.string(),
  timestamp: z.string(),
});

const ArtifactListSchema = z.object({
  artifacts: z.array(z.object({
    name: z.string().describe("Artifact name (e.g. cfgmgmt-agent)"),
    version: z.string().describe("Version string"),
    files: z.array(z.string()).describe("Files available for this version"),
    url: z.string().describe("Base URL for this version"),
  })),
  timestamp: z.string(),
});

const KEY_CACHE = "__cfgmgmt_artifact_server_key_cache";
(globalThis as Record<string, unknown>)[KEY_CACHE] =
  (globalThis as Record<string, unknown>)[KEY_CACHE] || new Map<string, string>();

function keyCache(): Map<string, string> {
  return (globalThis as Record<string, unknown>)[KEY_CACHE] as Map<string, string>;
}

function writeTmpKey(keyContent: string): string | undefined {
  if (!keyContent) return undefined;
  const cached = keyCache().get(keyContent);
  if (cached) return cached;
  const path = Deno.makeTempFileSync({ prefix: "swamp-ssh-key-" });
  Deno.writeTextFileSync(path, keyContent, { mode: 0o600 });
  keyCache().set(keyContent, path);
  return path;
}

function connect(g) {
  return getConnection({
    host: g.sshHost,
    port: g.sshPort,
    username: g.sshUser,
    privateKeyPath: g.sshPrivateKey ? writeTmpKey(g.sshPrivateKey) : undefined,
  });
}

const so = { become: true, becomeUser: "root" };

function nginxConfig(g): string {
  return `# cfgmgmt artifact server — managed by swamp
server {
    listen ${g.servePort};
    server_name _;

    root ${g.artifactsDir};
    autoindex on;
    autoindex_exact_size off;
    autoindex_localtime on;

    location / {
        try_files $uri $uri/ =404;
    }
}
`;
}

export const model = {
  type: "@rjeschmi/cfgmgmt-artifact-server",
  version: "2026.03.06.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    serverState: {
      description: "Artifact server status",
      schema: ArtifactServerStateSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    artifactList: {
      description: "Available artifacts and versions",
      schema: ArtifactListSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    deploy: {
      description: "Install nginx, create artifacts directory, configure and start artifact server",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);

        // Install nginx
        for (const pkg of ["nginx", "curl"]) {
          const check = await exec(
            client,
            wrapSudo(`dpkg-query -W -f '\${Status}' ${pkg} 2>/dev/null || echo 'not-installed'`, so),
          );
          if (!check.stdout.includes("install ok installed")) {
            const r = await exec(
              client,
              wrapSudo(`DEBIAN_FRONTEND=noninteractive apt-get install -y ${pkg}`, so),
            );
            if (r.exitCode !== 0) throw new Error(`Failed to install ${pkg}: ${r.stderr}`);
          }
        }

        // Create artifacts directory
        await exec(client, wrapSudo(`mkdir -p ${g.artifactsDir}`, so));
        await exec(client, wrapSudo(`chown www-data:www-data ${g.artifactsDir} || true`, so));
        await exec(client, wrapSudo(`chmod 755 ${g.artifactsDir}`, so));

        // Write nginx site config
        await writeFileAs(
          client,
          "/etc/nginx/sites-available/cfgmgmt-artifacts",
          nginxConfig(g),
          so,
        );

        // Enable site, disable default
        await exec(
          client,
          wrapSudo(
            "ln -sf /etc/nginx/sites-available/cfgmgmt-artifacts /etc/nginx/sites-enabled/cfgmgmt-artifacts && rm -f /etc/nginx/sites-enabled/default",
            so,
          ),
        );

        // Test config and reload
        const test = await exec(client, wrapSudo("nginx -t 2>&1", so));
        if (test.exitCode !== 0) throw new Error(`nginx config test failed: ${test.stdout}`);

        await exec(client, wrapSudo("systemctl enable nginx && systemctl restart nginx", so));

        const handle = await context.writeResource("serverState", "main", {
          status: "running",
          host: g.sshHost,
          port: g.servePort,
          artifactsDir: g.artifactsDir,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    publish: {
      description: "Upload a versioned artifact to the server",
      arguments: z.object({
        localPath: z.string().describe("Local path to the file to upload"),
        artifactName: z.string().describe("Artifact name (e.g. cfgmgmt-agent)"),
        version: z.string().describe("Version string (e.g. 2026.03.06.1)"),
        filename: z.string().optional().describe(
          "Filename on server (defaults to basename of localPath)",
        ),
      }),
      execute: async (args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);

        const filename = args.filename ??
          args.localPath.split("/").at(-1) ??
          "artifact";
        const destDir = `${g.artifactsDir}/${args.artifactName}/${args.version}`;
        const destPath = `${destDir}/${filename}`;
        const tmpPath = `/tmp/.cfgmgmt-artifact-${crypto.randomUUID()}`;

        // SCP to tmp
        const scpArgs = [
          "-o", `ControlPath=/tmp/cfgmgmt-ssh/${g.sshHost}-${g.sshPort}-${g.sshUser}`,
          "-P", String(g.sshPort),
          "-o", "StrictHostKeyChecking=no",
          "-o", "BatchMode=yes",
        ];
        if (g.sshPrivateKey) scpArgs.push("-i", writeTmpKey(g.sshPrivateKey)!);
        scpArgs.push(args.localPath, `${g.sshUser}@${g.sshHost}:${tmpPath}`);

        const scp = new Deno.Command("scp", { args: scpArgs, stdout: "piped", stderr: "piped" });
        const scpOut = await scp.output();
        if (scpOut.code !== 0) {
          throw new Error(`scp failed: ${new TextDecoder().decode(scpOut.stderr)}`);
        }

        // Move into place
        await exec(client, wrapSudo(`mkdir -p ${destDir}`, so));
        await exec(client, wrapSudo(`mv ${tmpPath} ${destPath} && chmod 644 ${destPath}`, so));

        context.logger.info(`Published ${args.artifactName}@${args.version} → ${destPath}`);

        // Return updated list
        const listHandle = await _listArtifacts(client, g, context);
        return { dataHandles: [listHandle] };
      },
    },

    list: {
      description: "List all artifacts and versions available on the server",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);
        const handle = await _listArtifacts(client, g, context);
        return { dataHandles: [handle] };
      },
    },

    status: {
      description: "Check nginx artifact server status",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const g = context.globalArgs;
        const client = await connect(g);

        const r = await exec(
          client,
          wrapSudo("systemctl is-active nginx 2>/dev/null || echo unknown", so),
        );
        const active = r.stdout.trim();
        const status = active === "active" ? "running" : active === "inactive" ? "stopped" : "unknown";

        const handle = await context.writeResource("serverState", "main", {
          status,
          host: g.sshHost,
          port: g.servePort,
          artifactsDir: g.artifactsDir,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};

async function _listArtifacts(client, g, context) {
  // Find all artifact/version/file entries
  const r = await exec(
    client,
    wrapSudo(
      `find ${g.artifactsDir} -mindepth 3 -maxdepth 3 -type f 2>/dev/null || true`,
      so,
    ),
  );

  const baseUrl = `http://${g.sshHost}:${g.servePort}`;
  const artifactMap = new Map<string, Map<string, string[]>>();

  for (const line of r.stdout.split("\n").filter(Boolean)) {
    // e.g. /var/lib/cfgmgmt-artifacts/cfgmgmt-agent/2026.03.06.1/cfgmgmt-agent-linux-amd64
    const rel = line.replace(g.artifactsDir + "/", "");
    const parts = rel.split("/");
    if (parts.length < 3) continue;
    const [name, version, ...fileParts] = parts;
    const file = fileParts.join("/");

    if (!artifactMap.has(name)) artifactMap.set(name, new Map());
    const versions = artifactMap.get(name)!;
    if (!versions.has(version)) versions.set(version, []);
    versions.get(version)!.push(file);
  }

  const artifacts = [];
  for (const [name, versions] of artifactMap) {
    for (const [version, files] of versions) {
      artifacts.push({
        name,
        version,
        files,
        url: `${baseUrl}/${name}/${version}`,
      });
    }
  }

  return context.writeResource("artifactList", "main", {
    artifacts,
    timestamp: new Date().toISOString(),
  });
}
