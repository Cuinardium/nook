import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "nook-db-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const modeOf = (path: string) => statSync(path).mode & 0o777;
const dbUrl = JSON.stringify(new URL("./db.ts", import.meta.url).href);

/** The handle is a per-process singleton, so each case runs in a child. */
function run(path: string, body: string): { stdout: string; stderr: string } {
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import fs, { statSync } from "node:fs";
       import { syncBuiltinESMExports } from "node:module";
       process.umask(0);
       const path = process.env.NOOK_DB_PATH;
       const { openNookDb } = await import(${dbUrl});
       ${body}`,
    ],
    { env: { ...process.env, NOOK_DB_PATH: path }, encoding: "utf8" },
  );
  assert.equal(child.status, 0, child.stderr);
  return child;
}

describe("nook.db permissions", () => {
  it("does not create the file at import time", () => {
    const path = join(dir, "import.db");
    run(path, "");
    assert.equal(existsSync(path), false);
  });

  it("creates the file 0600 without relying on chmod", () => {
    const path = join(dir, "new.db");
    // With chmod disabled, only the creation mode can make it private.
    run(
      path,
      `fs.chmodSync = () => { throw new Error("unexpected chmod"); };
       syncBuiltinESMExports();
       openNookDb().exec("CREATE TABLE t (x)");`,
    );
    assert.equal(modeOf(path), 0o600);
  });

  it("restricts an existing file and leftover journal files", () => {
    const path = join(dir, "old.db");
    const files = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`];
    for (const file of files) {
      writeFileSync(file, "");
      chmodSync(file, 0o644);
    }
    run(path, "openNookDb();");
    for (const file of files) {
      if (existsSync(file)) {
        assert.equal(modeOf(file), 0o600, file);
      }
    }
  });

  it("keeps live journal files as private as the database", () => {
    for (const [mode, suffixes] of [
      ["WAL", ["-wal", "-shm"]],
      ["DELETE", ["-journal"]],
    ] as const) {
      const { stdout } = run(
        join(dir, `${mode}.db`),
        `const db = openNookDb();
         db.exec("PRAGMA journal_mode = ${mode}; CREATE TABLE t (x); BEGIN IMMEDIATE; INSERT INTO t VALUES (1)");
         console.log(JSON.stringify(${JSON.stringify(suffixes)}.map((s) => statSync(path + s).mode & 0o777)));`,
      );
      assert.deepEqual(
        JSON.parse(stdout),
        suffixes.map(() => 0o600),
      );
    }
  });

  it("warns and keeps working when chmod is not permitted", () => {
    const path = join(dir, "foreign.db");
    writeFileSync(path, "");
    chmodSync(path, 0o644);
    const { stderr } = run(
      path,
      `fs.chmodSync = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
       syncBuiltinESMExports();
       openNookDb().exec("CREATE TABLE t (x)");`,
    );
    assert.match(stderr, /db\.chmod_failed/);
  });
});
