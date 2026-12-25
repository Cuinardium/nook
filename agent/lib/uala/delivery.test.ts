import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it, mock } from "node:test";
import type { SessionStreamEvent } from "eve/client";
import { emptySessionView, foldEvents, type SessionView } from "eve/events";
import type { NookUser } from "../users.ts";
import type { SyncDeps } from "./delivery.ts";
import type { UalaMovement } from "./contracts.ts";

const dir = mkdtempSync(join(tmpdir(), "nook-uala-delivery-"));
process.env.NOOK_DB_PATH = join(dir, "nook.db");
process.env.NOOK_TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");

const { syncUsers } = await import("./delivery.ts");
const connections = await import("./connection-store.ts");
const store = await import("./movement-store.ts");
const state = await import("./session-state.ts");
const { purgeUalaData } = await import("./purge.ts");
const discard = await import("../../tools/uala_discard.ts");
const { sessionOwner } = await import("../owner.ts");
const { addUser } = await import("../users.ts");
const { telegramAuthForUser } = await import("../caller.ts");

after(() => rmSync(dir, { recursive: true, force: true }));

const HOUR = 60 * 60 * 1000;

function user(principalId: string, telegramUserId: string): NookUser {
  return {
    principalId,
    telegramUserId,
    repoUrl: "https://git.example.org/x/ledger",
    forge: "gitea",
    forgeUsername: "x",
    token: "t0ken",
  };
}
const ana = user("ana", "1");
const leo = user("leo", "2");

function movement(ualaId: string, fields: Partial<UalaMovement> = {}) {
  return {
    source: "checking:ARS",
    key: ualaId,
    ualaId,
    date: "2026-12-20",
    amount: "4500.10",
    currency: "ARS",
    direction: "DEBIT",
    state: "PROCESSED",
    type: null,
    title: `Comercio ${ualaId}`,
    detail: null,
    ...fields,
  } satisfies UalaMovement;
}

function connect(principalId: string): void {
  connections.saveConnection({
    principalId,
    clientId: "c",
    redirectUri: "http://localhost/cb",
    accessToken: "a",
    refreshToken: "r",
    scope: "accounts:read",
    expiresAt: Date.now() + HOUR,
  });
}

function detect(principalId: string, ...ualaIds: string[]): void {
  store.recordPoll(principalId, "checking:ARS", []);
  store.recordPoll(
    principalId,
    "checking:ARS",
    ualaIds.map((id) => movement(id)),
  );
}

/** Session streams as eve records them, one event per line. */
class FakeSession {
  readonly events: SessionStreamEvent[] = [];
  readonly id: string;

  constructor(id: string) {
    this.id = id;
    this.add("session.started", {});
  }

  add(type: string, data: unknown): this {
    const position = { line: this.events.length, index: 0 };
    this.events.push({
      type,
      data,
      meta: { position, at: new Date().toISOString(), endOfLine: true },
    } as SessionStreamEvent);
    return this;
  }

  get view(): SessionView {
    return foldEvents(emptySessionView(), this.events);
  }

  startTurn(turnId: string, deliveryId: string): this {
    this.add("delivery.admitted", {
      deliveryId,
      source: { channel: "telegram", scheduleId: "uala-sync" },
    });
    this.add("turn.started", { turnId, cause: { deliveryId }, follows: null });
    return this.add("delivery.consumed", { deliveryId, turnId, parts: [] });
  }

  ask(turnId: string, interactionId = "i1"): this {
    return this.add("interaction.opened", {
      interactionId,
      subject: { turnId },
      request: { kind: "approval", prompt: "¿Pusheo?" },
    });
  }

  endTurn(turnId: string, outcome: string): this {
    return this.add("turn.settled", { turnId, outcome });
  }

  /** What the hook does on session and turn starts. */
  record(principalId: string): this {
    state.recordSession(principalId, this.id, this.view);
    return this;
  }
}

/** The outside world: eve, Telegram and the ledger remote. */
class World {
  now = new Date();
  sent: Array<{ user: string; prompt: string; key: string }> = [];
  notices: Array<{ user: string; text: string }> = [];
  sessions = new Map<string, FakeSession>();
  remote: Set<string> | Error = new Set();
  remoteReads = 0;
  sessionId = "s1";
  overrides: Partial<SyncDeps> = {};

  open(id: string): FakeSession {
    const session = new FakeSession(id);
    this.sessions.set(id, session);
    return session;
  }

  async run(...users: NookUser[]): Promise<void> {
    const world = this;
    await syncUsers(users.length > 0 ? users : [ana], {
      now: () => this.now,
      poll: async (principalId) => ({
        principalId,
        sources: [],
        newTransactions: [],
      }),
      send: async ({ principalId }, prompt, key) => {
        this.sent.push({ user: principalId, prompt, key });
        return {
          sessionId: this.sessionId,
          deliveryId: `d${this.sent.length}`,
        };
      },
      notify: async ({ principalId }, text) => {
        this.notices.push({ user: principalId, text });
      },
      async *readSession(sessionId, startIndex) {
        const session = world.sessions.get(sessionId);
        if (!session) {
          // What eve does for a wiped session.
          throw Object.assign(new Error("no existe"), {
            name: "WorkflowRunNotFoundError",
          });
        }
        yield* session.events.slice(startIndex);
      },
      remoteUalaIds: async () => {
        this.remoteReads += 1;
        if (this.remote instanceof Error) {
          throw this.remote;
        }
        return this.remote;
      },
      ...this.overrides,
    });
  }

  /** Whether movement `id` was in the nth message. */
  has(index: number, id: string): boolean {
    return this.sent[index]?.prompt.includes(`"ualaId": "${id}"`) ?? false;
  }
}

let world: World;
beforeEach(() => {
  for (const { principalId } of [ana, leo]) {
    purgeUalaData(principalId);
    connect(principalId);
  }
  world = new World();
});

describe("busy session", () => {
  it("defers while a turn runs and sends once it ends", async () => {
    detect("ana", "m1");
    const session = world.open("s1").startTurn("t1", "x").record("ana");
    await world.run();
    await world.run();
    assert.equal(world.sent.length, 0);
    session.endTurn("t1", "completed");
    state.updateSession("s1", session.view);
    await world.run();
    assert.equal(world.sent.length, 1);
    await world.run();
    assert.equal(world.sent.length, 1);
  });

  it("never tramples an open approval, however old", async () => {
    detect("ana", "m1");
    world.open("s1").startTurn("t1", "x").ask("t1").record("ana");
    assert.deepEqual(state.storedSession("ana"), {
      sessionId: "s1",
      activity: "paused",
      waitingOn: "approval",
    });
    for (const days of [0, 7, 29]) {
      world.now = new Date(Date.now() + days * 24 * HOUR);
      await world.run();
    }
    assert.equal(world.sent.length, 0);
    assert.equal(store.listUnsettled("ana")[0]?.status, "detected");
  });

  it("corrects a stale busy state against the session's stream", async () => {
    detect("ana", "m1");
    // The hook of turn.settled never ran: the process died before it.
    const session = world.open("s1").startTurn("t1", "x").record("ana");
    session.endTurn("t1", "completed");
    await world.run();
    assert.equal(world.sent.length, 1);
    assert.equal(state.storedSession("ana").activity, "idle");
  });

  it("does not wait for a session that was wiped or ended", async () => {
    detect("ana", "m1");
    world.open("s1").startTurn("t1", "x").ask("t1").record("ana");
    world.sessions.clear();
    await world.run();
    assert.equal(world.sent.length, 1);

    detect("leo", "l1");
    const session = world.open("s2").startTurn("t1", "x").ask("t1");
    session.record("leo").add("session.ended", { outcome: "completed" });
    await world.run(leo);
    assert.equal(world.sent.length, 2);
  });

  it("defers when the stream cannot be read", async () => {
    detect("ana", "m1");
    world.open("s1").record("ana");
    world.overrides.readSession = () => {
      throw new Error("sin disco");
    };
    await world.run();
    assert.equal(world.sent.length, 0);
  });

  it("checks again right before sending", async () => {
    detect("ana", "m1");
    const session = world.open("s1").record("ana");
    world.sessionId = "s1";
    await world.run();
    // A resend reads the remote; the user writes in the meantime.
    world.sessions.clear();
    const next = world.open("s2").record("ana");
    world.overrides.remoteUalaIds = async () => {
      next.startTurn("t1", "x").record("ana");
      return new Set();
    };
    await world.run();
    assert.equal(session.id, "s1");
    assert.equal(world.sent.length, 1);
  });

  it("does not take a session its hook missed for a dead one", async () => {
    detect("ana", "m1");
    await world.run();
    world.open("s1").startTurn("t1", "d1").endTurn("t1", "completed");
    await world.run();
    await world.run();
    assert.equal(world.sent.length, 1);
    assert.equal(state.storedSession("ana").activity, "idle");
  });

  it("ignores late events of an older session", () => {
    const old = world.open("s1").startTurn("t1", "x").record("ana");
    world.open("s2").record("ana");
    state.updateSession("s1", old.ask("t1").view);
    state.forgetSession("s1");
    assert.equal(state.storedSession("ana").sessionId, "s2");
    assert.equal(state.storedSession("ana").activity, "idle");
  });
});

describe("resend", () => {
  /** Sends m1 in s1 and ends its turn with `outcome`. */
  async function sendAndEnd(outcome: string): Promise<FakeSession> {
    detect("ana", "m1");
    const session = world.open("s1").record("ana");
    await world.run();
    assert.equal(world.sent.length, 1);
    session.startTurn("t1", "d1").endTurn("t1", outcome);
    state.updateSession("s1", session.view);
    state.recordFailedTurns("s1", session.view);
    return session;
  }

  const later = (ms: number): void => {
    world.now = new Date(world.now.getTime() + ms);
  };

  it("leaves the entries of a live session alone for days", async () => {
    await sendAndEnd("completed");
    later(10 * 24 * HOUR);
    await world.run();
    assert.equal(world.sent.length, 1);
    assert.equal(world.remoteReads, 0);
  });

  it("retries a failed or cancelled turn, but not at once", async () => {
    await sendAndEnd("failed");
    await world.run();
    assert.equal(world.sent.length, 1);
    later(31 * 60 * 1000);
    await world.run();
    assert.equal(world.sent.length, 2);
    assert.match(world.sent[1]?.prompt ?? "", /"reenviado": true/);
    assert.notEqual(world.sent[0]?.key, world.sent[1]?.key);
    assert.equal(world.remoteReads, 1);
  });

  it("does not lose a failure noted before the delivery is stored", async () => {
    detect("ana", "m1");
    const session = world.open("s1").record("ana");
    world.overrides.send = async () => {
      session.startTurn("t1", "d1").endTurn("t1", "cancelled");
      state.recordFailedTurns("s1", session.view);
      return { sessionId: "s1", deliveryId: "d1" };
    };
    await world.run();
    await world.run();
    assert.equal(store.listUnsettled("ana")[0]?.failures, 1);
  });

  it("gives up after a few failures and says so once", async () => {
    detect("ana", "m1");
    const session = world.open("s1").record("ana");
    for (let turn = 1; turn <= 12; turn += 1) {
      const before = world.sent.length;
      await world.run();
      if (world.sent.length > before) {
        session.startTurn(`t${turn}`, `d${world.sent.length}`);
        session.endTurn(`t${turn}`, "failed");
        state.recordFailedTurns("s1", session.view);
      }
      later(33 * HOUR);
    }
    assert.equal(world.sent.length, store.MAX_FAILURES);
    assert.equal(world.notices.length, 1);
    assert.match(
      world.notices[0]?.text ?? "",
      /- 2026-12-20 · ARS 4500\.10 · Comercio m1/,
    );
    // Nor when the session changes.
    world.sessions.clear();
    await world.run();
    assert.equal(world.sent.length, store.MAX_FAILURES);
  });

  it("resends after a deploy, except what is on the remote", async () => {
    detect("ana", "m1", "m10");
    world.open("s1").record("ana");
    await world.run();
    // The deploy wipes the sessions; the user has not written since.
    world.sessions.clear();
    world.remote = new Set(["m10", "otro"]);
    await world.run();
    assert.equal(world.sent.length, 2);
    assert.equal(world.has(1, "m1"), true);
    assert.equal(world.has(1, "m10"), false);
    assert.deepEqual(
      store.listUnsettled("ana").map(({ ualaId }) => ualaId),
      ["m1"],
    );
  });

  it("only sends what is new while the remote cannot be read", async () => {
    detect("ana", "m1");
    world.open("s1").record("ana");
    await world.run();
    world.sessions.clear();
    world.remote = new Error("sin red");
    await world.run();
    assert.equal(world.sent.length, 1);
    detect("ana", "m2");
    await world.run();
    assert.equal(world.sent.length, 2);
    assert.equal(world.has(1, "m1"), false);
    assert.equal(world.has(1, "m2"), true);
  });

  it("settles after a push, reading the remote only then", async () => {
    const session = await sendAndEnd("completed");
    await world.run();
    assert.equal(world.remoteReads, 0);
    state.recordPush(session.id);
    world.remote = new Error("sin red");
    await world.run();
    assert.equal(store.listUnsettled("ana").length, 1);
    world.remote = new Set(["m1"]);
    await world.run();
    assert.deepEqual(store.listUnsettled("ana"), []);
    await world.run();
    assert.equal(world.remoteReads, 2);
    assert.equal(world.sent.length, 1);
  });

  it("notes a push from the hook, and only a push that landed", async () => {
    const { default: hook } = await import("../../hooks/session-state.ts");
    const settled = hook.events?.["call.settled"] as (
      event: unknown,
      ctx: unknown,
    ) => void;
    world.open("s1").record("ana");
    const settle = (output: unknown) =>
      settled({ data: { callId: "c", output } }, { session: { id: "s1" } });
    settle({ status: "blocked", reason: "x", files: [] });
    settle({ status: "completed", exitCode: 0 });
    settle(undefined);
    assert.equal(state.pendingPush("ana"), null);
    settle({ status: "pushed", sha: "abc1234" });
    assert.notEqual(state.pendingPush("ana"), null);
  });

  it("leaves a movement in the outbox when eve rejects the message", async () => {
    detect("ana", "m1");
    world.overrides.send = async () => {
      throw new Error("no");
    };
    await world.run();
    world.overrides = {};
    await world.run();
    assert.equal(world.sent.length, 1);
    assert.doesNotMatch(world.sent[0]?.prompt ?? "", /reenviado/);
  });
});

describe("a session that dies with our message", () => {
  for (const how of ["ends", "disappears"]) {
    it(`counts as a failure when it ${how}`, async () => {
      detect("ana", "m1");
      for (let i = 1; i <= 12; i += 1) {
        const before = world.sent.length;
        world.sessionId = `s${i}`;
        await world.run();
        if (world.sent.length > before) {
          const session = world.open(`s${i}`);
          session.startTurn("t1", `d${world.sent.length}`).record("ana");
          if (how === "ends") {
            session.add("session.ended", { outcome: "failed" });
          } else {
            world.sessions.clear();
          }
        }
        world.now = new Date(world.now.getTime() + 33 * HOUR);
      }
      assert.equal(world.sent.length, store.MAX_FAILURES);
      assert.equal(world.notices.length, 1);
    });
  }
});

describe("notices", () => {
  /** Runs now, and twice a day later. */
  async function runForADay(): Promise<void> {
    await world.run();
    assert.equal(world.notices.length, 0);
    world.now = new Date(Date.now() + 25 * HOUR);
    await world.run();
    await world.run();
  }

  it("says once that an unanswered approval holds movements back", async () => {
    detect("ana", "m1");
    const session = world.open("s1").startTurn("t1", "x").ask("t1");
    session.record("ana");
    await runForADay();
    assert.equal(world.sent.length, 0);
    assert.equal(world.notices.length, 1);
    assert.match(world.notices[0]?.text ?? "", /sin responder/);
  });

  it("says once that the ledger remote cannot be read", async () => {
    detect("ana", "m1");
    world.open("s1").record("ana");
    await world.run();
    world.sessions.clear();
    world.remote = new Error("401");
    await runForADay();
    assert.equal(world.sent.length, 1);
    assert.equal(world.notices.length, 1);
    assert.match(world.notices[0]?.text ?? "", /token del repo/);
  });

  it("says once that delivery keeps failing, and forgets it after", async () => {
    detect("ana", "m1");
    world.overrides.send = async () => {
      throw new Error("no");
    };
    await runForADay();
    assert.equal(world.notices.length, 1);
    world.overrides = {};
    await world.run();
    assert.equal(world.sent.length, 1);
    assert.equal(state.unnotifiedStall("ana", "9999"), null);
  });

  it("warns about movements that Ualá no longer shows", async () => {
    world.overrides.poll = async (principalId) => ({
      principalId,
      sources: [
        {
          source: "checking:ARS",
          initialized: true,
          fetched: 0,
          newTransactions: [],
          issues: [],
          possibleGap: true,
        },
      ],
      newTransactions: [],
    });
    await world.run();
    assert.match(world.notices[0]?.text ?? "", /puede faltar alguno/);
  });

  function expireGrant(): void {
    const info = connections.getConnectionInfo("ana");
    assert.ok(info);
    connections.markConnectionReauth("ana", "x", info.grantVersion);
  }

  it("asks to reconnect once, retrying until Telegram accepts", async () => {
    expireGrant();
    // Not through the session, so an open approval does not matter.
    world.open("s1").startTurn("t1", "x").ask("t1").record("ana");
    world.overrides.notify = async () => {
      throw new Error("Telegram caído");
    };
    await world.run();
    world.overrides = {};
    await world.run();
    await world.run();
    assert.equal(world.notices.length, 1);
    assert.match(world.notices[0]?.text ?? "", /reconectarla/);
    assert.equal(world.sent.length, 0);

    connect("ana");
    expireGrant();
    await world.run();
    assert.equal(world.notices.length, 2);
  });

  it("still delivers the outbox of a user who must reconnect", async () => {
    detect("ana", "m1");
    expireGrant();
    await world.run();
    assert.equal(world.sent.length, 1);
  });

  it("reports a source failing for a day, once until it recovers", async () => {
    detect("ana");
    world.overrides.poll = async () => {
      throw new Error("Ualá caída");
    };
    await world.run();
    assert.equal(world.notices.length, 0);
    world.now = new Date(Date.now() + 25 * HOUR);
    await world.run();
    await world.run();
    assert.equal(world.notices.length, 1);
    assert.match(world.notices[0]?.text ?? "", /caja de ahorro ARS/);

    store.recordPoll("ana", "checking:ARS", []);
    assert.equal(store.getSyncState("ana", "checking:ARS")?.failingSince, null);
    await world.run();
    await world.run();
    assert.equal(world.notices.length, 2);
  });
});

describe("isolation", () => {
  it("goes on with the other users when one fails", async () => {
    detect("ana", "m1");
    detect("leo", "l1");
    const send: SyncDeps["send"] = async ({ principalId }, prompt, key) => {
      if (principalId === "ana") {
        throw new Error("no");
      }
      world.sent.push({ user: principalId, prompt, key });
      return { sessionId: "s", deliveryId: "d" };
    };
    world.overrides.send = send;
    await world.run(ana, leo);
    assert.deepEqual(
      world.sent.map((message) => message.user),
      ["leo"],
    );
    assert.equal(world.has(0, "m1"), false);
  });

  it("stops waiting for a user that hangs, without running it twice", async () => {
    detect("ana", "m1");
    detect("leo", "l1");
    world.open("s1");
    let release = (): void => undefined;
    let polls = 0;
    world.overrides.userTimeoutMs = 50;
    world.overrides.poll = async (principalId) => {
      if (principalId === "ana") {
        polls += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return { principalId, sources: [], newTransactions: [] };
    };
    // The timeout does not keep the process alive; a server would.
    const alive = setInterval(() => undefined, 1000);
    await world.run(ana, leo);
    await world.run(ana, leo);
    clearInterval(alive);
    assert.equal(polls, 1);
    assert.deepEqual(
      world.sent.map((message) => message.user),
      ["leo"],
    );
    // Once it finishes, the late work must not send anything by itself.
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(world.sent.length, 1);
    world.overrides = {};
    await world.run();
    assert.equal(world.sent.length, 2);
  });

  it("logs no bank data", async () => {
    detect("ana", "m1");
    const lines: string[] = [];
    const capture = (line: string) => lines.push(line);
    const mocks = (["info", "warn", "error"] as const).map((level) =>
      mock.method(globalThis.console, level, capture),
    );
    world.open("s1").startTurn("t1", "x").record("ana");
    await world.run();
    world.sessions.clear();
    await world.run();
    for (const { mock: restorable } of mocks) {
      restorable.restore();
    }
    assert.ok(lines.some((line) => line.includes("uala.sync.deferred")));
    assert.ok(lines.some((line) => line.includes("uala.sync.notified")));
    assert.doesNotMatch(lines.join("\n"), /Comercio|4500|"m1"/);
  });
});

describe("uala_discard", () => {
  it("touches only the user's own pending movements", () => {
    detect("ana", "m1", "m2");
    detect("leo", "l1");
    const { movements, unknown } = discard.matchPending("ana", [
      "m1",
      "l1",
      "m1",
    ]);
    assert.deepEqual(unknown, ["l1"]);
    const prompt = discard.discardPrompt(movements);
    assert.match(prompt, /- 2026-12-20 · ARS 4500\.10 · Comercio m1$/);
    assert.doesNotMatch(prompt, /l1|m2/);
  });

  it("shows dates as the user lived them", () => {
    store.recordPoll("ana", "checking:ARS", []);
    store.recordPoll("ana", "checking:ARS", [
      movement("m1", { date: "2026-12-21T01:30:00Z" }),
    ]);
    const { movements } = discard.matchPending("ana", ["m1"]);
    assert.match(discard.discardPrompt(movements), /- 2026-12-20 22:30 · /);
  });

  it("is refused, unseen, when an id is not pending", async () => {
    // Its real value needs an eve context; the turn's caller decides anyway.
    mock.method(sessionOwner, "get", () => null);
    addUser(user("eva", "77"));
    detect("eva", "e1");
    detect("ana", "m1");
    const { approval } = discard.default;
    assert.ok(typeof approval === "object" && approval.response);
    const auth = telegramAuthForUser("77");
    const request = (ualaIds: string[]) =>
      approval.request({
        session: { auth: { current: auth } },
        toolInput: { ualaIds },
      } as unknown as Parameters<typeof approval.request>[0]);
    assert.equal(await request(["e1"]), "user-approval");
    const refused = (await request(["e1", "m1"])) as { type: string };
    assert.equal(refused.type, "denied");
    const respond = (principal: typeof auth) =>
      approval.response?.({
        request: { principal: auth },
        response: { decision: "approve", principal },
      } as unknown as Parameters<NonNullable<typeof approval.response>>[0]);
    assert.deepEqual(await respond(auth), { status: "allowed" });
    const other = (await respond(telegramAuthForUser("78"))) as {
      status: string;
    };
    assert.equal(other.status, "rejected");

    const run = discard.default.execute as (
      input: { ualaIds: string[] },
      ctx: unknown,
    ) => Promise<unknown>;
    assert.deepEqual(
      await run(
        { ualaIds: ["e1", "m1"] },
        { session: { auth: { current: auth } } },
      ),
      { discarded: ["e1"], unknown: ["m1"] },
    );
    assert.equal(store.listUnsettled("ana").length, 1);
  });
});
