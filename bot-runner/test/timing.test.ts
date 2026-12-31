import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BotTxQueue, type QueueSigner, type QueuedTx } from "../src/botQueue.js";
import { MockFheAdapter } from "../src/fheAdapter.js";
import { AjoBotRunner, type AjoShieldContract, type AjoTokenContract, type ContractConnector } from "../src/runner.js";
import { timeStage, type StageTiming } from "../src/timing.js";

const JUDGE = "0x9999999999999999999999999999999999999999";
const TOKEN = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const AJO = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BOTS = [
  "0x00000000000000000000000000000000000000b1",
  "0x00000000000000000000000000000000000000b2",
  "0x00000000000000000000000000000000000000b3",
] as const;

function connector(): ContractConnector {
  const tx: QueuedTx = { hash: "0x01", wait: async () => ({ status: 1 }) };
  const ok = async () => tx;
  return {
    connectAjo: () =>
      ({ createCircle: ok, postBondFromDeposit: ok, submitFromDeposit: ok, settleRound: ok }) as unknown as AjoShieldContract,
    connectToken: () => ({ faucetMint: ok, confidentialTransferAndCall: ok }) as unknown as AjoTokenContract,
    deployAjo: async () => ({ address: AJO, tx }),
  };
}

function runnerWith(sink: (t: StageTiming) => void) {
  const bots = BOTS.map((address, i) => {
    const signer: QueueSigner = { address, provider: { getTransactionCount: async () => 0 } };
    return new BotTxQueue({ name: `bot${i + 1}`, address, signer });
  }) as [BotTxQueue, BotTxQueue, BotTxQueue];
  return new AjoBotRunner({ bots, tokenAddress: TOKEN, fhe: new MockFheAdapter(), connector: connector(), timingSink: sink });
}

void describe("stage timing", () => {
  void it("session reports deploy_circle, each bot's bond and sub-stages, and total", async () => {
    const events: StageTiming[] = [];
    await runnerWith((e) => events.push(e)).createJudgeSession({ judgeAddress: JUDGE });
    const names = events.map((e) => e.stage);
    for (const s of ["deploy_circle", "session_total"]) assert.ok(names.includes(s), s);
    for (const n of [1, 2, 3]) {
      for (const sub of ["", "_encrypt_deposit", "_faucet", "_deposit", "_post_bond"]) {
        assert.ok(names.includes(`bond_bot${n}${sub}`), `bond_bot${n}${sub}`);
      }
    }
    assert.ok(events.every((e) => e.flow === "session" && e.ok && e.ms >= 0));
    assert.ok(
      events.every((e) => e.ajoAddress?.toLowerCase() === AJO),
      "every session line carries the public circle address",
    );
    assert.equal(names[names.length - 1], "session_total");
  });

  void it("bids report encrypt + submit per bot and never carry bid values", async () => {
    const events: StageTiming[] = [];
    const bids = [123_456_789n, 987_654_321n, 555_555_555n] as const;
    await runnerWith((e) => events.push(e)).botSubmitRoundFromDeposit(AJO, bids);
    const names = events.map((e) => e.stage);
    for (const n of [1, 2, 3]) {
      for (const sub of ["", "_encrypt", "_submit"]) assert.ok(names.includes(`bid_bot${n}${sub}`), `bid_bot${n}${sub}`);
    }
    assert.ok(names.includes("bids_total"));
    const serialized = JSON.stringify(events);
    for (const b of bids) assert.equal(serialized.includes(b.toString()), false, "bid value leaked into timing");
  });

  void it("settle reports settle_tx and settle_total", async () => {
    const events: StageTiming[] = [];
    await runnerWith((e) => events.push(e)).settleRound(AJO);
    assert.deepEqual(
      events.map((e) => e.stage),
      ["settle_tx", "settle_total"],
    );
  });

  void it("a failing stage is reported FAILED and the error still propagates", async () => {
    const events: StageTiming[] = [];
    await assert.rejects(
      timeStage((e) => events.push(e), "session", "deploy_circle", undefined, async () => {
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].ok, false);
  });

  void it("a throwing sink never breaks the session", async () => {
    const s = await runnerWith(() => {
      throw new Error("sink down");
    }).createJudgeSession({ judgeAddress: JUDGE });
    assert.equal(s.ajoAddress.toLowerCase(), AJO);
  });
});
