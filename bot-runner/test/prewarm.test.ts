import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { BotTxQueue, type QueueSigner, type QueuedTx } from "../src/botQueue.js";
import { MockFheAdapter } from "../src/fheAdapter.js";
import { isRevertError } from "../src/prewarm.js";
import { SessionRateLimiter } from "../src/rateLimit.js";
import {
  AjoBotRunner,
  DEFAULT_DEPOSIT_PER_BOT,
  type AjoShieldContract,
  type AjoTokenContract,
  type ContractConnector,
} from "../src/runner.js";
import { createJudgeApiServer } from "../src/server.js";
import type { StageTiming } from "../src/timing.js";

const JUDGE = "0x9999999999999999999999999999999999999999";
const JUDGE2 = "0x8888888888888888888888888888888888888888";
const TOKEN = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const AJO = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BOTS = [
  "0x00000000000000000000000000000000000000b1",
  "0x00000000000000000000000000000000000000b2",
  "0x00000000000000000000000000000000000000b3",
] as const;
const BIDS = [10n, 0n, 30n] as const;

type Outcome = "ok" | "revert" | "timeout";
interface Call { method: string; from: string; args: unknown[] }

/** Connector that records calls; `plan[method]` pops one outcome per call (default ok). */
function harness(opts: { mintDelayMs?: number; mintGate?: Promise<void> } = {}) {
  const calls: Call[] = [];
  const plan: Record<string, Outcome[]> = {};
  const send = (method: string, from: string, args: unknown[]) => async (): Promise<QueuedTx> => {
    calls.push({ method, from, args });
    if (method === "faucetMint") {
      if (opts.mintGate) await opts.mintGate;
      if (opts.mintDelayMs) await new Promise((r) => setTimeout(r, opts.mintDelayMs));
    }
    const outcome = plan[method]?.shift() ?? "ok";
    if (outcome === "timeout") throw new Error("request timeout (code=TIMEOUT)");
    return { hash: `0x${method}`, wait: async () => ({ status: outcome === "revert" ? 0 : 1 }) };
  };
  const methods = (from: string, names: string[]) =>
    Object.fromEntries(names.map((m) => [m, (...args: unknown[]) => send(m, from, args)()]));
  const connector: ContractConnector = {
    connectAjo: (_a, signer) =>
      methods(signer.address, ["createCircle", "postBondFromDeposit", "submitFromDeposit", "settleRound"]) as unknown as AjoShieldContract,
    connectToken: (_a, signer) =>
      methods(signer.address, ["faucetMint", "confidentialTransferAndCall"]) as unknown as AjoTokenContract,
    deployAjo: async () => ({ address: AJO, tx: { hash: "0xdeploy", wait: async () => ({ status: 1 }) } }),
  };
  const bots = BOTS.map((address, i) => {
    const signer: QueueSigner = { address, provider: { getTransactionCount: async () => 0 } };
    return new BotTxQueue({ name: `bot${i + 1}`, address, signer });
  }) as [BotTxQueue, BotTxQueue, BotTxQueue];
  const fhe = new MockFheAdapter();
  let clock = 1_000_000;
  const events: StageTiming[] = [];
  const make = (extra: Partial<ConstructorParameters<typeof AjoBotRunner>[0]> = {}) =>
    new AjoBotRunner({
      bots, tokenAddress: TOKEN, fhe, connector, now: () => clock, timingSink: (e) => events.push(e), ...extra,
    });
  const count = (method: string) => calls.filter((c) => c.method === method).length;
  const tokenEncrypts = () => fhe.encryptCalls.filter((c) => c.contractAddress.toLowerCase() === TOKEN).length;
  const bidEncrypts = () => fhe.encryptCalls.filter((c) => c.contractAddress.toLowerCase() === AJO).length;
  return {
    calls, plan, fhe, events, make, count, tokenEncrypts, bidEncrypts,
    advance: (ms: number) => { clock += ms; },
  };
}

async function waitFor(cond: () => boolean, what: string, ms = 2_000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

const runners: AjoBotRunner[] = [];
afterEach(() => { for (const r of runners.splice(0)) r.stopDepositPrewarm(); });
function track(r: AjoBotRunner) { runners.push(r); return r; }
const allReady = (r: AjoBotRunner) => r.depositPrewarmer!.status().every((s) => s.minted && s.encryptedReady);

void describe("deposit prewarm: claim ready slots", () => {
  void it("a session with ready slots skips the faucet tx and the deposit encrypt", async () => {
    const h = harness();
    const runner = track(h.make());
    runner.startDepositPrewarm();
    await waitFor(() => allReady(runner), "slots ready");
    assert.equal(h.count("faucetMint"), 3, "one standing mint per bot");
    assert.equal(h.tokenEncrypts(), 3);

    const s = await runner.createJudgeSession({ judgeAddress: JUDGE });
    assert.equal(s.depositPerBot, DEFAULT_DEPOSIT_PER_BOT);
    // Session itself sent no faucet and made no new deposit encryption
    // before the refill kicked in: deposits used the prepared proofs.
    const sessionDeposits = h.calls.filter((c) => c.method === "confidentialTransferAndCall");
    assert.equal(sessionDeposits.length, 3);
    assert.equal(h.count("postBondFromDeposit"), 3);
    const stages = h.events.map((e) => e.stage);
    for (const n of [1, 2, 3]) {
      assert.ok(stages.includes(`bond_bot${n}_prewarm_hit`), `bot${n} hit`);
      assert.equal(stages.includes(`bond_bot${n}_faucet`), false, `bot${n} must not faucet inline`);
    }
  });

  void it("every deposit is backed by exactly one mint (silent-zero token safety)", async () => {
    const h = harness();
    const runner = track(h.make());
    runner.startDepositPrewarm();
    await waitFor(() => allReady(runner), "slots ready");
    // Two judges at once: 3 slots exist, so one session hits and the other falls back per bot.
    await Promise.all([runner.createJudgeSession({ judgeAddress: JUDGE }), runner.createJudgeSession({ judgeAddress: JUDGE2 })]);
    await waitFor(() => allReady(runner), "refill");
    for (const n of [1, 2, 3]) {
      assert.equal(h.events.filter((e) => e.stage === `bond_bot${n}_prewarm_hit`).length, 1, `bot${n}: one session hit`);
      assert.equal(h.events.filter((e) => e.stage === `bond_bot${n}_faucet`).length, 1, `bot${n}: the other fell back`);
    }
    for (const bot of BOTS) {
      const mints = h.calls.filter((c) => c.method === "faucetMint" && c.from === bot).length;
      const deposits = h.calls.filter((c) => c.method === "confidentialTransferAndCall" && c.from === bot).length;
      // deposits consumed 2 mints; 1 more mint is the refilled standing slot.
      assert.equal(mints, deposits + 1, `${bot} mints=${mints} deposits=${deposits}`);
    }
  });
});

void describe("deposit prewarm: pool-empty fallback", () => {
  void it("without prewarm the full inline flow runs (faucet + encrypt + deposit + bond)", async () => {
    const h = harness();
    await h.make().createJudgeSession({ judgeAddress: JUDGE });
    assert.equal(h.count("faucetMint"), 3);
    assert.equal(h.tokenEncrypts(), 3);
    assert.ok(h.events.some((e) => e.stage === "bond_bot1_faucet"));
    assert.equal(h.events.some((e) => e.stage.includes("prewarm_hit")), false);
  });

  void it("prewarm mints failing (pool empty): session falls back to the inline flow", async () => {
    const h = harness();
    h.plan.faucetMint = ["revert", "revert", "revert"]; // the 3 prewarm mints
    const runner = track(h.make());
    const pw = runner.startDepositPrewarm({ maxConsecutiveFailures: 1, log: () => {} });
    await waitFor(() => pw.status().every((s) => s.failures === 1), "prewarm mints failed");
    assert.ok(pw.status().every((s) => !s.minted));
    await runner.createJudgeSession({ judgeAddress: JUDGE });
    const stages = h.events.map((e) => e.stage);
    for (const n of [1, 2, 3]) assert.ok(stages.includes(`bond_bot${n}_faucet`), `bot${n} inline faucet`);
    assert.equal(stages.some((st) => st.includes("prewarm_hit")), false);
    assert.equal(h.count("postBondFromDeposit"), 3);
  });

  void it("a non-default deposit never uses a prewarm slot", async () => {
    const h = harness();
    const runner = track(h.make());
    runner.startDepositPrewarm();
    await waitFor(() => allReady(runner), "slots ready");
    await runner.createJudgeSession({ judgeAddress: JUDGE, depositPerBot: 999n });
    assert.equal(h.events.some((e) => e.stage.includes("prewarm_hit")), false);
    assert.ok(runner.depositPrewarmer!.status().every((s) => s.minted), "slots left intact");
  });

  void it("a failing mint backs off, pauses after max failures, and a session re-arms it", async () => {
    const h = harness();
    h.plan.faucetMint = ["revert", "revert", "revert", "revert", "revert", "revert"];
    const logs: string[] = [];
    const runner = track(h.make());
    const pw = runner.startDepositPrewarm({
      retryMs: 1, maxRetryMs: 2, maxConsecutiveFailures: 2, log: (m) => logs.push(m),
    });
    await waitFor(() => pw.status().every((s) => s.failures >= 2), "paused after 2 failures");
    const mintsWhenPaused = h.count("faucetMint");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.count("faucetMint"), mintsWhenPaused, "no retries once paused");
    // Session falls back inline (and its faucets succeed: plan exhausted),
    // then its kick re-arms the paused slots.
    await runner.createJudgeSession({ judgeAddress: JUDGE });
    await waitFor(() => pw.status().every((s) => s.minted), "re-armed and minted");
    assert.ok(logs.some((l) => /bot1 mint failed \(1\/2\)/.test(l)), "failures are logged with a count");
  });
});

void describe("deposit prewarm: next slot prepares after claim", () => {
  void it("after a claim, each bot's slot refills in the background", async () => {
    const h = harness();
    const runner = track(h.make());
    runner.startDepositPrewarm();
    await waitFor(() => allReady(runner), "slots ready");
    await runner.createJudgeSession({ judgeAddress: JUDGE });
    await waitFor(() => allReady(runner), "refilled");
    assert.equal(h.count("faucetMint"), 6, "3 initial + 3 refill");
    assert.equal(h.tokenEncrypts(), 6);
    // And the refilled slot is claimable by the next judge.
    h.events.length = 0;
    await runner.createJudgeSession({ judgeAddress: JUDGE2 });
    assert.ok(h.events.some((e) => e.stage === "bond_bot2_prewarm_hit"));
  });
});

void describe("proof age and expiry handling", () => {
  void it("an encryption past maxAge is never handed out; the mint still is", async () => {
    const h = harness();
    const runner = track(h.make());
    const pw = runner.startDepositPrewarm({ maxAgeMs: 60_000 });
    await waitFor(() => allReady(runner), "slots ready");
    h.advance(60_001);
    assert.ok(pw.status().every((s) => s.minted && !s.encryptedReady), "stale encryptions reported not ready");
    const before = h.tokenEncrypts();
    await runner.createJudgeSession({ judgeAddress: JUDGE });
    assert.ok(h.events.some((e) => e.stage === "bond_bot1_prewarm_hit_mint_only"));
    assert.equal(h.count("faucetMint"), 3 + 3, "no inline faucet; 3 refill mints only");
    assert.ok(h.tokenEncrypts() >= before + 3, "session encrypted fresh");
  });

  void it("the background refresh re-encrypts stale slots without minting again", async () => {
    const h = harness();
    const runner = track(h.make());
    const pw = runner.startDepositPrewarm({ maxAgeMs: 60_000 });
    await waitFor(() => allReady(runner), "slots ready");
    h.advance(60_001);
    pw.kick(false);
    await waitFor(() => allReady(runner), "refreshed");
    assert.equal(h.tokenEncrypts(), 6);
    assert.equal(h.count("faucetMint"), 3);
  });

  void it("a reverted deposit with a prepared proof retries once with a fresh encryption", async () => {
    const h = harness();
    const runner = track(h.make());
    runner.startDepositPrewarm();
    await waitFor(() => allReady(runner), "slots ready");
    h.plan.confidentialTransferAndCall = ["revert"];
    const before = h.tokenEncrypts();
    const warn = console.warn; console.warn = () => {};
    try { await runner.createJudgeSession({ judgeAddress: JUDGE }); } finally { console.warn = warn; }
    assert.equal(h.count("confidentialTransferAndCall"), 4, "3 deposits + 1 retry");
    assert.equal(h.count("faucetMint") - 3 <= 3, true, "retry did not mint (reverted tx left balance intact)");
    assert.ok(h.tokenEncrypts() >= before + 1);
    assert.equal(h.events.filter((e) => /_deposit_retry$/.test(e.stage)).length, 1);
  });

  void it("a deposit timeout is never retried (tx may have landed)", async () => {
    const h = harness();
    const runner = track(h.make());
    runner.startDepositPrewarm();
    await waitFor(() => allReady(runner), "slots ready");
    h.plan.confidentialTransferAndCall = ["timeout"];
    await assert.rejects(runner.createJudgeSession({ judgeAddress: JUDGE }), /timeout/);
    assert.equal(h.count("confidentialTransferAndCall"), 3, "no resend");
  });

  void it("the inline path keeps its old behaviour: a revert is not retried", async () => {
    const h = harness();
    h.plan.confidentialTransferAndCall = ["revert"];
    await assert.rejects(h.make().createJudgeSession({ judgeAddress: JUDGE }), /reverted/);
    assert.equal(h.count("confidentialTransferAndCall"), 3);
  });

  void it("isRevertError separates reverts from RPC timeouts", () => {
    assert.equal(isRevertError(new Error("[bot1] x failed at nonce 0: reverted (tx: 0x1)")), true);
    assert.equal(isRevertError(new Error("execution reverted (CALL_EXCEPTION)")), true);
    assert.equal(isRevertError(new Error("request timeout (code=TIMEOUT)")), false);
    assert.equal(isRevertError(new Error("could not coalesce error")), false);
  });
});

void describe("prepared bot bids (encrypt while the judge bonds)", () => {
  void it("bids prepared at session create are used at submit with no new encryption", async () => {
    const h = harness();
    const runner = h.make();
    await runner.createJudgeSession({ judgeAddress: JUDGE, prepareBids: BIDS });
    await waitFor(() => h.bidEncrypts() === 3, "bids encrypted after create");
    await runner.botSubmitRoundFromDeposit(AJO, BIDS);
    assert.equal(h.bidEncrypts(), 3, "no fresh bid encryption at submit");
    assert.equal(h.count("submitFromDeposit"), 3);
    assert.ok(h.events.some((e) => e.stage === "bids_prepared_hit"));
    // Bids are bound to (circle, bot), never to the token.
    const bidEnc = h.fhe.encryptCalls.filter((c) => c.contractAddress.toLowerCase() === AJO);
    assert.deepEqual(bidEnc.map((c) => c.userAddress.toLowerCase()).sort(), [...BOTS].sort());
  });

  void it("prepared bids are single use: a second submit encrypts fresh", async () => {
    const h = harness();
    const runner = h.make();
    await runner.createJudgeSession({ judgeAddress: JUDGE, prepareBids: BIDS });
    await runner.botSubmitRoundFromDeposit(AJO, BIDS);
    await runner.botSubmitRoundFromDeposit(AJO, BIDS); // e.g. a later round
    assert.equal(h.bidEncrypts(), 6);
  });

  void it("different bids at submit ignore the prepared ones", async () => {
    const h = harness();
    const runner = h.make();
    await runner.createJudgeSession({ judgeAddress: JUDGE, prepareBids: BIDS });
    await runner.botSubmitRoundFromDeposit(AJO, [1n, 2n, 3n]);
    assert.equal(h.bidEncrypts(), 6);
    assert.equal(h.events.some((e) => e.stage === "bids_prepared_hit"), false);
  });

  void it("prepared bids older than the max age are discarded", async () => {
    const h = harness();
    const runner = h.make();
    await runner.createJudgeSession({ judgeAddress: JUDGE, prepareBids: BIDS });
    h.advance(15 * 60_000);
    await runner.botSubmitRoundFromDeposit(AJO, BIDS);
    assert.equal(h.bidEncrypts(), 6);
  });

  void it("a reverted prepared bid retries once fresh; a timeout does not", async () => {
    const h = harness();
    const runner = h.make();
    await runner.createJudgeSession({ judgeAddress: JUDGE, prepareBids: BIDS });
    h.plan.submitFromDeposit = ["revert"];
    const warn = console.warn; console.warn = () => {};
    try { await runner.botSubmitRoundFromDeposit(AJO, BIDS); } finally { console.warn = warn; }
    assert.equal(h.count("submitFromDeposit"), 4);

    const h2 = harness();
    const r2 = h2.make();
    await r2.createJudgeSession({ judgeAddress: JUDGE, prepareBids: BIDS });
    h2.plan.submitFromDeposit = ["timeout"];
    await assert.rejects(r2.botSubmitRoundFromDeposit(AJO, BIDS), /timeout/);
    assert.equal(h2.count("submitFromDeposit"), 3);
  });

  void it("bid values never appear in timing events or prewarm status", async () => {
    const h = harness();
    const runner = track(h.make());
    runner.startDepositPrewarm();
    const secret = [123_456_789n, 987_654_321n, 555_555_555n] as const;
    await runner.createJudgeSession({ judgeAddress: JUDGE, prepareBids: secret });
    await runner.botSubmitRoundFromDeposit(AJO, secret);
    const dump = JSON.stringify(h.events) + JSON.stringify(runner.depositPrewarmer!.status());
    for (const b of secret) assert.equal(dump.includes(b.toString()), false);
    assert.equal(/0x[0-9a-f]{64}/i.test(dump), false, "no handles or proofs");
  });
});

void describe("rate limits stay enforced with prewarm on", () => {
  void it("runner session cap refuses before touching any prewarm slot", async () => {
    const h = harness();
    const runner = track(h.make({ sessionRateLimit: { maxPerWindow: 1, windowMs: 60_000 } }));
    runner.startDepositPrewarm();
    await waitFor(() => allReady(runner), "slots ready");
    await runner.createJudgeSession({ judgeAddress: JUDGE });
    await waitFor(() => allReady(runner), "refilled");
    await assert.rejects(runner.createJudgeSession({ judgeAddress: JUDGE2 }), /rate cap/);
    assert.ok(allReady(runner), "refused session consumed no slot");
    assert.equal(h.count("faucetMint"), 6, "refusal triggered no extra mint");
  });

  void it("server per-wallet limit still returns 429; health shows prewarm booleans only", async () => {
    const h = harness();
    const runner = track(h.make());
    runner.startDepositPrewarm();
    await waitFor(() => allReady(runner), "slots ready");
    const server = createJudgeApiServer({
      runner, tokenAddress: TOKEN,
      balanceReader: { getBalance: async () => 50_000_000_000_000_000n },
      limiter: new SessionRateLimiter({ windowMs: 60_000, maxPerIp: 10, maxPerWallet: 1, maxGlobal: 10 }),
      prewarmStatus: () => runner.depositPrewarmer!.status(),
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const health = (await (await fetch(base + "/api/health")).json()) as { prewarm: Record<string, unknown>[] };
      assert.equal(health.prewarm.length, 3);
      assert.deepEqual(Object.keys(health.prewarm[0]).sort(), ["bot", "encryptedReady", "minted"]);
      const post = () => fetch(base + "/api/sessions", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ judgeAddress: JUDGE }),
      });
      const first = (await (await post()).json()) as { jobId: string; sessionToken: string };
      // Wait for the job so the wallet is no longer deduplicated as in flight.
      await waitFor(() => h.count("postBondFromDeposit") === 3, "session done");
      for (let i = 0; i < 50; i++) {
        const r = await fetch(`${base}/api/jobs/${first.jobId}`, { headers: { "x-session-token": first.sessionToken } });
        if (r.status !== 202) { assert.equal(r.status, 200); break; }
        await new Promise((res) => setTimeout(res, 5));
      }
      const second = await post();
      assert.equal(second.status, 429);
      assert.equal(((await second.json()) as { scope: string }).scope, "wallet");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
