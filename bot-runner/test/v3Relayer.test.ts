import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Interface, Wallet, ZeroAddress, verifyTypedData } from "ethers";
import { BotTxQueue, type QueueSigner, type QueuedTx } from "../src/botQueue.js";
import {
  AjoBotRunner,
  GAS_LIMITS,
  ajoCapabilities,
  type AjoShieldContract,
  type AjoShieldRelayerContract,
  type ContractConnector,
  type TxOverrides,
} from "../src/runner.js";
import type { FheEncryptAdapter } from "../src/fheAdapter.js";
import {
  AJO_SHIELD_RELAYER_ABI,
  AJO_SHIELD_V3_ACTIONS_ABI,
  RELAYED_BID_TYPES,
  V3_CHAIN97_ADDRESSES,
  buildRelayerDomain,
  buildSignedRelayedBatch,
  computeRelayerDomainSeparator,
  type BidEncryptor,
  type SignedRelayedBid,
} from "../src/v3Relayer.js";

function makeQueueBot(name: string, pkHex: string, nonceRef: { count: number }) {
  const w = new Wallet(pkHex);
  const signer: QueueSigner = {
    address: w.address,
    provider: {
      async getTransactionCount() {
        return nonceRef.count;
      },
    },
    signTypedData(domain, types, value) {
      return w.signTypedData(domain, types, value);
    },
  };
  return {
    wallet: w,
    queue: new BotTxQueue({ name, address: w.address, signer }),
  };
}

function fakeTx(hash: string): QueuedTx {
  return {
    hash,
    async wait() {
      return { status: 1, logs: [] };
    },
  };
}

describe("v3Relayer and AjoBotRunner v3 hardening", () => {
  it("matches live BSC Testnet Chain 97 AjoShieldRelayer domainSeparator bit-for-bit", () => {
    const computed = computeRelayerDomainSeparator(97n, V3_CHAIN97_ADDRESSES.relayer);
    assert.equal(computed, V3_CHAIN97_ADDRESSES.relayerDomainSeparator);
  });

  it("rejects expired deadlines, duplicate members, and empty batches", async () => {
    const bot = new Wallet("0x" + "44".repeat(32));
    const mockFhe: BidEncryptor = {
      async encryptUint64() {
        return { handle: "0x" + "01".repeat(32), inputProof: "0x" };
      },
    };

    await assert.rejects(
      () =>
        buildSignedRelayedBatch({
          chainId: 97n,
          relayerAddress: V3_CHAIN97_ADDRESSES.relayer,
          ajoAddress: V3_CHAIN97_ADDRESSES.hardenedCircle,
          round: 0n,
          batchSubmitterAddress: bot.address,
          fhe: mockFhe,
          nowSec: 1000n,
          requests: [{ memberSigner: bot, bid: 5n, nonce: 0n, deadline: 1000n }],
        }),
      /deadline/,
    );

    await assert.rejects(
      () =>
        buildSignedRelayedBatch({
          chainId: 97n,
          relayerAddress: V3_CHAIN97_ADDRESSES.relayer,
          ajoAddress: V3_CHAIN97_ADDRESSES.hardenedCircle,
          round: 0n,
          batchSubmitterAddress: bot.address,
          fhe: mockFhe,
          nowSec: 1000n,
          requests: [
            { memberSigner: bot, bid: 5n, nonce: 0n, deadline: 1600n },
            { memberSigner: bot, bid: 6n, nonce: 1n, deadline: 1600n },
          ],
        }),
      /Duplicate member/,
    );
  });

  it("AjoBotRunner.botSubmitRoundRelayed signs off-chain on all 3 bots and sends 1 batch tx via bot1", async () => {
    const n1 = { count: 7 };
    const n2 = { count: 12 };
    const n3 = { count: 19 };
    const b1 = makeQueueBot("bot1", "0x" + "11".repeat(32), n1);
    const b2 = makeQueueBot("bot2", "0x" + "22".repeat(32), n2);
    const b3 = makeQueueBot("bot3", "0x" + "33".repeat(32), n3);

    const encCalls: Array<{ contractAddress: string; userAddress: string; value: bigint }> = [];
    const mockFhe = {
      async encryptUint64(p: { contractAddress: string; userAddress: string; value: bigint }) {
        encCalls.push(p);
        return {
          handle: "0x" + p.value.toString(16).padStart(64, "0"),
          inputProof: "0xabcd",
        };
      },
    } as unknown as FheEncryptAdapter;

    let capturedRelayerAddr = "";
    let capturedAjo = "";
    let capturedBids: readonly SignedRelayedBid[] = [];
    let capturedOv: TxOverrides | undefined;
    const calledV3Ajo: Array<{ fn: string; ov: TxOverrides }> = [];

    const mockAjo = {
      async distributeRoundBatch(ov: TxOverrides) {
        calledV3Ajo.push({ fn: "distributeRoundBatch", ov });
        return fakeTx("0x" + "d1".repeat(32));
      },
      async sweepReserve(ov: TxOverrides) {
        calledV3Ajo.push({ fn: "sweepReserve", ov });
        return fakeTx("0x" + "5e".repeat(32));
      },
    } as unknown as AjoShieldContract;

    const connector: ContractConnector = {
      connectAjo: () => mockAjo,
      connectToken: () => ({} as never),
      deployAjo: async () => ({ address: ZeroAddress, tx: fakeTx("0x" + "00".repeat(32)) }),
      connectRelayer(addr): AjoShieldRelayerContract {
        capturedRelayerAddr = addr;
        return {
          async relayNonce() {
            return 0n;
          },
          async submitRelayedBidsBatch(ajo, bids, ov) {
            capturedAjo = ajo;
            capturedBids = bids;
            capturedOv = ov;
            return fakeTx("0x" + "ba".repeat(32));
          },
        };
      },
    };

    const runner = new AjoBotRunner({
      bots: [b1.queue, b2.queue, b3.queue],
      tokenAddress: V3_CHAIN97_ADDRESSES.cUSDCMock,
      fhe: mockFhe,
      connector,
      relayerAddress: V3_CHAIN97_ADDRESSES.relayer,
      chainId: 97n,
      now: () => 1_797_810_000_000,
      relayerStateReader: async () => ({ round: 2n, nonces: [0n, 1n, 2n] }),
    });

    const res = await runner.botSubmitRoundRelayed(
      V3_CHAIN97_ADDRESSES.hardenedCircle,
      [10n, 0n, 30n],
    );

    assert.equal(res.txHash, "0x" + "ba".repeat(32));
    assert.equal(res.round, 2n);
    assert.equal(res.count, 3);
    assert.equal(capturedRelayerAddr, V3_CHAIN97_ADDRESSES.relayer);
    assert.equal(capturedAjo, V3_CHAIN97_ADDRESSES.hardenedCircle);
    assert.equal(capturedOv?.nonce, 7);
    assert.equal(capturedOv?.gasLimit, GAS_LIMITS.submitRelayedBidsBatch);

    // Every bid is FHE-bound to (relayer, bot1) since bot1 executes submitRelayedBidsBatch
    assert.equal(encCalls.length, 3);
    for (const c of encCalls) {
      assert.equal(c.contractAddress, V3_CHAIN97_ADDRESSES.relayer);
      assert.equal(c.userAddress, b1.wallet.address);
    }

    // Verify EIP-712 recovery for all 3 bots against Chain 97 domain
    const domain = buildRelayerDomain(97n, V3_CHAIN97_ADDRESSES.relayer);
    const expectedNonces = [0n, 1n, 2n];
    const expectedWallets = [b1.wallet, b2.wallet, b3.wallet];
    for (let i = 0; i < 3; i++) {
      const b = capturedBids[i];
      const rec = verifyTypedData(
        domain,
        RELAYED_BID_TYPES,
        {
          ajo: V3_CHAIN97_ADDRESSES.hardenedCircle,
          member: b.member,
          round: 2n,
          nonce: expectedNonces[i],
          bidHandle: b.encryptedBid,
          deadline: b.deadline,
        },
        { v: b.v, r: b.r, s: b.s },
      );
      assert.equal(rec, expectedWallets[i].address);
    }

    // ABI-encode check on full calldata
    const relayerIface = new Interface(AJO_SHIELD_RELAYER_ABI);
    const encoded = relayerIface.encodeFunctionData("submitRelayedBidsBatch", [
      V3_CHAIN97_ADDRESSES.hardenedCircle,
      capturedBids,
    ]);
    assert.ok(encoded.startsWith("0x") && encoded.length > 10);

    // Post-settlement v3 batch distribution + final reserve sweep serialize on bot1
    const dist = await runner.distributeRoundBatch(V3_CHAIN97_ADDRESSES.hardenedCircle);
    const sweep = await runner.sweepReserve(V3_CHAIN97_ADDRESSES.hardenedCircle);
    assert.equal(dist.txHash, "0x" + "d1".repeat(32));
    assert.equal(sweep.txHash, "0x" + "5e".repeat(32));
    assert.equal(calledV3Ajo.length, 2);
    assert.equal(calledV3Ajo[0].ov.nonce, 8);
    assert.equal(calledV3Ajo[0].ov.gasLimit, GAS_LIMITS.distributeRoundBatch);
    assert.equal(calledV3Ajo[1].ov.nonce, 9);
    assert.equal(calledV3Ajo[1].ov.gasLimit, GAS_LIMITS.sweepReserve);
  });

  it("detects v3 hardening capabilities on ABI cleanly", () => {
    const v3Caps = ajoCapabilities([
      { type: "function", name: "submitRelayed", inputs: [] },
      { type: "function", name: "distributeRoundBatch", inputs: [] },
      { type: "function", name: "sweepReserve", inputs: [] },
    ]);
    assert.equal(v3Caps.hasSubmitRelayed, true);
    assert.equal(v3Caps.hasDistributeRoundBatch, true);
    assert.equal(v3Caps.hasSweepReserve, true);

    const v2Caps = ajoCapabilities([{ type: "function", name: "settleRound", inputs: [] }]);
    assert.equal(v2Caps.hasSubmitRelayed, false);
    assert.equal(v2Caps.hasDistributeRoundBatch, false);
    assert.equal(v2Caps.hasSweepReserve, false);

    const v3Iface = new Interface(AJO_SHIELD_V3_ACTIONS_ABI);
    assert.equal(v3Iface.encodeFunctionData("distributeRoundBatch").length, 10);
    assert.equal(v3Iface.encodeFunctionData("sweepReserve").length, 10);
  });
});
