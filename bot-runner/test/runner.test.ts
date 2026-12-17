import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BotTxQueue, type QueueSigner, type QueuedTx } from "../src/botQueue.js";
import { MockFheAdapter } from "../src/fheAdapter.js";
import {
  AjoBotRunner,
  loadArtifacts,
  type AjoShieldContract,
  type AjoTokenContract,
  type ContractConnector,
} from "../src/runner.js";

const JUDGE = "0x9999999999999999999999999999999999999999";
const TOKEN = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FRESH_AJO = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BOT_ADDRS = [
  "0x00000000000000000000000000000000000000b1",
  "0x00000000000000000000000000000000000000b2",
  "0x00000000000000000000000000000000000000b3",
] as const;

interface RecordedCall {
  contract: "ajo" | "token" | "deploy";
  address: string;
  from: string;
  method: string;
  args: unknown[];
}

function recordingConnector(calls: RecordedCall[]): ContractConnector {
  const tx = (label: string): QueuedTx => ({
    hash: `0x${label}`,
    wait: async () => ({ status: 1 }),
  });
  const recorder =
    (contract: "ajo" | "token", address: string, signer: QueueSigner) =>
    (method: string) =>
    async (...args: unknown[]) => {
      calls.push({ contract, address, from: signer.address, method, args });
      return tx(method);
    };
  return {
    connectAjo(address, signer) {
      const record = recorder("ajo", address, signer);
      return {
        createCircle: record("createCircle"),
        postBond: record("postBond"),
        postBondFromDeposit: record("postBondFromDeposit"),
        submit: record("submit"),
        submitFromDeposit: record("submitFromDeposit"),
        settleRound: record("settleRound"),
        withdraw: record("withdraw"),
        reclaimBond: record("reclaimBond"),
      } as unknown as AjoShieldContract;
    },
    connectToken(address, signer) {
      const record = recorder("token", address, signer);
      return {
        faucetMint: record("faucetMint"),
        confidentialTransferAndCall: record("confidentialTransferAndCall"),
      } as unknown as AjoTokenContract;
    },
    async deployAjo(signer, overrides) {
      calls.push({
        contract: "deploy",
        address: FRESH_AJO,
        from: signer.address,
        method: "deployAjoShield",
        args: [overrides],
      });
      return { address: FRESH_AJO, tx: tx("deploy") };
    },
  };
}

function makeRunner(calls: RecordedCall[], extra: Partial<ConstructorParameters<typeof AjoBotRunner>[0]> = {}) {
  const bots = BOT_ADDRS.map((address, i) => {
    const signer: QueueSigner = {
      address,
      provider: { getTransactionCount: async () => 0 },
    };
    return new BotTxQueue({ name: `bot${i + 1}`, address, signer });
  }) as [BotTxQueue, BotTxQueue, BotTxQueue];
  const fhe = new MockFheAdapter();
  const runner = new AjoBotRunner({
    bots,
    tokenAddress: TOKEN,
    fhe,
    connector: recordingConnector(calls),
    ...extra,
  });
  return { runner, fhe };
}

void describe("AjoBotRunner", () => {
  void it("createJudgeSession deploys fresh, creates [judge, 3 bots] circle, bots faucet/deposit/bond", async () => {
    const calls: RecordedCall[] = [];
    const { runner, fhe } = makeRunner(calls);
    const session = await runner.createJudgeSession({ judgeAddress: JUDGE });

    assert.equal(session.ajoAddress.toLowerCase(), FRESH_AJO);
    assert.equal(session.depositPerBot, 450n); // 50 bond + 4 x 100 contributions

    const deploy = calls.filter((c) => c.contract === "deploy");
    assert.equal(deploy.length, 1);
    assert.equal(deploy[0].from, BOT_ADDRS[0]);

    const create = calls.filter((c) => c.method === "createCircle");
    assert.equal(create.length, 1);
    assert.deepEqual(create[0].args, [
      [JUDGE, ...BOT_ADDRS],
      100n,
      50n,
      "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa", // checksummed TOKEN
      { nonce: 1, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gasLimit: 1_500_000n }, // bot1 nonce 0 was deployment; tip floor + gas headroom pinned
    ]);

    for (const bot of BOT_ADDRS) {
      const mine = calls.filter((c) => c.from === bot);
      const methods = mine.map((c) => c.method);
      assert.ok(methods.includes("faucetMint"), `${bot} faucets`);
      assert.ok(methods.includes("confidentialTransferAndCall"), `${bot} deposits`);
      assert.ok(methods.includes("postBondFromDeposit"), `${bot} bonds from deposit`);
      const faucet = mine.find((c) => c.method === "faucetMint")!;
      assert.equal(faucet.args[0], bot);
      assert.equal(faucet.args[1], 450n);
      const deposit = mine.find((c) => c.method === "confidentialTransferAndCall")!;
      assert.equal(deposit.address.toLowerCase(), TOKEN);
      assert.equal(String(deposit.args[0]).toLowerCase(), FRESH_AJO);
      assert.match(String(deposit.args[1]), /^0x[0-9a-f]{64}$/); // encrypted handle
      assert.match(String(deposit.args[2]), /^0x[0-9a-f]{64}$/); // input proof
      assert.equal(deposit.args[3], "0x");
      // Regression 17 Dec: exact-estimate limit 557,805 OOG-reverted;
      // identical calldata needed 604,836. Deposit limit must clear it.
      const depOv = deposit.args[4] as { gasLimit: bigint };
      assert.ok(depOv.gasLimit >= 1_200_000n, `deposit gasLimit ${depOv.gasLimit}`);
    }
    // Deposit encryption binds to (token, bot), never to the ajo contract.
    assert.equal(fhe.encryptCalls.length, 3);
    assert.ok(fhe.encryptCalls.every((c) => c.contractAddress.toLowerCase() === TOKEN));
    assert.deepEqual(
      fhe.encryptCalls.map((c) => c.values),
      [[450n], [450n], [450n]],
    );
  });

  void it("botSubmitRoundFromDeposit encrypts each bid bound to (ajo, bot), then settleRound", async () => {
    const calls: RecordedCall[] = [];
    const { runner, fhe } = makeRunner(calls);
    await runner.botSubmitRoundFromDeposit(FRESH_AJO, [60n, 10n, 0n]);
    const submits = calls.filter((c) => c.method === "submitFromDeposit");
    assert.equal(submits.length, 3);
    assert.ok(submits.every((c) => c.address.toLowerCase() === FRESH_AJO));
    assert.deepEqual(
      fhe.encryptCalls.map((c) => [c.contractAddress.toLowerCase(), c.values]),
      [
        [FRESH_AJO, [60n]],
        [FRESH_AJO, [10n]],
        [FRESH_AJO, [0n]],
      ],
    );
    await runner.settleRound(FRESH_AJO);
    const settle = calls.filter((c) => c.method === "settleRound");
    assert.equal(settle.length, 1);
    assert.equal(settle[0].from, BOT_ADDRS[0]);
    assert.ok((settle[0].args[0] as { gasLimit: bigint }).gasLimit >= 6_000_000n);
  });

  void it("direct path uses postBond and submit with separate proofs, no invented methods", async () => {
    const calls: RecordedCall[] = [];
    const { runner } = makeRunner(calls);
    await runner.botPostBondDirect(FRESH_AJO, 50n);
    await runner.botSubmitDirect(FRESH_AJO, [
      { contribution: 100n, bid: 60n },
      { contribution: 100n, bid: 10n },
      { contribution: 60n, bid: 0n },
    ]);
    const methods = new Set(calls.map((c) => c.method));
    assert.deepEqual([...methods].sort(), ["postBond", "submit"]);
    for (const submit of calls.filter((c) => c.method === "submit")) {
      assert.equal(submit.args.length, 5); // handle, proof, handle, proof, overrides
      assert.notEqual(submit.args[0], submit.args[2]); // contribution handle != bid handle
    }
    assert.ok(!methods.has("depositBond"));
    assert.ok(!methods.has("depositAndBid"));
  });

  void it("rejects judge == bot, zero targets, and enforces the session rate cap", async () => {
    const calls: RecordedCall[] = [];
    const { runner } = makeRunner(calls, {
      sessionRateLimit: { maxPerWindow: 1, windowMs: 60_000 },
    });
    await assert.rejects(runner.createJudgeSession({ judgeAddress: BOT_ADDRS[1] }), /must not be/);
    await assert.rejects(
      runner.createJudgeSession({ judgeAddress: JUDGE, contributionTarget: 0n }),
      /non-zero/,
    );
    await runner.createJudgeSession({ judgeAddress: JUDGE });
    await assert.rejects(runner.createJudgeSession({ judgeAddress: JUDGE }), /rate cap hit/);
  });

  void it("loads real ABIs from Hardhat artifacts with the real function surface", async () => {
    const artifacts = await loadArtifacts();
    const names = (abi: unknown) =>
      new Set(
        (abi as { type?: string; name?: string }[])
          .filter((x) => x.type === "function")
          .map((x) => x.name),
      );
    const ajoFns = names(artifacts.ajoAbi);
    for (const fn of [
      "createCircle",
      "postBond",
      "postBondFromDeposit",
      "submit",
      "submitFromDeposit",
      "settleRound",
      "withdraw",
      "reclaimBond",
    ]) {
      assert.ok(ajoFns.has(fn), `AjoShield ABI has ${fn}`);
    }
    assert.ok(!ajoFns.has("depositBond"));
    assert.ok(!ajoFns.has("depositAndBid"));
    const tokenFns = names(artifacts.tokenAbi);
    assert.ok(tokenFns.has("faucetMint"));
    assert.ok(tokenFns.has("confidentialTransferAndCall"));
    assert.match(artifacts.ajoBytecode, /^0x[0-9a-f]+$/);
  });
});
