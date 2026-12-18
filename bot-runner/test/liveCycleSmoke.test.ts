import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Interface } from "ethers";
import {
  CYCLE_BIDS,
  CYCLE_DEPOSITS,
  DEFAULT_TOKEN,
  EXPECTED,
  RESUME_CIRCLE_1,
  ROUND_NOT_READY_SELECTOR,
  assertAutoFillEvents,
  expectAclDenied,
  fetchChainTimestamp,
  isRoundNotReadyError,
  parseCycleDurations,
  parseResumeEnv,
  planResume,
  waitForChainDeadline,
  type ResumeCircleState,
} from "../src/liveCycleSmoke.js";

void describe("live cycle smoke plan", () => {
  void it("plan arithmetic: deposits, ghost, winners, standing branches", () => {
    assert.deepEqual([...CYCLE_DEPOSITS], [450n, 450n, 450n, 410n]);
    // Bot3: 410 - 50 bond = 360 deposit; 4 rounds need 400, so the
    // final round auto-covers exactly 40 from bond: 50 -> 10, pot full.
    assert.equal(CYCLE_DEPOSITS[3] - 50n, 360n);
    assert.equal(50n - (400n - 360n), EXPECTED.bot3Bond);
    assert.equal(EXPECTED.bot3CleanStanding, false);
    assert.equal(EXPECTED.judgeCleanStanding, true);
    // Ghost: only bot1 in Round 1.
    assert.equal(CYCLE_BIDS[1][1], null);
    assert.equal(CYCLE_BIDS.flat().filter((b) => b === null).length, 1);
    // Winner rotation + judge dividend/claimable from known bids.
    assert.deepEqual([...EXPECTED.winners], [3, 0, 2, 1]);
    assert.equal(30n / 3n + 10n / 3n, EXPECTED.judgeDividend);
    assert.equal(400n - 25n + (25n - 8n * 3n), EXPECTED.judgeClaimable);
  });

  void it("durations default 180/600 and enforce smoke bounds", () => {
    assert.deepEqual(parseCycleDurations({}), { roundDuration: 180n, bondDuration: 600n });
    assert.deepEqual(
      parseCycleDurations({ AJO_ROUND_DURATION_SEC: "90", AJO_BOND_DURATION_SEC: "300" }),
      { roundDuration: 90n, bondDuration: 300n },
    );
    assert.throws(() => parseCycleDurations({ AJO_ROUND_DURATION_SEC: "30" }), /60\.\.86400/);
    assert.throws(() => parseCycleDurations({ AJO_BOND_DURATION_SEC: "60" }), /300\.\.86400/);
    assert.throws(() => parseCycleDurations({ AJO_ROUND_DURATION_SEC: "soon" }), /positive integer/);
  });

  void it("expectAclDenied passes only on true ACL denial", async () => {
    const lines: string[] = [];
    await expectAclDenied(
      "peer handle",
      async () => {
        throw new Error("NotEntitledError: lacks ACL permission");
      },
      (l) => lines.push(l),
    );
    assert.match(lines[0], /ACL DENIED PASS/);
    // Timeout/relayer errors are inconclusive, never proof.
    await assert.rejects(
      expectAclDenied("peer handle", async () => {
        throw new Error("request timeout");
      }, () => {}),
      /inconclusive/,
    );
    // A successful decrypt is a security failure.
    await assert.rejects(
      expectAclDenied("peer handle", async () => true, () => {}),
      /ACL FAIL/,
    );
  });

  void it("isRoundNotReadyError matches only that selector", () => {
    assert.equal(ROUND_NOT_READY_SELECTOR.length, 10);
    assert.equal(isRoundNotReadyError({ data: ROUND_NOT_READY_SELECTOR }), true);
    assert.equal(
      isRoundNotReadyError(new Error(`execution reverted, data=${ROUND_NOT_READY_SELECTOR}`)),
      true,
    );
    assert.equal(isRoundNotReadyError({ data: "0xdeadbeef" }), false);
    assert.equal(isRoundNotReadyError(new Error("network timeout")), false);
  });

  void it("assertAutoFillEvents requires both events for ghost member/round", () => {
    const abi = [
      "event MemberAutoFilled(address indexed member, uint256 indexed round)",
      "event RoundAutoFilled(uint256 indexed round, uint256 count)",
    ];
    const iface = new Interface(abi);
    const ajo = "0x1111111111111111111111111111111111111111";
    const bot1 = "0x2222222222222222222222222222222222222222";
    const mk = (name: string, args: unknown[]) => {
      const frag = iface.getEvent(name)!;
      const { topics, data } = iface.encodeEventLog(frag, args);
      return { address: ajo, topics, data };
    };
    const logs = [mk("MemberAutoFilled", [bot1, 1n]), mk("RoundAutoFilled", [1n, 1n])];
    assertAutoFillEvents(abi, ajo, logs, bot1, 1n);
    assert.throws(() => assertAutoFillEvents(abi, ajo, logs.slice(0, 1), bot1, 1n), /missing/);
    assert.throws(
      () => assertAutoFillEvents(abi, ajo, logs, "0x3333333333333333333333333333333333333333", 1n),
      /missing/,
    );
    assert.throws(() => assertAutoFillEvents(abi, ajo, logs, bot1, 2n), /missing/);
  });
});

const MEMBERS = [
  "0x1111111111111111111111111111111111111111",
  "0x2222222222222222222222222222222222222222",
  "0x3333333333333333333333333333333333333333",
  "0x4444444444444444444444444444444444444444",
];

/** Circle 1 exactly as the 17 Dec run left it: Round 1, bot1 ghosted. */
function circle1State(): ResumeCircleState {
  return {
    phase: 2,
    currentRound: 1n,
    bondsPosted: 4n,
    memberCount: 4n,
    members: [...MEMBERS],
    token: DEFAULT_TOKEN,
    contributionTarget: 100n,
    bondTarget: 50n,
    submissionsThisRound: 3n,
    submitted: [true, false, true, true],
    roundSettled: [true, false, false, false],
    potFullVerified: [true, false, false, false],
  };
}

void describe("live cycle resume + RPC wait", () => {
  void it("parseResumeEnv: fresh by default, circle 1 exact, rejects partial", () => {
    assert.equal(parseResumeEnv({}), null);
    assert.deepEqual(
      parseResumeEnv({
        AJO_RESUME_AJO: RESUME_CIRCLE_1.ajo,
        AJO_RESUME_CIRCLE_ID: "1",
      }),
      { ajoAddress: RESUME_CIRCLE_1.ajo, circleId: 1n },
    );
    assert.equal(RESUME_CIRCLE_1.ajo, "0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937");
    assert.throws(() => parseResumeEnv({ AJO_RESUME_CIRCLE_ID: "1" }), /without AJO_RESUME_AJO/);
    assert.throws(() => parseResumeEnv({ AJO_RESUME_AJO: "nope" }), /not a valid address/);
    assert.throws(
      () => parseResumeEnv({ AJO_RESUME_AJO: RESUME_CIRCLE_1.ajo, AJO_RESUME_CIRCLE_ID: "x" }),
      /non-negative integer/,
    );
  });

  void it("planResume accepts circle 1 Round 1 ghost state, no pending anchors", () => {
    assert.deepEqual(planResume(circle1State(), MEMBERS, DEFAULT_TOKEN), {
      startRound: 1,
      pendingAnchors: [],
      complete: false,
    });
    // Settled-but-unverified rounds become pending anchors.
    const unverified = circle1State();
    unverified.potFullVerified[0] = false;
    assert.deepEqual(planResume(unverified, MEMBERS, DEFAULT_TOKEN).pendingAnchors, [0]);
    // Complete circle resumes at the standing/grant stage.
    const done: ResumeCircleState = {
      ...circle1State(),
      phase: 3,
      currentRound: 4n,
      submissionsThisRound: 0n,
      submitted: [false, false, false, false],
      roundSettled: [true, true, true, true],
      potFullVerified: [true, true, false, false],
    };
    assert.deepEqual(planResume(done, MEMBERS, DEFAULT_TOKEN), {
      startRound: 4,
      pendingAnchors: [2, 3],
      complete: true,
    });
  });

  void it("planResume refuses wrong circle / ghost submitted / bad phase", () => {
    const wrongMember = circle1State();
    wrongMember.members[1] = MEMBERS[0];
    assert.throws(() => planResume(wrongMember, MEMBERS, DEFAULT_TOKEN), /members\[1\]/);
    const ghostIn = circle1State();
    ghostIn.submitted = [true, true, true, true];
    ghostIn.submissionsThisRound = 4n;
    assert.throws(() => planResume(ghostIn, MEMBERS, DEFAULT_TOKEN), /ghosts them/);
    const bonding = circle1State();
    bonding.phase = 1;
    assert.throws(() => planResume(bonding, MEMBERS, DEFAULT_TOKEN), /Active or Complete/);
    const wrongToken = circle1State();
    wrongToken.token = MEMBERS[0];
    assert.throws(() => planResume(wrongToken, MEMBERS, DEFAULT_TOKEN), /token=/);
    const unsettled = circle1State();
    unsettled.roundSettled[0] = false;
    assert.throws(() => planResume(unsettled, MEMBERS, DEFAULT_TOKEN), /roundSettled\[0\]/);
  });

  void it("fetchChainTimestamp picks newest sane sample, discards stale/dead", async () => {
    const nowSec = 1_797_548_502n;
    const reply = (ts: bigint) =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { timestamp: `0x${ts.toString(16)}` } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const fetchFn = async (url: string) => {
      if (url.endsWith("/dead")) throw new Error("The operation was aborted due to timeout");
      if (url.endsWith("/stale")) return reply(nowSec - 7_200n);
      if (url.endsWith("/lagging")) return reply(nowSec - 30n);
      return reply(nowSec - 2n);
    };
    const sample = await fetchChainTimestamp(
      ["https://x/dead", "https://x/stale", "https://x/lagging", "https://x/fresh"],
      { fetchFn, nowSec },
    );
    assert.equal(sample.timestamp, nowSec - 2n);
    assert.equal(sample.url, "https://x/fresh");
    await assert.rejects(
      fetchChainTimestamp(["https://x/dead", "https://x/stale"], { fetchFn, nowSec }),
      /no RPC endpoint answered/,
    );
  });

  void it("waitForChainDeadline tolerates RPC failures instead of aborting", async () => {
    // Regression: 17 Dec run died after 3 getBlock timeouts on one
    // endpoint while waiting for the Round 1 deadline.
    let clock = 0;
    const samples: (bigint | Error)[] = [
      new Error("request timeout"),
      new Error("request timeout"),
      1_000n,
      new Error("request timeout"),
      1_200n,
    ];
    const lines: string[] = [];
    const waited = await waitForChainDeadline({
      deadline: 1_100n,
      urls: ["https://unused"],
      log: (l) => lines.push(l),
      sampleFn: async () => {
        const next = samples.shift()!;
        if (next instanceof Error) throw next;
        return { timestamp: next, url: "https://x/fresh" };
      },
      sleepFn: async (ms) => {
        clock += ms;
      },
      nowMs: () => clock,
    });
    assert.equal(waited.chainNow, 1_200n);
    assert.equal(waited.failures, 3);
    assert.match(lines.join("\n"), /still waiting, circle is not spent/);
  });

  void it("waitForChainDeadline only throws on the overall timeout", async () => {
    let clock = 0;
    await assert.rejects(
      waitForChainDeadline({
        deadline: 9_999n,
        urls: ["https://unused"],
        maxWaitMs: 20_000,
        log: () => {},
        sampleFn: async () => {
          throw new Error("request timeout");
        },
        sleepFn: async (ms) => {
          clock += ms;
        },
        nowMs: () => clock,
      }),
      /timed out after 20s waiting for roundDeadline/,
    );
  });
});
