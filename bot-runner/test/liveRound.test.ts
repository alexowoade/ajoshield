import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Wallet } from "ethers";
import { createBotKeystores } from "../src/createBotKeystores.js";
import { MockFheAdapter } from "../src/fheAdapter.js";
import {
  assertBalanceFloors,
  expectedJudgeClaimable,
  parseBids,
  runUserDecryptChecks,
  PHASES,
} from "../src/liveRound.js";

void describe("live round helpers", () => {
  void it("parseBids defaults and validates", () => {
    assert.deepEqual(parseBids(undefined), [10n, 0n, 30n]);
    assert.deepEqual(parseBids("1, 2,3"), [1n, 2n, 3n]);
    assert.throws(() => parseBids("1,2"), /three/);
    assert.throws(() => parseBids("1,-2,3"), /three/);
    assert.throws(() => parseBids("1,2,99999999999999999999999"), /uint64/);
  });

  void it("balance floors fail closed with addresses", () => {
    assert.throws(
      () =>
        assertBalanceFloors([
          { name: "bot1", address: "0x1111111111111111111111111111111111111111", balanceWei: 1n, minWei: 15n },
        ]),
      /fund first.*bot1 0x1111/s,
    );
    assertBalanceFloors([
      { name: "bot1", address: "0x1111111111111111111111111111111111111111", balanceWei: 15n, minWei: 15n },
    ]);
    assert.equal(PHASES[2], "Active");
  });

  void it("mock warmup encrypts zero and counts", async () => {
    const fhe = new MockFheAdapter();
    const ms = await fhe.warmup({
      contractAddress: "0xEd2E15B9455552C912C2622269d8cBB8004D94b1",
      userAddress: "0xf7cceC9Aa2B823398Bd650c7817Fd775B4168844",
    });
    assert.equal(ms, 0);
    assert.equal(fhe.warmupCalls, 1);
    assert.deepEqual(fhe.encryptCalls[0].values, [0n]);
  });

  void it("expectedJudgeClaimable matches demo-bid settlement", () => {
    // Defaults: judge 20, bots 10/0/30, pot 400, bot3 wins, judge 0.
    assert.equal(expectedJudgeClaimable(20n, [10n, 0n, 30n]), 0n);
    // Judge wins at 31: dividend 10, remainder 1, payout 400-31+1=370.
    assert.equal(expectedJudgeClaimable(31n, [10n, 0n, 30n]), 370n);
    // Tie at 30: earliest (judge) wins, payout 400-30+0=370.
    assert.equal(expectedJudgeClaimable(30n, [10n, 0n, 30n]), 370n);
  });

  void it("runUserDecryptChecks: own value asserted, peer ACL-denied", async () => {
    const fhe = new MockFheAdapter();
    const judge = Wallet.createRandom();
    const peer = Wallet.createRandom();
    const ajoAddress = "0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb";
    const own = await fhe.encryptUint64({
      contractAddress: ajoAddress,
      userAddress: judge.address,
      value: 0n,
    });
    const peerEnc = await fhe.encryptUint64({
      contractAddress: ajoAddress,
      userAddress: peer.address,
      value: 370n,
    });
    const ajo = {
      claimableOf: async (a: string) => (a === judge.address ? own.handle : peerEnc.handle),
    };
    const lines: string[] = [];
    const res = await runUserDecryptChecks({
      fhe,
      ajo,
      ajoAddress,
      judge: { address: judge.address, signer: judge },
      peerAddress: peer.address,
      expectedJudgeClaimable: 0n,
      log: (l) => lines.push(l),
    });
    assert.equal(res.judgeClaimable, 0n);
    assert.match(lines.join("\n"), /ACL-denied as expected/);
    // Wrong expected value fails; inconclusive peer error fails too.
    await assert.rejects(
      runUserDecryptChecks({
        fhe,
        ajo,
        ajoAddress,
        judge: { address: judge.address, signer: judge },
        peerAddress: peer.address,
        expectedJudgeClaimable: 5n,
        log: () => {},
      }),
      /!= expected/,
    );
    const flaky = {
      decryptUserUint64: async (p: { handle: string }) => {
        if (p.handle === peerEnc.handle) throw new Error("request timeout");
        return 0n;
      },
    };
    await assert.rejects(
      runUserDecryptChecks({
        fhe: flaky,
        ajo,
        ajoAddress,
        judge: { address: judge.address, signer: judge },
        peerAddress: peer.address,
        log: () => {},
      }),
      /inconclusive/,
    );
  });

  void it("createBotKeystores writes encrypted files only, refuses overwrite", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ajo-bots-"));
    const bots = await createBotKeystores({ dir, password: "test-password-123" });
    assert.equal(bots.length, 3);
    assert.equal(new Set(bots.map((b) => b.address)).size, 3);
    for (const b of bots) {
      const file = path.join(dir, b.name);
      const json = await fs.readFile(file, "utf8");
      assert.ok(json.includes("\"Crypto\"")); // encrypted V3 only, no plaintext key
      const wallet = await Wallet.fromEncryptedJson(json, "test-password-123");
      assert.equal(wallet.address, b.address);
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    }
    await assert.rejects(
      createBotKeystores({ dir, password: "test-password-123" }),
      /refusing to overwrite/,
    );
    await fs.rm(dir, { recursive: true, force: true });
  });
});

void describe("extended user decrypt matrix", () => {
  void it("own bond passes; peer bond, own dividend, slot13 bid strict-denied", async () => {
    const fhe = new MockFheAdapter();
    const judge = Wallet.createRandom(); const peer = Wallet.createRandom();
    const ajoAddress = "0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb";
    const enc = (u: string, v: bigint) => fhe.encryptUint64({ contractAddress: ajoAddress, userAddress: u, value: v });
    const ownC = await enc(judge.address, 0n), peerC = await enc(peer.address, 0n);
    const ownB = await enc(judge.address, 50n), peerB = await enc(peer.address, 50n);
    const div = await enc("0x000000000000000000000000000000000000dEaD", 10n);
    const bid = await enc("0x000000000000000000000000000000000000bEEF", 10n);
    const ajo = {
      claimableOf: async (a: string) => (a === judge.address ? ownC.handle : peerC.handle),
      bondOf: async (a: string) => (a === judge.address ? ownB.handle : peerB.handle),
      accruedDividendOf: async () => div.handle,
      peerBidHandle: async () => bid.handle,
    };
    const lines: string[] = [];
    const res = await runUserDecryptChecks({ fhe, ajo, ajoAddress, judge: { address: judge.address, signer: judge }, peerAddress: peer.address, expectedJudgeClaimable: 0n, expectedJudgeBond: 50n, log: (l) => lines.push(l) });
    assert.equal(res.judgeClaimable, 0n);
    assert.match(lines.join("\n"), /peer bondOf ACL-denied/);
    assert.match(lines.join("\n"), /accruedDividendOf mid-cycle ACL-denied/);
    assert.match(lines.join("\n"), /slot13 .* ACL-denied/);
  });
});
