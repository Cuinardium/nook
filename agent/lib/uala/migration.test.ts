import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "nook-uala-migration-"));
process.env.NOOK_DB_PATH = join(dir, "nook.db");
after(() => rmSync(dir, { recursive: true, force: true }));

const { openNookDb } = await import("../db.ts");

// The outbox as first deployed, before deliveries were tracked. Production has
// these tables with data: do not update this copy when the schema changes.
openNookDb().exec(`
  CREATE TABLE uala_movements (
    principal_id TEXT NOT NULL,
    source       TEXT NOT NULL,
    key          TEXT NOT NULL,
    uala_id      TEXT,
    status       TEXT NOT NULL CHECK (status IN
                   ('baseline', 'detected', 'sent', 'recorded', 'discarded')),
    payload      TEXT,
    detected_at  TEXT NOT NULL,
    sent_at      TEXT,
    session_id   TEXT,
    attempts     INTEGER NOT NULL DEFAULT 0,
    settled_at   TEXT,
    PRIMARY KEY (principal_id, source, key),
    UNIQUE (principal_id, uala_id)
  );
  CREATE TABLE uala_sync_state (
    principal_id    TEXT NOT NULL,
    source          TEXT NOT NULL,
    initialized_at  TEXT NOT NULL,
    last_polled_at  TEXT NOT NULL,
    last_error      TEXT,
    history_floor   INTEGER,
    PRIMARY KEY (principal_id, source)
  );
  INSERT INTO uala_sync_state VALUES
    ('ana', 'checking:ARS', '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z',
     NULL, 5);
  INSERT INTO uala_movements VALUES
    ('ana', 'checking:ARS', 'k1', 'm1', 'sent',
     '{"date":"2026-12-20","amount":"10","currency":"ARS","title":"Cafe"}',
     '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z', 's1', 1, NULL),
    ('ana', 'checking:ARS', 'k0', NULL, 'baseline', NULL,
     '2026-12-01T00:00:00Z', NULL, NULL, 0, '2026-12-01T00:00:00Z');
`);

it("upgrades the deployed outbox in place, more than once", async () => {
  for (const start of ["first", "second"]) {
    const store = (await import(
      `./movement-store.ts?${start}`
    )) as typeof import("./movement-store.ts");
    const [sent, ...rest] = store.listUnsettled("ana");
    assert.deepEqual(rest, []);
    assert.equal(sent?.ualaId, "m1");
    assert.equal(sent?.sessionId, "s1");
    assert.equal(sent?.attempts, 1);
    assert.equal(sent?.failures, 0);
    assert.equal(sent?.retryAt, null);
    assert.equal(store.getSyncState("ana", "checking:ARS")?.historyFloor, 5);
    assert.equal(store.getSyncState("ana", "checking:ARS")?.failingSince, null);
    // Its session was wiped by the deploy, so it can be sent again.
    assert.equal(
      store.listDeliverable("ana", { limit: 5, currentSessionId: null }).length,
      1,
    );
  }
});
