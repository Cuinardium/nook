import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { withForgeRepo } from "./forge.ts";
import { createForge, type TestForge } from "./git-fixture.ts";
import {
  cloneLedger,
  ledgerModelOutput,
  type LedgerOutcome,
  previewPush,
  pullOnly,
  pushPending,
  pushSummary,
  remoteUalaIds,
} from "./ledger-repo.ts";

const FILES = { transport: { protocols: "file" } };

const tx = (day: string, what: string) =>
  `\n2026-01-${day} ${what}\n    gastos:varios  $10\n    activos:caja\n`;

let forge: TestForge;

beforeEach(async () => {
  // Not "main": the branch must come from the remote, never from a guess.
  forge = await createForge("libro");
});

afterEach(async () => {
  await forge.cleanup();
});

async function clone() {
  await cloneLedger(forge.sandbox, forge.user, FILES);
  await forge.sb("git config user.name nook && git config user.email n@x.org");
}

/** Commits a transaction in the sandbox, in a file of its own by default. */
async function record(what: string, file = "enero.journal") {
  await appendFile(join(forge.ledger, file), tx("10", what));
  await forge.sb(`git add -A && git commit -qm '${what}'`);
}

/** The whole user-visible flow: the card, then the approved call. */
async function approveAndPush(): Promise<LedgerOutcome> {
  const { approval } = await previewPush(forge.sandbox, forge.user, FILES);
  return await pushPending(forge.sandbox, forge.user, approval, FILES);
}

const pull = () => pullOnly(forge.sandbox, forge.user, FILES);
const remoteTip = () => forge.remote("rev-parse", "libro");

describe("cloneLedger", () => {
  it("leaves a clone that works offline", async () => {
    await clone();

    assert.equal(await forge.sb("git remote get-url origin"), forge.user.repoUrl);
    assert.equal(
      await forge.sb("git rev-parse --abbrev-ref @{u}"),
      "origin/libro",
    );
    assert.equal(await forge.sb("git rev-list --count @{u}..HEAD"), "0");
    assert.equal(await forge.sb("git rev-parse HEAD"), await remoteTip());
  });

  it("replaces whatever was there", async () => {
    await clone();
    await record("viejo");
    await cloneLedger(forge.sandbox, forge.user, FILES);

    assert.equal(await forge.sb("git rev-parse HEAD"), await remoteTip());
  });

  it("fails on an empty remote", async () => {
    const empty = await createForge("libro", { empty: true });
    try {
      await assert.rejects(
        cloneLedger(empty.sandbox, empty.user, FILES),
        /vacío/,
      );
    } finally {
      await empty.cleanup();
    }
  });
});

describe("pushPending", () => {
  it("pushes the approved commits and moves the tracking ref", async () => {
    await clone();
    await record("Café");

    const out = await approveAndPush();

    const head = await forge.sb("git rev-parse HEAD");
    assert.equal(out.status, "pushed");
    assert.ok(out.status === "pushed" && head.startsWith(out.sha));
    assert.equal(await remoteTip(), head);
    assert.equal(await forge.sb("git rev-list --count @{u}..HEAD"), "0");
    assert.equal((await approveAndPush()).status, "clean");
  });

  it("rebases onto a remote that moved before the card", async () => {
    await clone();
    await record("Café");
    await forge.commitRemote("otro.journal", tx("11", "Remoto"));

    assert.equal((await approveAndPush()).status, "pushed");
    assert.equal(
      await forge.remote("log", "--format=%s", "-2", "libro"),
      "Café\notro.journal",
    );
  });

  it("asks again when the remote moves after the card", async () => {
    await clone();
    await record("Café");
    const { approval } = await previewPush(forge.sandbox, forge.user, FILES);
    await forge.commitRemote("otro.journal", tx("11", "Remoto"));
    const before = await remoteTip();

    const out = await pushPending(forge.sandbox, forge.user, approval, FILES);

    assert.match(out.status === "blocked" ? out.reason : "", /remoto cambió/);
    assert.equal(await remoteTip(), before);
    assert.equal((await approveAndPush()).status, "pushed");
  });

  it("asks again when the remote moves between the fetch and the push", async () => {
    await clone();
    await record("Café");
    const { approval } = await previewPush(forge.sandbox, forge.user, FILES);
    // The bundle leaves the sandbox after the fetch and before the push.
    forge.onRead = () => forge.commitRemote("otro.journal", tx("11", "Remoto"));

    const out = await pushPending(forge.sandbox, forge.user, approval, FILES);

    assert.match(out.status === "blocked" ? out.reason : "", /remoto cambió/);
  });

  it("does not bring back commits the remote dropped after the card", async () => {
    await forge.commitRemote("secreto.txt", "x\n");
    await clone();
    await record("Café");
    const { approval } = await previewPush(forge.sandbox, forge.user, FILES);
    await forge.remote("update-ref", "refs/heads/libro", "libro~1");
    const before = await remoteTip();

    const out = await pushPending(forge.sandbox, forge.user, approval, FILES);

    assert.equal(out.status, "blocked");
    assert.equal(await remoteTip(), before);
  });

  it("blocks on staged changes", async () => {
    await clone();
    await record("Café");
    await appendFile(join(forge.ledger, "main.journal"), "; sucio\n");
    await forge.sb("git add -A");
    assert.equal((await approveAndPush()).status, "blocked");
    assert.equal((await pull()).status, "blocked");
  });

  it("reports price caches that clash with the remote", async () => {
    await forge.commitRemote("precios/dolares.journal", "P viejo\n");
    await clone();
    await writeFile(join(forge.ledger, "precios/dolares.journal"), "P local\n");
    await forge.commitRemote("precios/dolares.journal", "P remoto\n");

    const out = await pull();

    assert.deepEqual(out.status === "blocked" && out.files, [
      "precios/dolares.journal",
    ]);
    assert.equal((await pull()).status, "blocked");
  });

  it("leaves a conflict mid-rebase, then pushes once it is resolved", async () => {
    await clone();
    await record("Local", "main.journal");
    await forge.commitRemote("main.journal", tx("11", "Remoto"));

    const out = await approveAndPush();

    assert.equal(out.status, "conflict");
    assert.deepEqual(out.status === "conflict" && out.files, ["main.journal"]);
    assert.ok(existsSync(join(forge.ledger, ".git/rebase-merge")));

    await forge.sb(
      "sed -i '/^[<=>]\\{7\\}/d' main.journal && git add -A && GIT_EDITOR=true git rebase --continue",
    );
    assert.equal((await approveAndPush()).status, "pushed");
  });

  it("blocks on a dirty worktree but ignores price caches", async () => {
    await clone();
    await record("Café");
    await forge.sb("mkdir -p precios && echo x > precios/dolares.journal");
    assert.equal((await approveAndPush()).status, "pushed");

    await record("Pan");
    await appendFile(join(forge.ledger, "main.journal"), "; sucio\n");
    const out = await approveAndPush();
    assert.equal(out.status, "blocked");
    assert.match(out.status === "blocked" ? out.files.join() : "", /main/);
  });

  it("rebases around a tracked price cache with local changes", async () => {
    await forge.commitRemote("precios/dolares.journal", "P viejo\n");
    await clone();
    await record("Café");
    await writeFile(join(forge.ledger, "precios/dolares.journal"), "P nuevo\n");
    await forge.commitRemote("otro.journal", tx("11", "Remoto"));

    assert.equal((await approveAndPush()).status, "pushed");
    assert.equal(await forge.sb("cat precios/dolares.journal"), "P nuevo");
  });

  it("refuses commits made after the card", async () => {
    await clone();
    await record("Café");
    const before = await remoteTip();
    const { approval } = await previewPush(forge.sandbox, forge.user, FILES);
    await record("Colado");

    const out = await pushPending(forge.sandbox, forge.user, approval, FILES);

    assert.equal(out.status, "blocked");
    assert.equal(await remoteTip(), before);
  });

  it("never pushes without an approved commit", async () => {
    await clone();
    await record("Café");
    const before = await remoteTip();

    const out = await pushPending(forge.sandbox, forge.user, null, FILES);

    assert.equal(out.status, "blocked");
    assert.equal(await remoteTip(), before);
  });

  it("refuses merges and other branches", async () => {
    await clone();
    await forge.sb(
      "git checkout -qb lado && git commit -q --allow-empty -m a && git checkout -q libro && git commit -q --allow-empty -m b && git merge -q --no-edit lado",
    );
    const merge = await approveAndPush();
    assert.match(merge.status === "blocked" ? merge.reason : "", /merge/);

    await forge.sb("git checkout -q lado");
    const branch = await approveAndPush();
    assert.match(branch.status === "blocked" ? branch.reason : "", /lado/);
  });

  it("keeps the commits local when the forge is unreachable", async () => {
    await clone();
    await record("Café");
    const { approval } = await previewPush(forge.sandbox, forge.user, FILES);
    await rm(forge.remoteDir, { recursive: true });

    const out = await pushPending(forge.sandbox, forge.user, approval, FILES);

    assert.equal(out.status, "push_failed");
    assert.equal(await forge.sb("git log -1 --format=%s"), "Café");
  });
});

describe("a hostile sandbox", () => {
  it("cannot swap the commits between the card and the push", async () => {
    await clone();
    await record("Café");
    await forge.commitRemote("otro.journal", tx("11", "Remoto"));
    const { approval } = await previewPush(forge.sandbox, forge.user, FILES);
    const before = await remoteTip();
    await forge.sb(
      "sed -i 's/\\$10/$99/' enero.journal && git commit -qa --amend --no-edit",
    );

    const out = await pushPending(forge.sandbox, forge.user, approval, FILES);

    assert.equal(out.status, "blocked");
    assert.equal(await remoteTip(), before);
  });

  it("cannot make the runtime unpack something huge", async () => {
    await clone();
    await forge.sb(
      "head -c 80000000 /dev/zero > z.journal && git add -A && git commit -qm z",
    );
    const { approval, summary } = await previewPush(
      forge.sandbox,
      forge.user,
      FILES,
    );
    assert.equal(approval, null);
    assert.match(summary, /No pude leer/);
  });

  it("cannot make the runtime walk a tree bomb", async () => {
    await clone();
    await forge.sb(`
      t=$(git mktree </dev/null); b=$(echo x | git hash-object -w --stdin)
      t=$(for i in 0 1 2 3 4 5 6 7 8 9; do printf '100644 blob %s\\t%s.journal\\n' $b $i; done | git mktree)
      for level in 1 2 3 4 5 6 7 8; do
        t=$(for i in 0 1 2 3 4 5 6 7 8 9; do printf '040000 tree %s\\td%s\\n' $t $i; done | git mktree)
      done
      git update-ref refs/heads/libro $(git commit-tree -p HEAD -m x $t)
    `);
    await forge.sb("git bundle create -q --version=2 ../b.bundle libro ^origin/libro");
    const bundle = await readFile(join(forge.root, "b.bundle"));
    assert.ok(bundle.byteLength < 5000);
    await assert.rejects(
      withForgeRepo(
        forge.user,
        async (repo) => {
          await repo.fetch();
          await repo.importBundle(bundle);
        },
        FILES,
      ),
      /MAXBUFFER/,
    );
  });

  it("gains nothing from hooks, helpers or URL rewrites", async () => {
    await clone();
    await record("Café");
    const mark = join(forge.root, "ejecutado");
    for (const hook of ["pre-push", "pre-rebase", "post-rewrite"]) {
      const path = join(forge.ledger, ".git/hooks", hook);
      await writeFile(path, `#!/bin/sh\necho x >> ${mark}\n`);
      await chmod(path, 0o755);
    }
    await forge.sb(
      `git config credential.helper '!f() { echo x >> ${mark}; }; f' && git config core.fsmonitor '${mark}'`,
    );
    await forge.commitRemote("otro.journal", tx("11", "Remoto"));

    assert.equal((await approveAndPush()).status, "pushed");
    assert.ok(!existsSync(mark));
  });

  it("is refused when origin or insteadOf point elsewhere", async () => {
    await clone();
    await record("Café");
    const before = await remoteTip();
    const url = forge.user.repoUrl;

    for (const [tamper, undo] of [
      [
        "git remote set-url origin https://evil.example/x",
        `git remote set-url origin ${url}`,
      ],
      [
        "git remote set-url --push origin https://evil.example/x",
        "git config --unset remote.origin.pushurl",
      ],
      [
        `git config url.https://evil.example/.insteadOf ${url}`,
        "git config --remove-section url.https://evil.example/",
      ],
    ] as const) {
      await forge.sb(tamper);
      const out = await approveAndPush();
      assert.equal(out.status, "blocked", tamper);
      assert.match(out.status === "blocked" ? out.reason : "", /evil/);
      assert.equal((await pull()).status, "blocked", tamper);
      await forge.sb(undo);
    }
    assert.equal(await remoteTip(), before);
  });

  it("cannot rewrite history or feed a broken bundle", async () => {
    await clone();
    await record("Café");
    const { approval } = await previewPush(forge.sandbox, forge.user, FILES);
    const before = await remoteTip();
    const good = forge.onContent;

    for (const forged of [
      () => Buffer.from("basura"),
      () => Buffer.alloc(21 * 1024 * 1024),
      (real: Buffer) => real.subarray(0, real.length - 30),
      (real: Buffer) =>
        Buffer.from(
          real.toString("latin1").replace("refs/heads/libro", "refs/heads/otra1"),
          "latin1",
        ),
    ]) {
      forge.onContent = forged;
      const out = await pushPending(forge.sandbox, forge.user, approval, FILES);
      assert.equal(out.status, "push_failed");
    }
    assert.equal(await remoteTip(), before);
    forge.onContent = good;
  });
});

describe("pullOnly", () => {
  it("brings remote changes and keeps local commits unpushed", async () => {
    await clone();
    assert.equal((await pull()).status, "clean");
    await record("Local");
    await forge.commitRemote("otro.journal", tx("11", "Remoto"));
    const before = await remoteTip();

    const out = await pull();

    assert.equal(out.status, "pulled");
    assert.ok(existsSync(join(forge.ledger, "otro.journal")));
    assert.equal(await forge.sb("git rev-list --count @{u}..HEAD"), "1");
    assert.equal(await remoteTip(), before);
  });

  it("reports a conflict, and again until it is resolved", async () => {
    await clone();
    await record("Local", "main.journal");
    await forge.commitRemote("main.journal", tx("11", "Remoto"));

    assert.equal((await pull()).status, "conflict");
    assert.equal((await pull()).status, "conflict");
  });

  it("follows a remote whose history was rewritten", async () => {
    await forge.commitRemote("otro.journal", tx("11", "Remoto"));
    await clone();
    await forge.remote("update-ref", "refs/heads/libro", "libro~1");
    await forge.commitRemote("nuevo.journal", tx("12", "Nuevo"));

    assert.equal((await pull()).status, "pulled");
    assert.equal(await forge.sb("git rev-parse HEAD"), await remoteTip());
  });

  it("blocks on dirt and leaves the repo alone when the fetch fails", async () => {
    await clone();
    const head = await forge.sb("git rev-parse HEAD");
    await appendFile(join(forge.ledger, "main.journal"), "; sucio\n");
    assert.equal((await pull()).status, "blocked");

    await forge.sb("git checkout -q .");
    await rm(forge.remoteDir, { recursive: true });
    assert.equal((await pull()).status, "pull_failed");
    assert.equal(await forge.sb("git rev-parse HEAD"), head);
  });
});

describe("previewPush", () => {
  it("summarizes the commits", async () => {
    await clone();
    await record("Café");
    await record("Pan");

    const { approval, summary } = await previewPush(
      forge.sandbox,
      forge.user,
      FILES,
    );

    assert.deepEqual(approval, {
      sha: await forge.sb("git rev-parse HEAD"),
      base: await remoteTip(),
    });
    assert.equal(
      summary,
      "2 commits, 2 transacciones nuevas\n\n• Café\n• Pan\n\nenero.journal (+8 -0)",
    );
  });

  it("counts through a .gitattributes that hides journals", async () => {
    await clone();
    await writeFile(join(forge.ledger, ".gitattributes"), "*.journal binary\n");
    await record("Café");

    const { summary } = await previewPush(forge.sandbox, forge.user, FILES);

    assert.match(summary, /1 transacción nueva/);
    assert.match(summary, /enero\.journal \(\+4 -0\)/);
  });

  it("shows what happens to existing lines", async () => {
    await forge.commitRemote("viejo.journal", tx("09", "Alquiler"));
    await clone();
    await forge.sb(
      "sed -i 's/\\$10/$999999/' viejo.journal && git rm -q main.journal && for i in 1 2 3 4 5 6 7 8 9; do echo x > a$i.txt; done && git add -A && git commit -qm x",
    );

    const { summary } = await previewPush(forge.sandbox, forge.user, FILES);

    assert.match(summary, /main\.journal \(\+0 -1\)/);
    assert.match(summary, /^- +gastos:varios +\$10$/m);
    assert.match(summary, /^\+ +gastos:varios +\$999999$/m);
  });

  it("survives parallel calls with the remote ahead", async () => {
    await clone();
    await record("Café");
    await forge.commitRemote("otro.journal", tx("11", "Remoto"));
    const previews = await Promise.all(
      [1, 2, 3].map(() => previewPush(forge.sandbox, forge.user, FILES)),
    );
    const sha = await forge.sb("git rev-parse HEAD");
    assert.deepEqual(
      previews.map(({ approval }) => approval?.sha),
      [sha, sha, sha],
    );
  });

  it("says why there is nothing to approve", async () => {
    await clone();
    const { approval, summary } = await previewPush(
      forge.sandbox,
      forge.user,
      FILES,
    );
    assert.equal(approval, null);
    assert.match(summary, /ya está sincronizado/);
  });

  it("stays short and strips control characters", () => {
    const summary = pushSummary({
      commits: Array.from({ length: 50 }, () => ({
        sha: "a",
        subject: `\u202Eabc\u0007${"x".repeat(500)}`,
      })),
      files: Array.from({ length: 50 }, () => ({
        path: "y".repeat(500),
        added: "1",
        removed: "2",
      })),
      addedTransactions: 0,
      removedTransactions: 3,
      rewrittenLines: Array.from({ length: 50 }, () => `-${"z".repeat(500)}`),
    });

    assert.ok(summary.length < 3000);
    assert.ok(!summary.includes("\u202E") && !summary.includes("\u0007"));
    assert.match(summary, /… y 42 más/);
    assert.match(summary, /3 transacciones quitadas o cambiadas/);
  });
});

describe("remoteUalaIds", () => {
  it("reads the tags at the remote tip only", async () => {
    await clone();
    await forge.commitRemote(
      "2026/enero.journal",
      "2026-01-01 a  ; uala-id: abc-1, otro: x\n    ; uala-id:key|2026-01-01|10.5\n    ; no-uala-id: no\n",
    );
    await forge.commitRemote("notas.txt", "; uala-id: txt\n");
    await record("x");
    await forge.sb("echo '; uala-id: local' >> main.journal");

    assert.deepEqual(
      await remoteUalaIds(forge.user, FILES),
      new Set(["abc-1", "key|2026-01-01|10.5"]),
    );
  });

  it("fails when HEAD points at a missing branch", async () => {
    await forge.remote("symbolic-ref", "HEAD", "refs/heads/falta");
    await assert.rejects(remoteUalaIds(forge.user, FILES), /rama por defecto/);
  });

  it("is empty for a remote without tags or commits", async () => {
    assert.equal((await remoteUalaIds(forge.user, FILES)).size, 0);
    const empty = await createForge("libro", { empty: true });
    try {
      assert.equal((await remoteUalaIds(empty.user, FILES)).size, 0);
    } finally {
      await empty.cleanup();
    }
  });
});

describe("the token", () => {
  it("never reaches the sandbox, and no temp repo is left behind", async () => {
    // Its own temp directory: other test files run in parallel.
    const runtimeTmp = join(forge.base, "runtime");
    await mkdir(runtimeTmp);
    const inherited = process.env.TMPDIR;
    process.env.TMPDIR = runtimeTmp;
    await clone();
    await record("Café");
    await approveAndPush();
    await pull();
    if (inherited === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = inherited;
    }

    const seen = [
      ...forge.commands,
      ...forge.written.map((bytes) => bytes.toString("latin1")),
      ...readdirSync(forge.root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) =>
          readFileSync(join(entry.parentPath, entry.name), "latin1"),
        ),
    ].join("\n");
    assert.ok(forge.commands.length > 0 && forge.written.length > 0);
    assert.ok(!seen.includes(forge.user.token));
    assert.ok(!seen.includes(forge.basicAuth));
    assert.deepEqual(readdirSync(join(forge.root, "tmp")), []);
    assert.deepEqual(readdirSync(runtimeTmp), []);
  });
});

describe("ledgerModelOutput", () => {
  it("keeps successes as structured JSON", () => {
    for (const outcome of [
      { status: "pushed", sha: "abc123" },
      { status: "pulled", sha: "abc123" },
      { status: "clean", reason: "nada pendiente" },
    ] as const) {
      assert.deepEqual(ledgerModelOutput(outcome), {
        type: "json",
        value: outcome,
      });
    }
  });

  it("flags failures as error results with the outcome and a next step", () => {
    const outcomes: LedgerOutcome[] = [
      { status: "conflict", files: ["2026.journal"], detail: "rebase" },
      { status: "push_failed", sha: "abc123", detail: "auth" },
      { status: "pull_failed", detail: "network" },
      { status: "blocked", reason: "worktree sucio", files: ["2026.journal"] },
    ];

    for (const outcome of outcomes) {
      const out = ledgerModelOutput(outcome);
      assert.equal(out.type, "error-text");
      const value = out.value as string;
      assert.ok(value.startsWith(JSON.stringify(outcome)));
      assert.match(value, /Próximo paso: /);
    }
  });
});
