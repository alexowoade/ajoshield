import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Interface } from "ethers";
import { DEFAULT_TOKEN } from "../src/liveCycleSmoke.js";
import {
  BOND_EXPIRY_PLAN,
  DEADLINE_NOT_REACHED_SELECTOR,
  GHOST_BOTS,
  assertBondingExpiredEvent,
  classifyBondExpiryStage,
  isDeadlineNotReachedError,
  parseBondExpiryDurations,
  parseBondExpiryResumeEnv,
  planBondExpiryResume,
  type BondExpiryCircleState,
} from "../src/liveBondExpirySmoke.js";

const JUDGE = "0x1111111111111111111111111111111111111111";
const MEMBERS = [JUDGE, ...GHOST_BOTS];

function circleState(): BondExpiryCircleState {
  return {
    phase: 1,
    currentRound: 0n,
    bondsPosted: 1n,
    memberCount: 4n,
    members: [...MEMBERS],
    token: DEFAULT_TOKEN,
    contributionTarget: BOND_EXPIRY_PLAN.contributionTarget,
    bondTarget: BOND_EXPIRY_PLAN.bondTarget,
    bondDuration: 180n,
  };
}

void describe("live bonding-expiry smoke plan", () => {
  void it("plan arithmetic: 120 deposit = 50 bond + 70 surplus, reclaim 120", () => {
    assert.equal(BOND_EXPIRY_PLAN.bondTarget, 50n);
    assert.equal(BOND_EXPIRY_PLAN.surplusDeposit, 70n);
    assert.equal(BOND_EXPIRY_PLAN.totalDeposit, 120n);
    // postBondFromDeposit: bond = min(120, 50), deposit = 120 - 50.
    assert.equal(BOND_EXPIRY_PLAN.totalDeposit - BOND_EXPIRY_PLAN.bondTarget, 70n);
    // reclaimBond: claimable = 0 + bond 50 + surplus 70.
    assert.equal(
      BOND_EXPIRY_PLAN.bondTarget + BOND_EXPIRY_PLAN.surplusDeposit,
      BOND_EXPIRY_PLAN.totalDeposit,
    );
    assert.deepEqual([...GHOST_BOTS], [
      "0x5c6dA4F70fdBE0E265C382B123860e75757f72c8",
      "0x2271449e996f3eaF5277AdB1E8C2d6F264B91674",
      "0xe6FE2F4fCB8E6cbdfd8d2D3C5dF35E4a0D6EAC49",
    ]);
  });

  void it("durations default 180/180 and reject the too-tight 45s bond window", () => {
    assert.deepEqual(parseBondExpiryDurations({}), {
      roundDuration: 180n,
      bondDuration: 180n,
    });
    assert.deepEqual(
      parseBondExpiryDurations({
        AJO_ROUND_DURATION_SEC: "60",
        AJO_BOND_DURATION_SEC: "120",
      }),
      { roundDuration: 60n, bondDuration: 120n },
    );
    // 45s leaves deposit + postBond + guard no margin on seed RPCs.
    assert.throws(
      () => parseBondExpiryDurations({ AJO_BOND_DURATION_SEC: "45" }),
      /120\.\.3600/,
    );
    assert.throws(
      () => parseBondExpiryDurations({ AJO_BOND_DURATION_SEC: "7200" }),
      /120\.\.3600/,
    );
    assert.throws(
      () => parseBondExpiryDurations({ AJO_ROUND_DURATION_SEC: "soon" }),
      /positive integer/,
    );
  });

  void it("isDeadlineNotReachedError matches only that selector", () => {
    assert.equal(DEADLINE_NOT_REACHED_SELECTOR.length, 10);
    assert.equal(isDeadlineNotReachedError({ data: DEADLINE_NOT_REACHED_SELECTOR }), true);
    assert.equal(
      isDeadlineNotReachedError(
        new Error(`execution reverted, data=${DEADLINE_NOT_REACHED_SELECTOR}`),
      ),
      true,
    );
    // Any-revert must not pass the early-expire guard.
    assert.equal(isDeadlineNotReachedError({ data: "0xdeadbeef" }), false);
    assert.equal(isDeadlineNotReachedError(new Error("network timeout")), false);
    assert.equal(isDeadlineNotReachedError(new Error("WrongPhase()")), false);
  });

  void it("assertBondingExpiredEvent requires BondingExpired(1) from the circle", () => {
    const abi = ["event BondingExpired(uint256 bondsPosted)"];
    const iface = new Interface(abi);
    const ajo = "0x2222222222222222222222222222222222222222";
    const mk = (address: string, bondsPosted: bigint) => {
      const frag = iface.getEvent("BondingExpired")!;
      const { topics, data } = iface.encodeEventLog(frag, [bondsPosted]);
      return { address, topics, data };
    };
    assertBondingExpiredEvent(abi, ajo, [mk(ajo, 1n)], 1n);
    assert.throws(() => assertBondingExpiredEvent(abi, ajo, [mk(ajo, 0n)], 1n), /missing/);
    assert.throws(
      () =>
        assertBondingExpiredEvent(
          abi,
          ajo,
          [mk("0x3333333333333333333333333333333333333333", 1n)],
          1n,
        ),
      /missing/,
    );
    assert.throws(() => assertBondingExpiredEvent(abi, ajo, [], 1n), /missing/);
  });
});

void describe("live bonding-expiry resume + stage classifier", () => {
  void it("parseBondExpiryResumeEnv: fresh by default, rejects partial", () => {
    assert.equal(parseBondExpiryResumeEnv({}), null);
    const ajo = "0x2222222222222222222222222222222222222222";
    assert.deepEqual(
      parseBondExpiryResumeEnv({
        AJO_BOND_EXPIRY_RESUME_AJO: ajo,
        AJO_BOND_EXPIRY_RESUME_CIRCLE_ID: "2",
      }),
      { ajoAddress: ajo, circleId: 2n },
    );
    assert.throws(
      () => parseBondExpiryResumeEnv({ AJO_BOND_EXPIRY_RESUME_CIRCLE_ID: "2" }),
      /without AJO_BOND_EXPIRY_RESUME_AJO/,
    );
    assert.throws(
      () => parseBondExpiryResumeEnv({ AJO_BOND_EXPIRY_RESUME_AJO: "nope" }),
      /not a valid address/,
    );
    assert.throws(
      () =>
        parseBondExpiryResumeEnv({
          AJO_BOND_EXPIRY_RESUME_AJO: ajo,
          AJO_BOND_EXPIRY_RESUME_CIRCLE_ID: "x",
        }),
      /non-negative integer/,
    );
  });

  void it("planBondExpiryResume accepts Bonding/Aborted judge-only-bond circles", () => {
    assert.deepEqual(planBondExpiryResume(circleState(), MEMBERS, DEFAULT_TOKEN), {
      phase: 1,
      bondsPosted: 1n,
    });
    const aborted = { ...circleState(), phase: 4 };
    assert.deepEqual(planBondExpiryResume(aborted, MEMBERS, DEFAULT_TOKEN), {
      phase: 4,
      bondsPosted: 1n,
    });
    const unbonded = { ...circleState(), bondsPosted: 0n };
    assert.deepEqual(planBondExpiryResume(unbonded, MEMBERS, DEFAULT_TOKEN), {
      phase: 1,
      bondsPosted: 0n,
    });
  });

  void it("planBondExpiryResume refuses wrong circle / phase / bonds", () => {
    const wrongMember = circleState();
    wrongMember.members[1] = JUDGE;
    assert.throws(
      () => planBondExpiryResume(wrongMember, MEMBERS, DEFAULT_TOKEN),
      /members\[1\]/,
    );
    const active = { ...circleState(), phase: 2, bondsPosted: 4n };
    assert.throws(
      () => planBondExpiryResume(active, MEMBERS, DEFAULT_TOKEN),
      /Bonding or Aborted/,
    );
    const complete = { ...circleState(), phase: 3, currentRound: 4n };
    assert.throws(
      () => planBondExpiryResume(complete, MEMBERS, DEFAULT_TOKEN),
      /Bonding or Aborted/,
    );
    const twoBonds = { ...circleState(), bondsPosted: 2n };
    assert.throws(
      () => planBondExpiryResume(twoBonds, MEMBERS, DEFAULT_TOKEN),
      /bondsPosted=2/,
    );
    const wrongToken = { ...circleState(), token: JUDGE };
    assert.throws(
      () => planBondExpiryResume(wrongToken, MEMBERS, DEFAULT_TOKEN),
      /token=/,
    );
    const longBond = { ...circleState(), bondDuration: 86_400n };
    assert.throws(
      () => planBondExpiryResume(longBond, MEMBERS, DEFAULT_TOKEN),
      /bondDuration=86400/,
    );
  });

  void it("classifyBondExpiryStage walks every exact stage", () => {
    const at = (
      phase: number,
      bondsPosted: bigint,
      bond: bigint,
      deposit: bigint,
      claimable: bigint,
    ) => classifyBondExpiryStage({ phase, bondsPosted, bond, deposit, claimable });
    assert.equal(at(1, 0n, 0n, 0n, 0n), "needs-deposit");
    assert.equal(at(1, 0n, 0n, 120n, 0n), "needs-bond");
    assert.equal(at(1, 1n, 50n, 70n, 0n), "bonded");
    assert.equal(at(4, 1n, 50n, 70n, 0n), "aborted-needs-reclaim");
    assert.equal(at(4, 1n, 0n, 0n, 120n), "aborted-needs-withdraw");
    assert.equal(at(4, 1n, 0n, 0n, 0n), "recovered");
    // Bond never posted: recoverable, but the 50/70 split is unproven.
    assert.equal(at(4, 0n, 0n, 120n, 0n), "recovery-only");
    assert.equal(at(4, 0n, 0n, 0n, 120n), "recovery-only");
  });

  void it("classifyBondExpiryStage refuses off-plan encrypted state", () => {
    const at = (
      phase: number,
      bondsPosted: bigint,
      bond: bigint,
      deposit: bigint,
      claimable: bigint,
    ) => classifyBondExpiryStage({ phase, bondsPosted, bond, deposit, claimable });
    // Double deposit (240) must never be guessed into a bond/reclaim.
    assert.throws(() => at(1, 0n, 0n, 240n, 0n), /off-plan/);
    assert.throws(() => at(1, 1n, 50n, 190n, 0n), /off-plan/);
    // Partial withdraw / partial reclaim states are not this plan.
    assert.throws(() => at(4, 1n, 0n, 0n, 60n), /off-plan/);
    assert.throws(() => at(4, 1n, 25n, 70n, 25n), /off-plan/);
    // Active/Complete circles belong to the live-cycle smoke.
    assert.throws(() => at(2, 4n, 50n, 350n, 0n), /off-plan/);
    assert.throws(() => at(3, 4n, 50n, 0n, 376n), /off-plan/);
  });
});
