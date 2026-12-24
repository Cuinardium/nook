import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { GitError, withForgeRepo } from "./forge.ts";
import { createForge, type TestForge } from "./git-fixture.ts";
import type { NookUser } from "./users.ts";

const HTTP = { transport: { protocols: "http" } };

let forge: TestForge;
let servers: Server[] = [];

beforeEach(async () => {
  forge = await createForge("main");
  await forge.remote("config", "http.receivepack", "true");
});

afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  servers = [];
  await forge.cleanup();
});

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A smart-HTTP forge behind basic auth, on top of `git http-backend`. */
function backend(expected: string, onRequest: () => void): RequestListener {
  return (req, res) => {
    onRequest();
    if (req.headers.authorization !== `Basic ${expected}`) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="forge"' });
      res.end(`denied: ${req.headers.authorization}`);
      return;
    }
    const url = new URL(req.url ?? "/", "http://x");
    const cgi = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: dirname(forge.remoteDir),
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        REMOTE_USER: "test",
        ...(req.headers["content-encoding"] && {
          HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]),
        }),
        ...(req.headers["git-protocol"] && {
          GIT_PROTOCOL: String(req.headers["git-protocol"]),
        }),
      },
    });
    req.pipe(cgi.stdin);
    const chunks: Buffer[] = [];
    cgi.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    cgi.stdout.on("end", () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf("\r\n\r\n");
      for (const line of out.subarray(0, split).toString().split("\r\n")) {
        const [name = "", value = ""] = line.split(": ");
        if (name === "Status") {
          res.statusCode = Number.parseInt(value, 10);
        } else {
          res.setHeader(name, value);
        }
      }
      res.end(out.subarray(split + 4));
    });
  };
}

/** Command lines of every process, as any local user could read them. */
function allArgv(): string {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");
}

const onHttp = (origin: string, extra: Partial<NookUser> = {}): NookUser => ({
  ...forge.user,
  repoUrl: `${origin}/remote.git`,
  ...extra,
});

describe("withForgeRepo", () => {
  it("authenticates fetch and push without the token in argv", async () => {
    const argv: string[] = [];
    const origin = await listen(
      backend(forge.basicAuth, () => {
        if (existsSync("/proc/self/cmdline")) {
          argv.push(allArgv());
        }
      }),
    );

    await withForgeRepo(
      onHttp(origin),
      async (repo) => {
        const tip = await repo.fetch();
        assert.equal(await repo.push(tip), true);
      },
      HTTP,
    );

    if (existsSync("/proc/self/cmdline")) {
      assert.ok(argv.some((all) => all.includes("remote-http")));
    }
    for (const all of argv) {
      assert.ok(!all.includes(forge.user.token));
      assert.ok(!all.includes(forge.basicAuth));
    }
  });

  it("uses the fixed username GitHub expects", async () => {
    const auth = Buffer.from(`x-access-token:${forge.user.token}`);
    const origin = await listen(
      backend(auth.toString("base64"), () => undefined),
    );

    await withForgeRepo(
      onHttp(origin, { forge: "github" }),
      (repo) => repo.fetch(),
      HTTP,
    );
  });

  it("fails without prompting or leaking when auth is refused", async () => {
    const origin = await listen(backend("other", () => undefined));

    await assert.rejects(
      withForgeRepo(onHttp(origin), (repo) => repo.fetch(), HTTP),
      (err: Error) =>
        err instanceof GitError &&
        !err.message.includes(forge.user.token) &&
        !err.message.includes(forge.basicAuth),
    );
  });

  it("does not follow a redirect with the credentials", async () => {
    let reached = 0;
    const evil = await listen((_req, res) => {
      reached++;
      res.end();
    });
    const origin = await listen((req, res) => {
      res.writeHead(302, { Location: `${evil}${req.url}` });
      res.end();
    });

    await assert.rejects(
      withForgeRepo(onHttp(origin), (repo) => repo.fetch(), HTTP),
      GitError,
    );
    assert.equal(reached, 0);
  });

  it("only speaks https by default", async () => {
    await assert.rejects(
      withForgeRepo(forge.user, (repo) => repo.fetch()),
      /https/,
    );
  });

  it("refuses to push anything but a fast-forward", async () => {
    await forge.commitRemote("a.journal", "x\n");
    const parent = await forge.remote("rev-parse", "main~1");

    await withForgeRepo(
      forge.user,
      async (repo) => {
        const tip = await repo.fetch();
        assert.equal(await repo.push(parent), false);
        assert.equal(await forge.remote("rev-parse", "main"), tip);
      },
      { transport: { protocols: "file" } },
    );
  });
});
