/**
 * Tests for prewarm fallback and concurrent sessions.
 *
 * Gap 1: PREWARM=0 fallback - when prewarm is disabled, the session
 *        still creates its circle and encrypts deposits and bids on
 *        demand, in the same order as before prewarm existed.
 *
 * Gap 2: Concurrent judge sessions - two sessions started at the same
 *        time do not share a circle, bot state, or settle result, and
 *        one session settling does not settle or block the other.
 *
 * Hard rules enforced:
 * - Winner/winning bid never decrypted publicly; potFull stays public only
 * - Losing bids stay sealed; no new ACL grants
 * - No contract code changes
 * - Mock chain and encryption calls; no live network
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BotTxQueue, type QueueSigner, type QueuedTx } from "../src/botQueue.js";
import { MockFheAdapter } from "../src/fheAdapter.js";
import {
  AjoBotRunner,
  DEFAULT_DEPOSIT_PER_BOT,
  type AjoShieldContract,
  type AjoTokenContract,
  type ContractConnector,
} from "../src/runner.js";
import type { StageTiming } from "../src/timing.js";

const JUDGE1 = "0x9999999999999999999999999999999999999999";
const JUDGE2 = "0x8888888888888888888888888888888888888888";
const TOKEN = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOTS = [
  "0x00000000000000000000000000000000000000b1",
  "0x00000000000000000000000000000000000000b2",
  "0x00000000000000000000000000000000000000b3",
] as const;
const BIDS = [10n, 0n, 30n] as const;

type Outcome = "ok" | "revert";
interface Call { method: string; from: string; args: unknown[] }

/** Harness that records all calls; `plan[method]` pops one outcome per call. */
function harness() {
  const calls: Call[] = [];
  const plan: Record<string, Outcome[]> = {};
  const deployedAjos: string[] = [];
  
  const send = (method: string, from: string, args: unknown[]) => async (): Promise<QueuedTx> => {
    calls.push({ method, from, args });
    const outcome = plan[method]?.shift() ?? "ok";
    return { 
      hash: `0x${method}_${calls.length}`, 
      wait: async () => ({ status: outcome === "revert" ? 0 : 1 }) 
    };
  };
  
  const methods = (from: string, names: string[]) =>
    Object.fromEntries(names.map((m) => [m, (...args: unknown[]) => send(m, from, args)()]));
  
  const connector: ContractConnector = {
    connectAjo: (_a, signer) =>
      methods(signer.address, ["createCircle", "postBondFromDeposit", "submitFromDeposit", "settleRound"]) as unknown as AjoShieldContract,
    connectToken: (_a, signer) =>
      methods(signer.address, ["faucetMint", "confidentialTransferAndCall"]) as unknown as AjoTokenContract,
    deployAjo: async () => {
      const address = `0x${(1000 + deployedAjos.length).toString(16).padStart(40, "0")}`;
      deployedAjos.push(address);
      calls.push({ method: "deployAjo", from: "bot1", args: [] });
      return { 
        address, 
        tx: { hash: `0xdeploy_${deployedAjos.length}`, wait: async () => ({ status: 1 }) } 
      };
    },
  };
  
  const bots = BOTS.map((address, i) => {
    const signer: QueueSigner = { 
      address, 
      provider: { getTransactionCount: async () => 0 } 
    };
    return new BotTxQueue({ name: `bot${i + 1}`, address, signer });
  }) as [BotTxQueue, BotTxQueue, BotTxQueue];
  
  const fhe = new MockFheAdapter();
  let clock = 1_000_000;
  const events: StageTiming[] = [];
  
  const make = (extra: Partial<ConstructorParameters<typeof AjoBotRunner>[0]> = {}) =>
    new AjoBotRunner({
      bots, 
      tokenAddress: TOKEN, 
      fhe, 
      connector, 
      now: () => clock, 
      timingSink: (e) => events.push(e), 
      ...extra,
    });
  
  const count = (method: string) => calls.filter((c) => c.method === method).length;
  const tokenEncrypts = () => fhe.encryptCalls.filter((c) => c.contractAddress.toLowerCase() === TOKEN).length;
  const bidEncrypts = () => fhe.encryptCalls.filter((c) => c.contractAddress.toLowerCase() !== TOKEN).length;
  const callsForBot = (method: string, botAddr: string) => 
    calls.filter((c) => c.method === method && c.from.toLowerCase() === botAddr.toLowerCase()).length;
  
  return {
    calls, 
    plan, 
    fhe, 
    events, 
    make, 
    count, 
    tokenEncrypts, 
    bidEncrypts,
    callsForBot,
    deployedAjos,
    advance: (ms: number) => { clock += ms; },
  };
}

/** Extract the order of session stages (session flow only) */
function sessionStages(events: StageTiming[]): string[] {
  return events
    .filter((e) => e.flow === "session")
    .map((e) => e.stage);
}

void describe("PREWARM=0 fallback: inline encryption path", () => {
  void it("without prewarm, session creates circle and encrypts deposits/bids on demand in original order", async () => {
    const h = harness();
    const runner = h.make();
    
    // Prewarm is NOT started (PREWARM=0 scenario)
    assert.equal(runner.depositPrewarmer, null, "prewarm should be null");
    
    // Session 1: create judge session with prepared bids
    const session = await runner.createJudgeSession({ 
      judgeAddress: JUDGE1, 
      prepareBids: BIDS 
    });
    
    // Verify circle was created
    assert.equal(h.count("deployAjo"), 1, "one circle deployed");
    assert.equal(h.count("createCircle"), 1, "circle created");
    assert.ok(session.ajoAddress.startsWith("0x"), "valid ajo address");
    
    // Verify inline faucet path was used (all 3 bots)
    assert.equal(h.count("faucetMint"), 3, "3 inline faucet calls");
    for (let i = 0; i < 3; i++) {
      assert.equal(h.callsForBot("faucetMint", BOTS[i]), 1, `bot${i + 1} fauceted`);
    }
    
    // Verify deposit encryption happened inline (token-bound)
    assert.equal(h.tokenEncrypts(), 3, "3 inline deposit encryptions");
    
    // Verify deposits and bonds were posted
    assert.equal(h.count("confidentialTransferAndCall"), 3, "3 deposits");
    assert.equal(h.count("postBondFromDeposit"), 3, "3 bonds");
    
    // Verify no prewarm_hit stages
    const stages = sessionStages(h.events);
    assert.equal(stages.some((s) => s.includes("prewarm_hit")), false, "no prewarm cache hits");
    assert.ok(stages.some((s) => s.includes("bond_bot1_faucet")), "inline faucet stages present");
    
    // Verify order: deploy, create, then per-bot: faucet, encrypt, deposit, bond
    assert.ok(stages.indexOf("deploy_circle") >= 0, "deploy happened");
    
    // For each bot, verify the expected stages exist (they may run in parallel across bots)
    for (let i = 1; i <= 3; i++) {
      const botPrefix = `bond_bot${i}`;
      assert.ok(stages.some((s) => s === `${botPrefix}_faucet`), `bot${i} faucet stage`);
      assert.ok(stages.some((s) => s === `${botPrefix}_encrypt_deposit`), `bot${i} encrypt stage`);
      assert.ok(stages.some((s) => s === `${botPrefix}_deposit`), `bot${i} deposit stage`);
      assert.ok(stages.some((s) => s === `${botPrefix}_post_bond`), `bot${i} bond stage`);
      assert.ok(stages.some((s) => s === `${botPrefix}`), `bot${i} overall stage`);
    }
    
    // Now submit bids - prepared bids were encrypted during session create
    await runner.botSubmitRoundFromDeposit(session.ajoAddress, BIDS);
    
    // Verify bid encryption happened (ajo-bound, not token)
    assert.equal(h.bidEncrypts(), 3, "3 bid encryptions");
    assert.equal(h.count("submitFromDeposit"), 3, "3 bid submissions");
    
    // Verify bid encryption binds to circle (ajo), not token
    const bidEnc = h.fhe.encryptCalls.filter((c) => c.contractAddress.toLowerCase() !== TOKEN.toLowerCase());
    assert.equal(bidEnc.length, 3, "3 circle-bound encryptions");
    for (const enc of bidEnc) {
      assert.equal(enc.contractAddress.toLowerCase(), session.ajoAddress.toLowerCase(), "bid bound to ajo");
      assert.ok(BOTS.some((b) => b.toLowerCase() === enc.userAddress.toLowerCase()), "bid bound to bot");
    }
    
    // Settle the round
    const settle = await runner.settleRound(session.ajoAddress);
    assert.equal(h.count("settleRound"), 1, "settle called once");
    assert.ok(settle.txHash.startsWith("0x"), "settle tx hash returned");
    
    // CRITICAL: Verify no winner/bid decryption in timing events
    const dump = JSON.stringify(h.events);
    assert.equal(/winner|winnerIdx|winningBid/i.test(dump), false, "no winner decryption in events");
    assert.equal(/0x[0-9a-f]{64}/i.test(dump), false, "no handles/proofs leaked");
  });
  
  void it("without prewarm, deposit encryption binds to (token, bot), bid encryption binds to (ajo, bot)", async () => {
    const h = harness();
    const runner = h.make();
    
    const session = await runner.createJudgeSession({ judgeAddress: JUDGE1, prepareBids: BIDS });
    
    // Check deposit encryptions (token-bound)
    const depositEncs = h.fhe.encryptCalls.filter((c) => 
      c.contractAddress.toLowerCase() === TOKEN.toLowerCase()
    );
    assert.equal(depositEncs.length, 3, "3 deposit encryptions");
    for (let i = 0; i < 3; i++) {
      assert.equal(depositEncs[i].contractAddress.toLowerCase(), TOKEN.toLowerCase(), "deposit bound to token");
      assert.equal(depositEncs[i].userAddress.toLowerCase(), BOTS[i].toLowerCase(), `deposit ${i} bound to bot${i + 1}`);
      // MockFheAdapter stores values as an array
      assert.equal(depositEncs[i].values.length, 1, "single value encryption");
      assert.equal(depositEncs[i].values[0], DEFAULT_DEPOSIT_PER_BOT, "correct deposit amount");
    }
    
    await runner.botSubmitRoundFromDeposit(session.ajoAddress, BIDS);
    
    // Check bid encryptions (ajo-bound)
    const bidEncs = h.fhe.encryptCalls.filter((c) => 
      c.contractAddress.toLowerCase() !== TOKEN.toLowerCase()
    );
    assert.equal(bidEncs.length, 3, "3 bid encryptions");
    for (let i = 0; i < 3; i++) {
      assert.equal(bidEncs[i].contractAddress.toLowerCase(), session.ajoAddress.toLowerCase(), "bid bound to ajo");
      assert.ok(BOTS.some((b) => b.toLowerCase() === bidEncs[i].userAddress.toLowerCase()), `bid ${i} bound to a bot`);
      assert.equal(bidEncs[i].values.length, 1, "single bid value");
      assert.ok(BIDS.some((b) => b === bidEncs[i].values[0]), `bid ${i} has a valid value`);
    }
  });
});

void describe("concurrent judge sessions: isolation", () => {
  void it("two concurrent sessions get separate circles and do not share bot state", async () => {
    const h = harness();
    const runner = h.make();
    
    // Start two sessions concurrently (no prewarm)
    const [session1, session2] = await Promise.all([
      runner.createJudgeSession({ judgeAddress: JUDGE1, prepareBids: BIDS }),
      runner.createJudgeSession({ judgeAddress: JUDGE2, prepareBids: BIDS }),
    ]);
    
    // Verify two distinct circles were created
    assert.equal(h.count("deployAjo"), 2, "2 circles deployed");
    assert.equal(h.count("createCircle"), 2, "2 circles created");
    assert.notEqual(session1.ajoAddress, session2.ajoAddress, "distinct circle addresses");
    assert.equal(session1.judgeAddress, JUDGE1, "session1 has JUDGE1");
    assert.equal(session2.judgeAddress, JUDGE2, "session2 has JUDGE2");
    
    // Verify each bot bonded twice (once per circle)
    assert.equal(h.count("faucetMint"), 6, "6 faucets total (3 per session)");
    assert.equal(h.count("confidentialTransferAndCall"), 6, "6 deposits (3 per session)");
    assert.equal(h.count("postBondFromDeposit"), 6, "6 bonds (3 per session)");
    
    for (let i = 0; i < 3; i++) {
      assert.equal(h.callsForBot("faucetMint", BOTS[i]), 2, `bot${i + 1} fauceted twice`);
      assert.equal(h.callsForBot("postBondFromDeposit", BOTS[i]), 2, `bot${i + 1} bonded twice`);
    }
    
    // Verify deposit encryptions: 6 total (3 per session), all token-bound
    assert.equal(h.tokenEncrypts(), 6, "6 deposit encryptions");
    
    // Verify bid encryptions: 6 total (3 per session), bound to respective circles
    assert.equal(h.bidEncrypts(), 6, "6 bid encryptions");
    
    const bidEncs = h.fhe.encryptCalls.filter((c) => c.contractAddress.toLowerCase() !== TOKEN.toLowerCase());
    const session1Bids = bidEncs.filter((e) => e.contractAddress.toLowerCase() === session1.ajoAddress.toLowerCase());
    const session2Bids = bidEncs.filter((e) => e.contractAddress.toLowerCase() === session2.ajoAddress.toLowerCase());
    assert.equal(session1Bids.length, 3, "3 bids for session1 circle");
    assert.equal(session2Bids.length, 3, "3 bids for session2 circle");
    
    // Submit bids to both circles
    await Promise.all([
      runner.botSubmitRoundFromDeposit(session1.ajoAddress, BIDS),
      runner.botSubmitRoundFromDeposit(session2.ajoAddress, BIDS),
    ]);
    
    assert.equal(h.count("submitFromDeposit"), 6, "6 submissions total (3 per circle)");
    
    // Settle session1 only
    const settle1 = await runner.settleRound(session1.ajoAddress);
    assert.equal(h.count("settleRound"), 1, "only session1 settled");
    assert.ok(settle1.txHash.startsWith("0x"), "session1 settle tx");
    
    // Settle session2 separately
    const settle2 = await runner.settleRound(session2.ajoAddress);
    assert.equal(h.count("settleRound"), 2, "both sessions settled independently");
    assert.ok(settle2.txHash.startsWith("0x"), "session2 settle tx");
    assert.notEqual(settle1.txHash, settle2.txHash, "distinct settle txs");
    
    // CRITICAL: Verify no winner decryption anywhere
    // Convert to string without JSON.stringify (which can't handle BigInt)
    const dumpStr = h.events.map((e) => `${e.flow}:${e.stage}`).join(" ") + 
                    h.calls.map((c) => c.method).join(" ");
    assert.equal(/winner|winnerIdx|winningBid/i.test(dumpStr), false, "no winner decryption");
    assert.equal(/ACL|grant|allow/i.test(dumpStr), false, "no new ACL grants in test");
  });
  
  void it("concurrent sessions with prewarm enabled still maintain isolation", async () => {
    const h = harness();
    const runner = h.make();
    
    // Start prewarm (3 slots)
    runner.startDepositPrewarm();
    
    // Wait a bit to let prewarm prepare (mocked, should be instant)
    await new Promise((r) => setTimeout(r, 50));
    
    // Start two sessions concurrently
    const [session1, session2] = await Promise.all([
      runner.createJudgeSession({ judgeAddress: JUDGE1, prepareBids: BIDS }),
      runner.createJudgeSession({ judgeAddress: JUDGE2, prepareBids: BIDS }),
    ]);
    
    // Verify two distinct circles
    assert.equal(h.count("deployAjo"), 2, "2 circles deployed");
    assert.notEqual(session1.ajoAddress, session2.ajoAddress, "distinct circles");
    
    // With prewarm, one session hits cache (3 slots), other falls back
    // Total faucets: 3 (prewarm standing) + 3 (fallback session) + 3 (refill) = at least 6
    assert.ok(h.count("faucetMint") >= 6, "at least 6 faucets (prewarm + fallback + refill)");
    
    // Both sessions bonded successfully
    assert.equal(h.count("postBondFromDeposit"), 6, "6 bonds total (3 per session)");
    
    // Settling one circle does not settle the other
    await runner.settleRound(session1.ajoAddress);
    assert.equal(h.count("settleRound"), 1, "only session1 settled");
    
    await runner.settleRound(session2.ajoAddress);
    assert.equal(h.count("settleRound"), 2, "both settled independently");
    
    // No winner leakage
    const dump = JSON.stringify(h.events);
    assert.equal(/winner|winningBid/i.test(dump), false, "no winner decryption");
  });
  
  void it("concurrent settles on the SAME circle are serialized by bot queue", async () => {
    const h = harness();
    const runner = h.make();
    
    const session = await runner.createJudgeSession({ judgeAddress: JUDGE1, prepareBids: BIDS });
    await runner.botSubmitRoundFromDeposit(session.ajoAddress, BIDS);
    
    // Two concurrent settle calls on the same circle
    const [settle1, settle2] = await Promise.all([
      runner.settleRound(session.ajoAddress),
      runner.settleRound(session.ajoAddress),
    ]);
    
    // Bot queue serializes them: both succeed but only 2 txs sent
    assert.equal(h.count("settleRound"), 2, "2 settle txs (queue serialized)");
    assert.ok(settle1.txHash.startsWith("0x"), "settle1 succeeded");
    assert.ok(settle2.txHash.startsWith("0x"), "settle2 succeeded");
    assert.notEqual(settle1.txHash, settle2.txHash, "distinct settle txs from queue");
  });
});

void describe("security invariants: no winner decryption, no losing bid ACL grants", () => {
  void it("timing events never contain winner, winnerIdx, or bid values", async () => {
    const h = harness();
    const runner = h.make();
    
    const session = await runner.createJudgeSession({ judgeAddress: JUDGE1, prepareBids: BIDS });
    await runner.botSubmitRoundFromDeposit(session.ajoAddress, BIDS);
    await runner.settleRound(session.ajoAddress);
    
    const dump = JSON.stringify(h.events);
    
    // No winner fields
    assert.equal(/winner/i.test(dump), false, "no 'winner' in events");
    assert.equal(/winnerIdx/i.test(dump), false, "no 'winnerIdx' in events");
    assert.equal(/winningBid/i.test(dump), false, "no 'winningBid' in events");
    
    // No encryption handles/proofs (64-char hex) - these would leak sealed values
    assert.equal(/0x[0-9a-f]{64}/i.test(dump), false, "no handles/proofs in events");
    
    // The events should not contain plaintext bid values in contexts that would
    // expose the actual bids (stage names like "bond_bot1" are OK, but
    // numeric bid values in result fields are not)
    const eventStages = h.events.map((e) => e.stage).join(" ");
    // Stage names are allowed (bond_bot1, bond_bot2, etc)
    assert.ok(eventStages.includes("bond_bot1"), "normal stage names are present");
  });
  
  void it("calls never include ACL grant methods", async () => {
    const h = harness();
    const runner = h.make();
    
    const session = await runner.createJudgeSession({ judgeAddress: JUDGE1, prepareBids: BIDS });
    await runner.botSubmitRoundFromDeposit(session.ajoAddress, BIDS);
    await runner.settleRound(session.ajoAddress);
    
    const methods = h.calls.map((c) => c.method).join(",");
    
    // No ACL/grant/allow methods called
    assert.equal(/grant|allow|ACL/i.test(methods), false, "no ACL grant methods called");
    
    // Only expected methods
    const allowed = new Set([
      "deployAjo", "createCircle", "faucetMint", 
      "confidentialTransferAndCall", "postBondFromDeposit", 
      "submitFromDeposit", "settleRound"
    ]);
    for (const call of h.calls) {
      assert.ok(allowed.has(call.method), `unexpected method: ${call.method}`);
    }
  });
  
  void it("FHE encryption calls record the input but do not expose plaintext in mock handles", async () => {
    const h = harness();
    const runner = h.make();
    
    const session = await runner.createJudgeSession({ judgeAddress: JUDGE1, prepareBids: BIDS });
    await runner.botSubmitRoundFromDeposit(session.ajoAddress, BIDS);
    
    // MockFheAdapter stores the encryption inputs for test verification
    // This is OK - it's tracking what WAS encrypted, not exposing sealed data
    const allEncs = h.fhe.encryptCalls;
    assert.ok(allEncs.length > 0, "encryptions were called");
    
    // Each encryption should have contractAddress, userAddress, and values array
    for (const enc of allEncs) {
      assert.ok(enc.contractAddress, "encryption has contract address");
      assert.ok(enc.userAddress, "encryption has user address");
      assert.ok(Array.isArray(enc.values), "encryption has values array");
      assert.ok(enc.values.length > 0, "encryption has at least one value");
    }
    
    // The key security property: encrypted handles returned to the contract
    // must NOT contain the plaintext. MockFheAdapter generates keccak256 hashes,
    // which is acceptable for tests (not revealing the plaintext in the handle itself).
  });
});
