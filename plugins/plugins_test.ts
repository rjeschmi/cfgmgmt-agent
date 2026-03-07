/**
 * Unit tests for resource plugins using a mock ExecutionContext.
 *
 * Run:  deno test plugins/plugins_test.ts
 */

import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { ExecutionContext, ExecResult } from "./types.ts";
import { assertOk } from "./types.ts";
import { aptPlugin } from "./apt.ts";
import { filePlugin } from "./file.ts";
import { systemdPlugin } from "./systemd.ts";
import { userPlugin } from "./user.ts";
import { directoryPlugin } from "./directory.ts";
import { execPlugin } from "./exec.ts";

// ── Mock ExecutionContext ──────────────────────────────────────────────────

interface MockCall {
  command: string;
}

interface MockFile {
  path: string;
  content: string;
}

/**
 * Creates a mock execution context that records all sh() calls and
 * returns configurable responses. Useful for testing plugins without
 * real system access.
 */
function createMockContext(
  responses: Map<string | RegExp, ExecResult> = new Map(),
): {
  ctx: ExecutionContext;
  calls: MockCall[];
  files: MockFile[];
} {
  const calls: MockCall[] = [];
  const files: MockFile[] = [];

  function findResponse(command: string): ExecResult | undefined {
    for (const [pattern, result] of responses) {
      if (typeof pattern === "string" && command.includes(pattern)) return result;
      if (pattern instanceof RegExp && pattern.test(command)) return result;
    }
    return undefined;
  }

  const ctx: ExecutionContext = {
    async sh(command: string): Promise<ExecResult> {
      calls.push({ command });
      const response = findResponse(command);
      if (response) return response;
      // Default: success with empty output
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async writeFile(path: string, content: string): Promise<void> {
      files.push({ path, content });
    },
  };

  return { ctx, calls, files };
}

const OK: ExecResult = { stdout: "", stderr: "", exitCode: 0 };
const FAIL: ExecResult = { stdout: "", stderr: "command failed", exitCode: 1 };
const NOTFOUND: ExecResult = { stdout: "NOTFOUND\n", stderr: "", exitCode: 0 };

// ── apt plugin ────────────────────────────────────────────────────────────

Deno.test("apt: installs missing package", async () => {
  const { ctx, calls } = createMockContext(
    new Map([
      ["dpkg-query", { stdout: "dpkg-query: no packages found\n", stderr: "", exitCode: 1 }],
      ["apt-get install", OK],
    ]),
  );

  const result = await aptPlugin.handle(ctx, {
    name: "test-apt",
    packages: ["nginx"],
    ensure: "present",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes, ["install nginx"]);
  assertEquals(calls.some((c) => c.command.includes("apt-get install")), true);
});

Deno.test("apt: already installed is compliant", async () => {
  const { ctx, calls } = createMockContext(
    new Map([
      ["dpkg-query", { stdout: "install ok installed 1.18.0\n", stderr: "", exitCode: 0 }],
    ]),
  );

  const result = await aptPlugin.handle(ctx, {
    name: "test-apt",
    packages: ["nginx"],
    ensure: "present",
  });

  assertEquals(result.status, "compliant");
  assertEquals(result.changes, []);
  assertEquals(calls.some((c) => c.command.includes("apt-get install")), false);
});

Deno.test("apt: removes installed package", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["dpkg-query", { stdout: "install ok installed 1.18.0\n", stderr: "", exitCode: 0 }],
      ["apt-get remove", OK],
    ]),
  );

  const result = await aptPlugin.handle(ctx, {
    name: "test-apt",
    packages: ["nginx"],
    ensure: "absent",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes, ["remove nginx"]);
});

Deno.test("apt: install failure reports error", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["dpkg-query", FAIL],
      ["apt-get install", { stdout: "", stderr: "E: Unable to locate package foo", exitCode: 100 }],
    ]),
  );

  const result = await aptPlugin.handle(ctx, {
    name: "test-apt",
    packages: ["foo"],
    ensure: "present",
  });

  assertEquals(result.status, "failed");
  assertStringIncludes(result.error!, "Unable to locate package");
});

// ── file plugin ───────────────────────────────────────────────────────────

Deno.test("file: creates missing file with content", async () => {
  const { ctx, files } = createMockContext(
    new Map([
      ["stat -c", NOTFOUND],
      ["mkdir -p", OK],
    ]),
  );

  const result = await filePlugin.handle(ctx, {
    name: "test-file",
    path: "/etc/myapp/config.toml",
    content: "key = \"value\"\n",
    ensure: "present",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes.includes("create file"), true);
  assertEquals(files.length, 1);
  assertEquals(files[0].path, "/etc/myapp/config.toml");
  assertEquals(files[0].content, "key = \"value\"\n");
});

Deno.test("file: existing file with matching content is compliant", async () => {
  // Pre-compute the SHA-256 of "hello\n"
  const content = "hello\n";
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  const hash = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const { ctx, files } = createMockContext(
    new Map([
      ["stat -c", { stdout: "regular file|root|root|644\n", stderr: "", exitCode: 0 }],
      ["sha256sum", { stdout: `${hash}  /etc/test\n`, stderr: "", exitCode: 0 }],
    ]),
  );

  const result = await filePlugin.handle(ctx, {
    name: "test-file",
    path: "/etc/test",
    content,
    owner: "root",
    group: "root",
    ensure: "present",
  });

  assertEquals(result.status, "compliant");
  assertEquals(files.length, 0); // no writes
});

Deno.test("file: removes file when ensure=absent", async () => {
  const { ctx, calls } = createMockContext(
    new Map([
      ["test -e", OK],
      ["rm -f", OK],
    ]),
  );

  const result = await filePlugin.handle(ctx, {
    name: "test-file",
    path: "/tmp/removeme",
    ensure: "absent",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes, ["remove file"]);
});

Deno.test("file: fixes ownership drift", async () => {
  const content = "data";
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  const hash = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const { ctx, calls } = createMockContext(
    new Map([
      ["stat -c", { stdout: "regular file|root|root|644\n", stderr: "", exitCode: 0 }],
      ["sha256sum", { stdout: `${hash}  /etc/test\n`, stderr: "", exitCode: 0 }],
      ["chown", OK],
    ]),
  );

  const result = await filePlugin.handle(ctx, {
    name: "test-file",
    path: "/etc/test",
    content,
    owner: "nats",
    group: "nats",
    ensure: "present",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes.includes("chown nats:nats"), true);
});

// ── systemd plugin ────────────────────────────────────────────────────────

Deno.test("systemd: starts stopped service", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["systemctl show", { stdout: "LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n", stderr: "", exitCode: 0 }],
      ["systemctl start", OK],
    ]),
  );

  const result = await systemdPlugin.handle(ctx, {
    name: "test-svc",
    service: "myapp",
    ensure: "running",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes, ["start service"]);
});

Deno.test("systemd: running service is compliant", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["systemctl show", { stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n", stderr: "", exitCode: 0 }],
    ]),
  );

  const result = await systemdPlugin.handle(ctx, {
    name: "test-svc",
    service: "myapp",
    ensure: "running",
  });

  assertEquals(result.status, "compliant");
});

Deno.test("systemd: enables disabled service", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["systemctl show", { stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=disabled\n", stderr: "", exitCode: 0 }],
      ["systemctl enable", OK],
    ]),
  );

  const result = await systemdPlugin.handle(ctx, {
    name: "test-svc",
    service: "myapp",
    enabled: true,
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes, ["enable service"]);
});

Deno.test("systemd: writes unit file and daemon-reloads", async () => {
  const unitContent = "[Unit]\nDescription=Test\n[Service]\nExecStart=/bin/true\n";
  const { ctx, files } = createMockContext(
    new Map([
      ["systemctl show", { stdout: "LoadState=not-found\nActiveState=inactive\nUnitFileState=bad\n", stderr: "", exitCode: 0 }],
      // cat returns failure (unit file doesn't exist yet)
      ["cat /etc/systemd/system/myapp.service", FAIL],
      ["systemctl daemon-reload", OK],
    ]),
  );

  const result = await systemdPlugin.handle(ctx, {
    name: "test-svc",
    service: "myapp",
    unitFile: unitContent,
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes.includes("create unit file"), true);
  assertEquals(files.length, 1);
  assertEquals(files[0].path, "/etc/systemd/system/myapp.service");
});

// ── user plugin ───────────────────────────────────────────────────────────

Deno.test("user: creates missing user", async () => {
  const { ctx, calls } = createMockContext(
    new Map([
      ["getent passwd", NOTFOUND],
      ["useradd", OK],
    ]),
  );

  const result = await userPlugin.handle(ctx, {
    name: "test-user",
    username: "myapp",
    ensure: "present",
    system: true,
    shell: "/sbin/nologin",
    home: "/opt/myapp",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes, ["create user"]);
  const useradd = calls.find((c) => c.command.includes("useradd"));
  assertStringIncludes(useradd!.command, "-r");
  assertStringIncludes(useradd!.command, "/sbin/nologin");
  assertStringIncludes(useradd!.command, "/opt/myapp");
});

Deno.test("user: existing user is compliant", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["getent passwd", { stdout: "myapp:x:999:999::/opt/myapp:/sbin/nologin\n", stderr: "", exitCode: 0 }],
    ]),
  );

  const result = await userPlugin.handle(ctx, {
    name: "test-user",
    username: "myapp",
    ensure: "present",
  });

  assertEquals(result.status, "compliant");
});

Deno.test("user: removes user when ensure=absent", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["getent passwd", { stdout: "myapp:x:999:999::/opt/myapp:/sbin/nologin\n", stderr: "", exitCode: 0 }],
      ["userdel", OK],
    ]),
  );

  const result = await userPlugin.handle(ctx, {
    name: "test-user",
    username: "myapp",
    ensure: "absent",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes, ["remove user"]);
});

// ── directory plugin ──────────────────────────────────────────────────────

Deno.test("directory: creates missing directory", async () => {
  const { ctx, calls } = createMockContext(
    new Map([
      ["stat -c", NOTFOUND],
      ["mkdir -p", OK],
      ["chown", OK],
      ["chmod", OK],
    ]),
  );

  const result = await directoryPlugin.handle(ctx, {
    name: "test-dir",
    path: "/var/lib/myapp",
    owner: "myapp",
    group: "myapp",
    mode: "755",
    ensure: "present",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes.includes("create directory"), true);
  assertEquals(result.changes.includes("chown myapp:myapp"), true);
  assertEquals(result.changes.includes("chmod 755"), true);
});

Deno.test("directory: existing directory with correct attrs is compliant", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["stat -c", { stdout: "directory|myapp|myapp|755\n", stderr: "", exitCode: 0 }],
    ]),
  );

  const result = await directoryPlugin.handle(ctx, {
    name: "test-dir",
    path: "/var/lib/myapp",
    owner: "myapp",
    group: "myapp",
    mode: "0755",
    ensure: "present",
  });

  assertEquals(result.status, "compliant");
});

Deno.test("directory: removes directory when ensure=absent", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["stat -c", { stdout: "directory|root|root|755\n", stderr: "", exitCode: 0 }],
      ["rm -rf", OK],
    ]),
  );

  const result = await directoryPlugin.handle(ctx, {
    name: "test-dir",
    path: "/tmp/removeme",
    ensure: "absent",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes, ["remove directory"]);
});

// ── exec plugin ───────────────────────────────────────────────────────────

Deno.test("exec: runs command successfully", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["echo hello", OK],
    ]),
  );

  const result = await execPlugin.handle(ctx, {
    name: "test-exec",
    command: "echo hello",
  });

  assertEquals(result.status, "applied");
  assertEquals(result.changes, ["exec: echo hello"]);
});

Deno.test("exec: skips when onlyIf guard fails", async () => {
  const { ctx, calls } = createMockContext(
    new Map([
      ["test -f /nonexistent", FAIL],
    ]),
  );

  const result = await execPlugin.handle(ctx, {
    name: "test-exec",
    command: "echo should-not-run",
    onlyIf: "test -f /nonexistent",
  });

  assertEquals(result.status, "skipped");
  // The actual command should NOT have been called
  assertEquals(calls.some((c) => c.command.includes("echo should-not-run")), false);
});

Deno.test("exec: skips when notIf guard succeeds", async () => {
  const { ctx, calls } = createMockContext(
    new Map([
      ["test -f /exists", OK],
    ]),
  );

  const result = await execPlugin.handle(ctx, {
    name: "test-exec",
    command: "echo should-not-run",
    notIf: "test -f /exists",
  });

  assertEquals(result.status, "skipped");
});

Deno.test("exec: reports failure with error", async () => {
  const { ctx } = createMockContext(
    new Map([
      ["false", { stdout: "", stderr: "error occurred", exitCode: 1 }],
    ]),
  );

  const result = await execPlugin.handle(ctx, {
    name: "test-exec",
    command: "false",
  });

  assertEquals(result.status, "failed");
  assertStringIncludes(result.error!, "error occurred");
});

// ── assertOk ──────────────────────────────────────────────────────────────

Deno.test("assertOk: does not throw on compliant", () => {
  assertOk({ kind: "test", name: "test", status: "compliant", changes: [] });
});

Deno.test("assertOk: does not throw on applied", () => {
  assertOk({ kind: "test", name: "test", status: "applied", changes: ["change"] });
});

Deno.test("assertOk: throws on failed", () => {
  let threw = false;
  try {
    assertOk({ kind: "apt", name: "nginx", status: "failed", changes: [], error: "not found" });
  } catch (e) {
    threw = true;
    assertStringIncludes((e as Error).message, "apt/nginx");
    assertStringIncludes((e as Error).message, "not found");
  }
  assertEquals(threw, true);
});
