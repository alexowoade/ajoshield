import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BotTxQueue, type QueueSigner, type QueuedTx } from "../src/botQueue.js";
import { MockFheAdapter } from "../src/fheAdapter.js";
import { Interface } from "ethers";
import {
  AjoBotRunner,
  DEFAULT_BOND_DURATION_SEC,
  DEFAULT_ROUND_DURATION_SEC,
  GAS_LIMITS,
  buildCreateCircleArgs,
  artifactPathCandidates,
  loadArtifacts,
  parseDurationEnv,
  parseFactoryCircleCreated,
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
        verifyPotFull: record("verifyPotFull"),
        expireBonding: record("expireBonding"),
        grantStandingProof: record("grantStandingProof"),
        autoFill: record("autoFill"),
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
    async createCircleViaFactory(factoryAddress, signer, args, overrides) {
      calls.push({
        contract: "deploy",
        address: factoryAddress,
        from: signer.address,
        method: "factoryCreateCircle",
        args: [...args, overrides],
      });
      const iface = new Interface(FACTORY_ABI);
      const log = iface.encodeEventLog(iface.getEvent("CircleCreated")!, [
        0n,
        FRESH_AJO,
        TOKEN,
        [JUDGE, ...BOT_ADDRS],
      ]);
      return {
        ajoAddress: "",
        tx: {
          hash: "0xfactory",
          wait: async () => ({
            status: 1,
            logs: [{ address: factoryAddress, topics: log.topics, data: log.data }],
          }),
        },
      };
    },
  };
}

const FACTORY = "0xcccccccccccccccccccccccccccccccccccccccc";
const FACTORY_ABI = [
  "event CircleCreated(uint256 indexed id, address indexed ajo, address indexed token, address[] members)",
  "function createCircle(address[] members_, uint64 contributionTarget_, uint64 bondTarget_, address token_, uint64 roundDuration_, uint64 bondDuration_) returns (uint256, address)",
];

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
    assert.equal(session.roundDuration, DEFAULT_ROUND_DURATION_SEC);
    assert.equal(session.bondDuration, DEFAULT_BOND_DURATION_SEC);
    assert.ok(session.roundDuration >= 3600n, "judge session must not expire mid-demo");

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
      DEFAULT_ROUND_DURATION_SEC,
      DEFAULT_BOND_DURATION_SEC,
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
    const settled = await runner.settleRound(FRESH_AJO);
    assert.equal(settled.txHash, "0xsettleRound");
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

  void it("buildCreateCircleArgs: v1 4-arg, v2 spec order, reordered, unknown throws", () => {
    const v = {
      members: [JUDGE, ...BOT_ADDRS],
      contributionTarget: 100n,
      bondTarget: 50n,
      token: TOKEN,
      roundDuration: 3600n,
      bondDuration: 7200n,
    };
    const inp = (name: string, type: string) => ({ name, type });
    assert.deepEqual(
      buildCreateCircleArgs(
        [inp("members_", "address[]"), inp("contributionTarget_", "uint64"), inp("bondTarget_", "uint64"), inp("token_", "address")],
        v,
      ),
      [v.members, 100n, 50n, TOKEN],
    );
    assert.deepEqual(
      buildCreateCircleArgs(
        [inp("members_", "address[]"), inp("token_", "address"), inp("bondDuration_", "uint64"), inp("roundDuration_", "uint64"), inp("bondTarget_", "uint64"), inp("contributionTarget_", "uint64")],
        v,
      ),
      [v.members, TOKEN, 7200n, 3600n, 50n, 100n],
    );
    assert.throws(
      () => buildCreateCircleArgs([inp("members_", "address[]"), inp("mystery_", "uint64")], v),
      /not recognised/,
    );
    assert.equal(parseDurationEnv("X", undefined, 99n), 99n);
    assert.equal(parseDurationEnv("X", "120", 99n), 120n);
    assert.throws(() => parseDurationEnv("X", "0", 99n), /seconds/);
    assert.throws(() => parseDurationEnv("X", "-5", 99n), /positive integer/);
  });

  void it("v2 calls: verifyPotFull/expireBonding/autoFill/grant with gas limits; v1 ABI fails closed", async () => {
    const calls: RecordedCall[] = [];
    const { runner } = makeRunner(calls);
    const pub = { abiEncodedClearValues: "0x" + "00".repeat(31) + "01", decryptionProof: "0x1234" };
    assert.equal((await runner.verifyPotFull(FRESH_AJO, 0n, pub)).txHash, "0xverifyPotFull");
    await runner.expireBonding(FRESH_AJO);
    await runner.autoFill(FRESH_AJO, BOT_ADDRS[2]);
    await runner.botGrantStandingProof(FRESH_AJO, 1, JUDGE);
    const by = (m: string) => calls.find((c) => c.method === m)!;
    assert.deepEqual(by("verifyPotFull").args.slice(0, 3), [0n, pub.abiEncodedClearValues, pub.decryptionProof]);
    assert.equal((by("verifyPotFull").args[3] as { gasLimit: bigint }).gasLimit, GAS_LIMITS.verifyPotFull);
    assert.equal((by("expireBonding").args[0] as { gasLimit: bigint }).gasLimit, GAS_LIMITS.expireBonding);
    assert.equal(by("autoFill").args[0], BOT_ADDRS[2]);
    assert.equal((by("autoFill").args[1] as { gasLimit: bigint }).gasLimit, GAS_LIMITS.autoFill);
    assert.equal(by("grantStandingProof").from, BOT_ADDRS[1]); // only the member themself grants
    assert.equal(by("grantStandingProof").args[0], JUDGE);
    await assert.rejects(runner.botGrantStandingProof(FRESH_AJO, 0, "0x0000000000000000000000000000000000000000"), /zero address/);
    // v1 ABI: refuse before sending anything.
    const v1Calls: RecordedCall[] = [];
    const { runner: v1Runner } = makeRunner(v1Calls, {
      ajoAbi: [{ type: "function", name: "createCircle", inputs: [] }] as never,
    });
    await assert.rejects(v1Runner.verifyPotFull(FRESH_AJO, 0n, pub), /not in the loaded/);
    assert.equal(v1Calls.length, 0);
  });

  void it("settle pre-fills excess missing members past deadline (TooManyAutoFills guard)", async () => {
    const calls: RecordedCall[] = [];
    const missing = [JUDGE, ...BOT_ADDRS];
    const { runner } = makeRunner(calls, {
      missingMembersReader: async () => ({ missing, roundDeadline: 1n }),
    });
    await runner.settleRound(FRESH_AJO);
    const fills = calls.filter((c) => c.method === "autoFill");
    assert.equal(fills.length, 1); // 4 missing, contract in-tx fills 3
    assert.equal(String(fills[0].args[0]).toLowerCase(), JUDGE.toLowerCase());
    assert.equal(calls.filter((c) => c.method === "settleRound").length, 1);
    assert.ok(calls.indexOf(fills[0]) < calls.findIndex((c) => c.method === "settleRound"));
  });

  void it("factory session: one factory tx, ajo parsed from CircleCreated log", async () => {
    const calls: RecordedCall[] = [];
    const { runner } = makeRunner(calls, { factoryAddress: FACTORY, factoryAbi: FACTORY_ABI as never });
    const session = await runner.createJudgeSession({ judgeAddress: JUDGE });
    assert.equal(session.ajoAddress.toLowerCase(), FRESH_AJO);
    assert.equal(calls.filter((c) => c.method === "factoryCreateCircle").length, 1);
    assert.equal(calls.filter((c) => c.method === "deployAjoShield").length, 0);
    assert.equal(calls.filter((c) => c.method === "createCircle").length, 0);
    const f = calls.find((c) => c.method === "factoryCreateCircle")!;
    assert.equal((f.args.at(-1) as { gasLimit: bigint }).gasLimit, GAS_LIMITS.createCircleViaFactory);
    assert.throws(
      () => parseFactoryCircleCreated(FACTORY_ABI as never, FACTORY, { logs: [] }),
      /no CircleCreated/,
    );
  });

  void it("loads real ABIs from committed bot-runner artifacts with the real function surface", async () => {
    const artifacts = await loadArtifacts();
    assert.match(artifactPathCandidates()[0].ajo, /bot-runner[/\\]artifacts[/\\]AjoShield\.json$/);
    assert.ok(artifacts.factoryAbi, "bundled factory artifact present for Render");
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
    // v2 surface (artifact recompiled with the v2 contract).
    for (const fn of [
      "verifyPotFull",
      "expireBonding",
      "autoFill",
      "cleanStandingOf",
      "grantStandingProof",
      "bondDeadline",
      "roundDeadline",
      "potFullVerified",
      "potFullOutcome",
    ]) {
      assert.ok(ajoFns.has(fn), `AjoShield ABI has v2 ${fn}`);
    }
    assert.ok(artifacts.factoryAbi, "factory artifact loaded");
    const tokenFns = names(artifacts.tokenAbi);
    assert.ok(tokenFns.has("faucetMint"));
    assert.ok(tokenFns.has("confidentialTransferAndCall"));
    assert.match(artifacts.ajoBytecode, /^0x[0-9a-f]+$/);
  });
});
