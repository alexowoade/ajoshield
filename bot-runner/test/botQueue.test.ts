import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BotTxQueue, type QueueSigner, type QueuedTx } from "../src/botQueue.js";

function fakeSigner(startNonce: number) {
  const state = { pending: startNonce, fetches: 0 };
  const signer: QueueSigner = {
    address: "0x00000000000000000000000000000000000000b1",
    provider: {
      async getTransactionCount() {
        state.fetches++;
        return state.pending;
      },
    },
  };
  return { signer, state };
}

function okTx(hash: string): QueuedTx {
  return { hash, wait: async () => ({ status: 1 }) };
}

void describe("BotTxQueue", () => {
  void it("serializes tasks per bot and increments nonces", async () => {
    const { signer, state } = fakeSigner(7);
    const queue = new BotTxQueue({ name: "bot1", address: signer.address, signer });
    const order: string[] = [];
    const nonces: number[] = [];
    const task = (label: string, delayMs: number) =>
      queue.enqueue(label, async (_signer, nonce) => {
        order.push(`start:${label}`);
        nonces.push(nonce);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`end:${label}`);
        state.pending = nonce + 1;
        return okTx(`0x${label}`);
      });
    // First task is slowest; serialization must still hold order.
    await Promise.all([task("a", 30), task("b", 0), task("c", 0)]);
    assert.deepEqual(order, ["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"]);
    assert.deepEqual(nonces, [7, 8, 9]);
    assert.equal(state.fetches, 1); // pending fetched once, then tracked locally
    assert.equal(queue.queueDepth, 0);
  });

  void it("resyncs nonce from pending after a failure and stays alive", async () => {
    const { signer, state } = fakeSigner(3);
    const queue = new BotTxQueue({ name: "bot2", address: signer.address, signer });
    await assert.rejects(
      queue.enqueue("boom", async () => {
        throw new Error("gas estimation failed");
      }),
      /\[bot2\] boom failed at nonce 3: gas estimation failed/,
    );
    // Chain moved on meanwhile (e.g. the tx actually landed): resync.
    state.pending = 5;
    const seen: number[] = [];
    await queue.enqueue("after", async (_signer, nonce) => {
      seen.push(nonce);
      return okTx("0xafter");
    });
    assert.deepEqual(seen, [5]);
    assert.equal(state.fetches, 2);
  });

  void it("treats a reverted receipt as failure and resyncs", async () => {
    const { signer, state } = fakeSigner(0);
    const queue = new BotTxQueue({ name: "bot3", address: signer.address, signer });
    await assert.rejects(
      queue.enqueue("revert", async () => ({
        hash: "0xdead",
        wait: async () => ({ status: 0 }),
      })),
      /revert failed at nonce 0: reverted \(tx: 0xdead\)/,
    );
    state.pending = 1; // revert consumed the nonce on chain
    const seen: number[] = [];
    await queue.enqueue("next", async (_s, nonce) => {
      seen.push(nonce);
      return okTx("0xnext");
    });
    assert.deepEqual(seen, [1]);
  });

  void it("enforces max queue depth and sliding-window rate cap", async () => {
    const { signer } = fakeSigner(0);
    let now = 1_000;
    const queue = new BotTxQueue(
      { name: "bot1", address: signer.address, signer },
      { maxQueueDepth: 2, rateLimit: { maxPerWindow: 2, windowMs: 1000 }, now: () => now },
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = queue.enqueue("first", async () => {
      await gate;
      return okTx("0x1");
    });
    const second = queue.enqueue("second", async () => okTx("0x2"));
    await assert.rejects(queue.enqueue("third", async () => okTx("0x3")), /queue full/);
    release();
    await Promise.all([first, second]);
    // Depth freed, but the rate window still holds both accepted tasks.
    await assert.rejects(queue.enqueue("fourth", async () => okTx("0x4")), /rate cap hit/);
    now += 1001; // window slides past
    await queue.enqueue("fifth", async () => okTx("0x5"));
  });
});
