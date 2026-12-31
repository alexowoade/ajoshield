import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { settleIntendedRound, type SettleGuardDeps } from "../../demo-ui/settle-guard.js";
import { createJudgeApiServer } from "../src/server.js";

const TOKEN = "0xEd2E15B9455552C912C2622269d8cBB8004D94b1";
const JUDGE = "0x9999999999999999999999999999999999999999";
const AJO = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BOTS: [string, string, string] = [
  "0x00000000000000000000000000000000000000b1",
  "0x00000000000000000000000000000000000000b2",
  "0x00000000000000000000000000000000000000b3",
];
const WINNER_KEYS = /winner|winnerIdx|winningBid|bid"/i;

/** Fake circle: settleRound settles the CURRENT round and advances, like AjoShield. */
function chain() {
  return {
    current: 0,
    settled: new Set<number>(),
    settleTxs: 0,
    failNext: null as null | "timeout-landed" | "timeout-lost",
    delayMs: 50,
  };
}
type Chain = ReturnType<typeof chain>;

function boot(c: Chain) {
  const server = createJudgeApiServer({
    tokenAddress: TOKEN,
    balanceReader: { getBalance: async () => 50_000_000_000_000_000n },
    balanceCacheMs: 0, balanceStaleMs: 0,
    roundReader: async () => c.current,
    roundSettledReader: async (_a, round) => c.settled.has(round),
    runner: {
      botAddresses: BOTS,
      async createJudgeSession({ judgeAddress }) {
        return { ajoAddress: AJO, judgeAddress, botAddresses: BOTS, contributionTarget: 100n, bondTarget: 50n,
          depositPerBot: 450n, roundDuration: 86400n, bondDuration: 86400n };
      },
      async botSubmitRoundFromDeposit() {},
      async settleRound() {
        await new Promise((r) => setTimeout(r, c.delayMs));
        const mode = c.failNext; c.failNext = null;
        if (mode === "timeout-lost") throw new Error("request timeout (code=TIMEOUT)");
        c.settleTxs++;
        c.settled.add(c.current); c.current++; // the tx lands: settle current, advance
        if (mode === "timeout-landed") throw new Error("request timeout (code=TIMEOUT)");
        return { txHash: `0xsettle${c.settleTxs}` };
      },
    },
  });
  return server;
}

void describe("settle idempotency (server)", () => {
  let c: Chain, server: Server, base = "", token = "";
  const raw = (body?: unknown, tok = token) => fetch(`${base}/api/sessions/${AJO}/settle`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-session-token": tok },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  /** POST and poll the job like the browser does; returns {status, body}. */
  const settle = async (body?: unknown) => {
    const r = await raw(body);
    const j = (await r.json()) as Record<string, unknown>;
    if (r.status !== 202) return { status: r.status, body: j };
    for (let i = 0; i < 400; i++) {
      const pr = await fetch(`${base}/api/jobs/${j.jobId}`, { headers: { "x-session-token": token } });
      if (pr.status === 202) { await new Promise((res) => setTimeout(res, 5)); continue; }
      const pj = (await pr.json()) as Record<string, unknown>;
      return { status: pr.status, body: (pr.ok ? pj.result : pj) as Record<string, unknown>, deduplicated: j.deduplicated === true };
    }
    throw new Error("job poll timeout");
  };

  before(async () => {
    c = chain();
    server = boot(c);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const s = await fetch(base + "/api/sessions", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ judgeAddress: JUDGE }) });
    const sj = (await s.json()) as { jobId: string; sessionToken: string };
    token = sj.sessionToken;
    for (let i = 0; i < 200; i++) {
      const pr = await fetch(`${base}/api/jobs/${sj.jobId}`, { headers: { "x-session-token": token } });
      if (pr.status !== 202) break;
      await new Promise((res) => setTimeout(res, 5));
    }
  });
  after(async () => { await new Promise<void>((r) => server.close(() => r())); });
  beforeEach(() => { c.current = 0; c.settled.clear(); c.settleTxs = 0; c.failNext = null; c.delayMs = 50; });

  void it("duplicate: second settle for the same round sends no tx and says alreadySettled", async () => {
    const first = await settle({ round: 0 });
    assert.equal(first.status, 200);
    assert.equal(first.body.alreadySettled, false);
    assert.equal(first.body.settleTxHash, "0xsettle1");
    const second = await settle({ round: 0 });
    assert.equal(second.status, 200);
    assert.equal(second.body.alreadySettled, true);
    assert.equal(second.body.roundSettled, true);
    assert.equal(second.body.round, 0);
    assert.equal(second.body.settleTxHash, null);
    assert.equal(c.settleTxs, 1, "no second tx");
    assert.equal(c.current, 1, "round 1 untouched");
    assert.equal(c.settled.has(1), false, "duplicate never settled the next round");
  });

  void it("concurrent: two settles for one round share one job and one tx", async () => {
    c.delayMs = 150;
    const [a, b] = await Promise.all([settle({ round: 0 }), settle({ round: 0 })]);
    assert.equal(a.status, 200); assert.equal(b.status, 200);
    assert.equal(c.settleTxs, 1);
    assert.ok(a.deduplicated || b.deduplicated, "one request joined the running job");
    assert.equal(a.body.settleTxHash, b.body.settleTxHash);
  });

  void it("concurrent: a settle for a different round while one runs is 409", async () => {
    c.delayMs = 150;
    const p = settle({ round: 0 });
    await new Promise((r) => setTimeout(r, 30));
    const other = await raw({ round: 1 });
    assert.equal(other.status, 409);
    await p;
    assert.equal(c.settleTxs, 1);
  });

  void it("recovery: tx landed but the send/wait timed out -> success, recovered, no resend", async () => {
    c.failNext = "timeout-landed";
    const r = await settle({ round: 0 });
    assert.equal(r.status, 200);
    assert.equal(r.body.roundSettled, true);
    assert.equal(r.body.recovered, true);
    assert.equal(c.settleTxs, 1);
    const retry = await settle({ round: 0 });
    assert.equal(retry.body.alreadySettled, true);
    assert.equal(c.settleTxs, 1);
  });

  void it("recovery: tx lost -> job fails, a retry settles exactly once", async () => {
    c.failNext = "timeout-lost";
    const r = await settle({ round: 0 });
    assert.equal(r.status, 500);
    assert.equal(c.settled.has(0), false);
    const retry = await settle({ round: 0 });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.alreadySettled, false);
    assert.equal(c.settleTxs, 1);
  });

  void it("round mismatch (page behind/ahead of chain) is 409 with no tx", async () => {
    const r = await raw({ round: 2 });
    assert.equal(r.status, 409);
    assert.match(((await r.json()) as { error: string }).error, /currentRound=0/);
    assert.equal(c.settleTxs, 0);
  });

  void it("invalid round is 400; missing round keeps the legacy settle-current behaviour", async () => {
    for (const bad of [-1, 1.5, 4, "0"]) assert.equal((await raw({ round: bad })).status, 400, String(bad));
    const legacy = await settle();
    assert.equal(legacy.status, 200);
    assert.equal(c.settleTxs, 1);
  });

  void it("settle responses carry no winner or bid fields", async () => {
    const a = await settle({ round: 0 });
    const b = await settle({ round: 0 });
    for (const r of [a, b]) assert.equal(WINNER_KEYS.test(JSON.stringify(r.body)), false, JSON.stringify(r.body));
  });

  void it("browser guard + server: double click on Step 4 sends one tx, both continue", async () => {
    c.delayMs = 150;
    const deps: SettleGuardDeps = {
      readRoundSettled: async (r) => c.settled.has(r),
      readCurrentRound: async () => c.current,
      callSettle: async (r) => {
        const res = await settle({ round: r });
        if (res.status !== 200) throw new Error(String(res.body.error));
        return res.body as { alreadySettled?: boolean; settleTxHash?: string | null };
      },
      recheckDelayMs: 1,
    };
    const [a, b] = await Promise.all([settleIntendedRound(0, deps), settleIntendedRound(0, deps)]);
    assert.equal(c.settleTxs, 1);
    assert.equal(a.round, 0); assert.equal(b.round, 0);
    // A third click after it landed never reaches the server.
    const third = await settleIntendedRound(0, deps);
    assert.equal(third.skippedServer, true);
    assert.equal(c.settleTxs, 1);
    assert.equal(c.settled.has(1), false);
  });
});

void describe("settle guard (browser)", () => {
  const deps = (over: Partial<SettleGuardDeps> & { calls?: number[] } = {}) => {
    const calls: number[] = over.calls ?? [];
    return {
      calls,
      d: {
        readRoundSettled: async () => false,
        readCurrentRound: async () => 0,
        callSettle: async (r: number) => { calls.push(r); return { alreadySettled: false, settleTxHash: "0xs" }; },
        recheckDelayMs: 1,
        ...over,
      } as SettleGuardDeps,
    };
  };

  void it("already settled on chain: skips /settle, reports alreadySettled", async () => {
    const { d, calls } = deps({ readRoundSettled: async () => true });
    const msgs: string[] = [];
    const r = await settleIntendedRound(0, { ...d, onStatus: (m) => msgs.push(m) });
    assert.deepEqual(calls, []);
    assert.equal(r.alreadySettled, true);
    assert.equal(r.skippedServer, true);
    assert.match(msgs[0], /skipping duplicate settle/);
  });

  void it("not settled, round matches: calls /settle with the intended round", async () => {
    const { d, calls } = deps();
    const r = await settleIntendedRound(0, d);
    assert.deepEqual(calls, [0]);
    assert.equal(r.settleTxHash, "0xs");
    assert.equal(r.alreadySettled, false);
  });

  void it("page out of sync with chain: throws, never calls /settle", async () => {
    const { d, calls } = deps({ readCurrentRound: async () => 1 });
    await assert.rejects(settleIntendedRound(0, d), /On-chain round is 1 but this page is settling round 0/);
    assert.deepEqual(calls, []);
  });

  void it("chain read failed: still asks the server (which re-checks)", async () => {
    const { d, calls } = deps({ readRoundSettled: async () => null, readCurrentRound: async () => null });
    await settleIntendedRound(0, d);
    assert.deepEqual(calls, [0]);
  });

  void it("recovery: /settle errored but the round settled on chain -> recovered success", async () => {
    let reads = 0;
    const { d } = deps({
      readRoundSettled: async () => reads++ >= 2, // pre-check false, then settles during recheck
      callSettle: async () => { throw new Error("Bot API job timed out"); },
    });
    const r = await settleIntendedRound(0, d);
    assert.equal(r.recovered, true);
    assert.equal(r.alreadySettled, true);
  });

  void it("recovery: /settle errored and chain still unsettled -> original error surfaces", async () => {
    const { d } = deps({ callSettle: async () => { throw new Error("Bot API error (502)"); }, recheckAttempts: 2 });
    await assert.rejects(settleIntendedRound(0, d), /502/);
  });

  void it("server-side alreadySettled and recovered flags pass through", async () => {
    const { d } = deps({ readRoundSettled: async () => null, callSettle: async () => ({ alreadySettled: true, recovered: true, settleTxHash: null, roundDeadline: "222" }) });
    const r = await settleIntendedRound(0, d);
    assert.equal(r.alreadySettled, true);
    assert.equal(r.recovered, true);
    assert.equal(r.roundDeadline, "222");
  });

  void it("rejects a bad intended round", async () => {
    const { d } = deps();
    await assert.rejects(settleIntendedRound(-1, d), /non-negative integer/);
  });
});
