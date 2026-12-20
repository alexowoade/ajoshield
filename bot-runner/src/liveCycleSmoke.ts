/**
 * Full live v2 cycle smoke on BSC testnet (chain 97), one process.
 * Closes the two live proofs Round 0 cannot show:
 *
 *   1. Liveness auto-fill: bot1 ghosts Round 1 (3/4 submitted).
 *      settleRound() must revert RoundNotReady before roundDeadline;
 *      after the deadline the judge settles and bot1 is auto-filled
 *      homomorphically (MemberAutoFilled + RoundAutoFilled events),
 *      then verifyPotFull(1) anchors the pot-full proof on-chain.
 *   2. Phase.Complete cleanStanding, both branches: bot3 deposits
 *      410 instead of 450, so Round 3 silently auto-covers 40 from
 *      its bond (50 -> 10) and its cleanStanding decrypts false;
 *      the judge's bond is untouched, cleanStanding decrypts true,
 *      accrued dividend unlocks, and grantStandingProof(bot2) lets
 *      bot2 decrypt ONLY that one bit (denied before the grant, and
 *      bondOf(judge) stays denied after it). The grant is permanent
 *      in this ACL model; it reveals exactly one boolean.
 *
 * Circle is created through the deployed AjoShieldFactory against
 * the deployed AjoTestToken (faucet path; canonical cUSDCMock has
 * no faucet and is NOT exercised here). Members are
 * [judge=ajoshield_deployer, bot1, bot2, bot3], contribution 100,
 * bond 50. Winner rotation by the known demo bids is
 * bot3, judge, bot2, bot1; only the judge's own balances and the
 * two standing bits are decrypted, with each member's own signer.
 * Demo amounts are public by construction (faucetMint is plaintext);
 * this proves mechanics, not secrecy of these particular values.
 *
 * Deliberately reuses the proven live-round machinery instead of a
 * standalone script: RPC probe before password prompts (rpc.ts),
 * masked keystore loading (keystore.ts), signer-bound SDK user
 * decryption with strict ACL classification (fheAdapter.ts),
 * per-wallet nonce queues (botQueue.ts), pinned gas limits
 * (runner.ts GAS_LIMITS / BSC_TESTNET_GAS), and verifyPotFullOnChain
 * (liveRound.ts). A pasted standalone version had an invalid SDK
 * config ({provider, signer} raw ethers objects), passed ACL checks
 * on ANY error including timeouts, read the factory circle by a
 * racy circleCount index, and reinvented RPC/keystore handling
 * without timeouts or balance floors.
 *
 * Env (public values only): AJO_TOKEN_ADDRESS, AJO_FACTORY_ADDRESS,
 * AJO_ROUND_DURATION_SEC (default 180, min 60), AJO_BOND_DURATION_SEC
 * (default 600, min 300), BOT_SHARED_PASSWORD=1, BSC_TESTNET_RPC_URL.
 * Round duration defaults to 180s, not 90s: bid encryption is
 * parallel but warm encrypts measured ~9s and seed RPCs are flaky,
 * and the early-settle-revert proof needs real margin inside the
 * window. The cost is a longer Round 1 deadline wait.
 *
 * Resume (17 Dec 2026): the first live run created factory circle 1
 * (0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937), settled Round 0,
 * anchored verifyPotFull(0), submitted 3/4 in Round 1 with bot1
 * ghosted, proved the early settle reverts RoundNotReady, then died
 * in the deadline wait when its single chosen RPC endpoint timed
 * out on getBlock("latest") three times. That circle is NOT spent:
 * AJO_RESUME_AJO=<ajo> (optional AJO_RESUME_CIRCLE_ID=<id>) resumes
 * from the on-chain state instead of creating a new circle. Resume
 * validates members/token/targets/bonds/phase/round/submitted flags
 * against this plan before sending anything, submits only missing
 * planned bids (the ghost never submits), anchors any settled but
 * unverified rounds, and is idempotent at Phase.Complete (including
 * an already-granted standing proof). `npm run live-cycle-resume`
 * bakes in circle 1. The deadline wait now polls block timestamps
 * across ALL candidate endpoints and never aborts on RPC failure
 * (only on a generous overall timeout, with a resume hint); before
 * the post-deadline settle the tx endpoint is re-probed and signers
 * are reconnected if a healthier endpoint won, because fixing only
 * the wait would leave the settle tx on the dead endpoint. Settle
 * and submit failures likewise rotate endpoint and check on-chain
 * state before any retry, so a tx that landed despite a timeout is
 * never blindly resent. Anchoring is deferred until after the next
 * round's bids are in, so a slow public decrypt cannot eat a round
 * window; late submissions are contract-legal in any case.
 *
 * Secrets: keystore passwords are prompted on a masked TTY only.
 * Failure after "[factory]" prints no longer spends the circle:
 * rerun with AJO_RESUME_AJO set to the printed ajo address.
 */
import { Contract, Interface, formatEther, id, type Signer } from "ethers";
import { fileURLToPath } from "node:url";
import { BotTxQueue } from "./botQueue.js";
import {
  ZamaFheSdkAdapter,
  assertAddress,
  assertHandle,
  isAclDenial,
  type HexBytes,
} from "./fheAdapter.js";
import { loadBotKeystores, loadKeystores, type LoadedBot } from "./keystore.js";
import { PHASES, assertBalanceFloors, verifyPotFullOnChain } from "./liveRound.js";
import { createBscProvider, pickRpcUrl, resolveRpcUrls, retryRead } from "./rpc.js";
import {
  BSC_TESTNET_CHAIN_ID,
  BSC_TESTNET_GAS,
  GAS_LIMITS,
  ajoCapabilities,
  allOrThrow,
  buildCreateCircleArgs,
  ajoFunctionInputs,
  loadArtifacts,
  parseFactoryCircleCreated,
} from "./runner.js";

export const DEFAULT_TOKEN = "0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B";
export const DEFAULT_FACTORY = "0x8A9D00936E2a55923A3E1C1d9b77f44382B4d4BC";
/** Sepolia lookalike: zero code on chain 97, never a valid token here. */
export const SEPOLIA_CUSDC_MOCK = "0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639";
/**
 * Factory circle 1 from the 17 Dec 2026 run that died in the Round 1
 * deadline wait (Round 0 settled + verified, 3/4 submitted in
 * Round 1, bot1 ghosted, early-settle RoundNotReady already proven
 * in that run's log). Public addresses only.
 */
export const RESUME_CIRCLE_1 = {
  circleId: 1n,
  ajo: "0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937",
} as const;

export const CONTRIBUTION_TARGET = 100n;
export const BOND_TARGET = 50n;
/** [judge, bot1, bot2, bot3]; bot3 short by 40 to force auto-cover. */
export const CYCLE_DEPOSITS = [450n, 450n, 450n, 410n] as const;
/** Bids per round by member index; bot1 (index 1) ghosts Round 1. */
export const CYCLE_BIDS: readonly (readonly (bigint | null)[])[] = [
  [20n, 10n, 0n, 30n],
  [25n, null, 5n, 0n],
  [15n, 0n, 10n, 0n],
  [0n, 0n, 0n, 0n],
];
export const GHOST_MEMBER_INDEX = 1;
export const GHOST_ROUND = 1;

/**
 * Deterministic outcomes of the plan above (contract arithmetic:
 * earliest highest eligible bid wins, already-won bids clamp to 0,
 * dividend = winningBid / 3 floored, payout = pot - bid + remainder).
 * Winners: R0 bot3 (30), R1 judge (25), R2 bot2 (10; judge's 15 is
 * clamped), R3 bot1 (all zero, first eligible). Judge dividend:
 * 10 (R0) + 0 + 3 (R2) + 0 = 13. Judge claimable: R1 payout
 * 400 - 25 + 1 = 376. Bot3 bond: 50 - 40 auto-cover = 10.
 */
export const EXPECTED = {
  winners: [3, 0, 2, 1],
  judgeClaimable: 376n,
  judgeBond: 50n,
  judgeDividend: 13n,
  judgeCleanStanding: true,
  bot3Bond: 10n,
  bot3CleanStanding: false,
} as const;

/** Balance floors (wei): factory + settles make bot1 the big spender. */
export const CYCLE_MIN_WEI = {
  judge: 20_000_000_000_000_000n, // 0.02 tBNB
  bot1: 40_000_000_000_000_000n, // 0.04: factory create upfront 8M*2gwei=0.016
  bot: 20_000_000_000_000_000n, // 0.02
} as const;

/** Resume floors: no factory create, no faucet/deposit/bond left. */
export const CYCLE_RESUME_MIN_WEI = {
  judge: 15_000_000_000_000_000n, // 0.015: Round 1 settle + grant
  bot1: 15_000_000_000_000_000n, // 0.015: settles + verifyPotFull anchors
  bot: 10_000_000_000_000_000n, // 0.01: remaining bid submissions
} as const;

export function parseCycleDurations(env: NodeJS.ProcessEnv = process.env): {
  roundDuration: bigint;
  bondDuration: bigint;
} {
  const parse = (name: string, raw: string | undefined, fallback: bigint, min: bigint) => {
    if (raw === undefined || raw === "") return fallback;
    if (!/^\d+$/.test(raw.trim())) {
      throw new Error(`${name} must be a positive integer number of seconds, got "${raw}"`);
    }
    const value = BigInt(raw.trim());
    if (value < min || value > 86_400n) {
      throw new Error(`${name} must be ${min}..86400 seconds for this smoke, got ${value}`);
    }
    return value;
  };
  return {
    roundDuration: parse("AJO_ROUND_DURATION_SEC", env.AJO_ROUND_DURATION_SEC, 180n, 60n),
    bondDuration: parse("AJO_BOND_DURATION_SEC", env.AJO_BOND_DURATION_SEC, 600n, 300n),
  };
}

/** Resume target from env; both values are public on-chain ids. */
export function parseResumeEnv(env: NodeJS.ProcessEnv = process.env): {
  ajoAddress: string;
  circleId: bigint | null;
} | null {
  const rawAjo = env.AJO_RESUME_AJO?.trim();
  const rawId = env.AJO_RESUME_CIRCLE_ID?.trim();
  if (!rawAjo && !rawId) return null;
  if (!rawAjo) throw new Error("AJO_RESUME_CIRCLE_ID set without AJO_RESUME_AJO");
  const ajoAddress = assertAddress(rawAjo, "AJO_RESUME_AJO");
  let circleId: bigint | null = null;
  if (rawId) {
    if (!/^\d+$/.test(rawId)) {
      throw new Error(`AJO_RESUME_CIRCLE_ID must be a non-negative integer, got "${rawId}"`);
    }
    circleId = BigInt(rawId);
  }
  return { ajoAddress, circleId };
}

export interface ResumeCircleState {
  phase: number;
  currentRound: bigint;
  bondsPosted: bigint;
  memberCount: bigint;
  members: string[];
  token: string;
  contributionTarget: bigint;
  bondTarget: bigint;
  submissionsThisRound: bigint;
  submitted: boolean[];
  roundSettled: boolean[];
  potFullVerified: boolean[];
}

/**
 * Validate an existing circle against this smoke's exact plan before
 * resuming it. Anything unexpected refuses: resuming the wrong
 * circle (or one whose bids were not this plan's) would silently
 * invalidate the expected standing/dividend arithmetic.
 */
export function planResume(
  state: ResumeCircleState,
  expectedMembers: readonly string[],
  expectedToken: string,
): { startRound: number; pendingAnchors: number[]; complete: boolean } {
  const fail = (why: string): never => {
    throw new Error(`resume refused: ${why}`);
  };
  if (state.memberCount !== 4n || state.members.length !== 4) {
    fail(`memberCount=${state.memberCount}, expected 4`);
  }
  for (let i = 0; i < 4; i++) {
    if (state.members[i].toLowerCase() !== expectedMembers[i].toLowerCase()) {
      fail(`members[${i}]=${state.members[i]}, expected ${expectedMembers[i]}`);
    }
  }
  if (state.token.toLowerCase() !== expectedToken.toLowerCase()) {
    fail(`token=${state.token}, expected ${expectedToken}`);
  }
  if (state.contributionTarget !== CONTRIBUTION_TARGET || state.bondTarget !== BOND_TARGET) {
    fail(
      `targets contribution=${state.contributionTarget} bond=${state.bondTarget}, ` +
        `expected ${CONTRIBUTION_TARGET}/${BOND_TARGET}`,
    );
  }
  if (state.bondsPosted !== 4n) fail(`bondsPosted=${state.bondsPosted}, expected 4`);
  const complete = state.phase === 3;
  if (state.phase !== 2 && !complete) {
    fail(`phase=${PHASES[state.phase] ?? state.phase}, expected Active or Complete`);
  }
  if (complete && state.currentRound !== 4n) {
    fail(`Complete but currentRound=${state.currentRound}, expected 4`);
  }
  if (!complete && (state.currentRound < 0n || state.currentRound > 3n)) {
    fail(`Active but currentRound=${state.currentRound}, expected 0..3`);
  }
  const settledThrough = complete ? 4 : Number(state.currentRound);
  for (let r = 0; r < 4; r++) {
    if (r < settledThrough && !state.roundSettled[r]) fail(`roundSettled[${r}]=false`);
    if (r >= settledThrough && state.roundSettled[r]) {
      fail(`roundSettled[${r}]=true but currentRound=${state.currentRound}`);
    }
  }
  if (!complete) {
    const submittedCount = state.submitted.filter(Boolean).length;
    if (BigInt(submittedCount) !== state.submissionsThisRound) {
      fail(
        `submitted flags=${submittedCount} but submissionsThisRound=${state.submissionsThisRound}`,
      );
    }
    const round = Number(state.currentRound);
    for (let i = 0; i < 4; i++) {
      if (state.submitted[i] && CYCLE_BIDS[round][i] === null) {
        fail(`member ${i} already submitted in round ${round} but the plan ghosts them`);
      }
    }
  }
  return {
    startRound: settledThrough,
    pendingAnchors: [0, 1, 2, 3].filter(
      (r) => state.roundSettled[r] && !state.potFullVerified[r],
    ),
    complete,
  };
}

/**
 * Strict ACL-denial assertion: only a true entitlement denial passes.
 * A successful decrypt is a security failure; a timeout/relayer error
 * is inconclusive and also fails (never counts as proof).
 */
export async function expectAclDenied(
  label: string,
  fn: () => Promise<unknown>,
  log: (line: string) => void = console.log,
): Promise<void> {
  const t = Date.now();
  try {
    const leaked = await fn();
    throw new Error(`ACL FAIL: ${label} decrypted unexpectedly (value=${String(leaked)})`);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("ACL FAIL")) throw err;
    if (!isAclDenial(err)) {
      throw new Error(
        `${label} check inconclusive (not an ACL denial): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    log(`[ACL DENIED PASS] ${label} (${Date.now() - t} ms)`);
  }
}

export const ROUND_NOT_READY_SELECTOR = id("RoundNotReady()").slice(0, 10).toLowerCase();

/** True only for the contract's RoundNotReady() custom error. */
export function isRoundNotReadyError(err: unknown): boolean {
  const e = err as { data?: unknown; message?: string } | null;
  const data = typeof e?.data === "string" ? e.data.toLowerCase() : "";
  if (data.startsWith(ROUND_NOT_READY_SELECTOR)) return true;
  return (e?.message ?? "").toLowerCase().includes(ROUND_NOT_READY_SELECTOR);
}

export interface ReceiptLog {
  address: string;
  topics: readonly string[];
  data: string;
}

/** Assert MemberAutoFilled(member, round) + RoundAutoFilled(round, 1). */
export function assertAutoFillEvents(
  ajoAbi: ConstructorParameters<typeof Interface>[0],
  ajoAddress: string,
  logs: readonly ReceiptLog[],
  member: string,
  round: bigint,
): void {
  const iface = new Interface(ajoAbi);
  let memberFilled = false;
  let roundFilled = false;
  for (const log of logs) {
    if (log.address.toLowerCase() !== ajoAddress.toLowerCase()) continue;
    let parsed;
    try {
      parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      continue;
    }
    if (
      parsed?.name === "MemberAutoFilled" &&
      String(parsed.args.member).toLowerCase() === member.toLowerCase() &&
      BigInt(parsed.args.round) === round
    ) {
      memberFilled = true;
    }
    if (
      parsed?.name === "RoundAutoFilled" &&
      BigInt(parsed.args.round) === round &&
      BigInt(parsed.args.count) === 1n
    ) {
      roundFilled = true;
    }
  }
  if (!memberFilled || !roundFilled) {
    throw new Error(
      `auto-fill events missing (MemberAutoFilled=${memberFilled} RoundAutoFilled=${roundFilled})`,
    );
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ChainTimeSample {
  timestamp: bigint;
  url: string;
}

type RpcFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Latest block timestamp from ANY candidate endpoint (parallel).
 * The 17 Dec failure was one endpoint timing out on getBlock while
 * others were healthy, so the wait must not depend on the single
 * endpoint chosen for txs. Samples are sanity-bounded against wall
 * clock (stale or wrong-chain endpoints are discarded, never
 * trusted) and the newest sane sample wins. Throws only when every
 * endpoint failed; callers in the deadline wait treat that as
 * "keep waiting", not as a fatal error.
 */
export async function fetchChainTimestamp(
  urls: readonly string[],
  opts: { fetchFn?: RpcFetch; timeoutMs?: number; nowSec?: bigint } = {},
): Promise<ChainTimeSample> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 6_000;
  const nowSec = opts.nowSec ?? BigInt(Math.floor(Date.now() / 1000));
  const results = await Promise.allSettled(
    urls.map(async (url): Promise<ChainTimeSample> => {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_getBlockByNumber",
          params: ["latest", false],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as {
        result?: { timestamp?: string } | null;
        error?: { message?: string };
      };
      const ts = body.result?.timestamp;
      if (body.error || !ts) throw new Error(body.error?.message ?? "no block result");
      const timestamp = BigInt(ts);
      if (timestamp < nowSec - 3_600n || timestamp > nowSec + 300n) {
        throw new Error(`stale/implausible block timestamp ${timestamp} (wall ${nowSec})`);
      }
      return { timestamp, url };
    }),
  );
  const ok = results
    .filter((r): r is PromiseFulfilledResult<ChainTimeSample> => r.status === "fulfilled")
    .map((r) => r.value)
    .sort((a, b) => (a.timestamp > b.timestamp ? -1 : 1));
  if (!ok.length) {
    const why = results
      .map((r, i) => `${urls[i]}: ${r.status === "rejected" ? (r.reason as Error).message : "?"}`)
      .join("; ");
    throw new Error(`no RPC endpoint answered eth_getBlockByNumber (${why})`);
  }
  return ok[0];
}

/**
 * Wait until on-chain time reaches deadline + buffer. RPC failures
 * are logged and retried, never fatal: the previous version aborted
 * the whole run after 3 timeouts on one endpoint, stranding a live
 * circle mid-round. Only a generous overall timeout throws, and the
 * caller turns that into a resume hint (the circle stays resumable).
 */
export async function waitForChainDeadline(params: {
  deadline: bigint;
  urls: readonly string[];
  bufferSec?: bigint;
  maxWaitMs?: number;
  /** Log prefix; the bonding-expiry smoke passes "[bonding]". */
  label?: string;
  /** Deadline name for the timeout message. */
  deadlineName?: string;
  log?: (line: string) => void;
  sampleFn?: () => Promise<ChainTimeSample>;
  sleepFn?: (ms: number) => Promise<void>;
  nowMs?: () => number;
}): Promise<{ chainNow: bigint; url: string; polls: number; failures: number }> {
  const log = params.log ?? console.log;
  const label = params.label ?? "[round 1]";
  const deadlineName = params.deadlineName ?? "roundDeadline";
  const bufferSec = params.bufferSec ?? 3n;
  const maxWaitMs = params.maxWaitMs ?? 900_000;
  const sampleFn = params.sampleFn ?? (() => fetchChainTimestamp(params.urls));
  const sleepFn = params.sleepFn ?? sleep;
  const nowMs = params.nowMs ?? Date.now;
  const start = nowMs();
  let polls = 0;
  let failures = 0;
  let lastFailureLog = 0;
  for (;;) {
    polls++;
    let remainingSec: number | null = null;
    try {
      const sample = await sampleFn();
      if (sample.timestamp >= params.deadline + bufferSec) {
        return { chainNow: sample.timestamp, url: sample.url, polls, failures };
      }
      remainingSec = Number(params.deadline + bufferSec - sample.timestamp);
      log(`${label} waiting for deadline (${remainingSec}s on-chain remaining)...`);
    } catch (err) {
      failures++;
      if (nowMs() - lastFailureLog >= 30_000 || failures === 1) {
        lastFailureLog = nowMs();
        log(
          `${label} RPC wait: all endpoints failed (${err instanceof Error ? err.message : String(err)}); ` +
            `still waiting, circle is not spent`,
        );
      }
    }
    if (nowMs() - start > maxWaitMs) {
      throw new Error(
        `timed out after ${Math.round(maxWaitMs / 1000)}s waiting for ${deadlineName} ` +
          `${params.deadline} (${polls} polls, ${failures} RPC failures)`,
      );
    }
    const napMs =
      remainingSec === null ? 5_000 : Math.min(Math.max(remainingSec * 1000, 3_000), 15_000);
    await sleepFn(napMs);
  }
}

async function main(): Promise<void> {
  // Probe RPC BEFORE password prompts (17 Dec post-password hang).
  const rpcUrls = resolveRpcUrls();
  let rpcUrl = await pickRpcUrl(rpcUrls, { log: console.log });
  const tokenAddress = assertAddress(process.env.AJO_TOKEN_ADDRESS ?? DEFAULT_TOKEN, "AJO_TOKEN_ADDRESS");
  const factoryAddress = assertAddress(
    process.env.AJO_FACTORY_ADDRESS ?? DEFAULT_FACTORY,
    "AJO_FACTORY_ADDRESS",
  );
  if (tokenAddress.toLowerCase() === SEPOLIA_CUSDC_MOCK.toLowerCase()) {
    throw new Error("AJO_TOKEN_ADDRESS is the Sepolia cUSDCMock lookalike (zero code on chain 97); refusing");
  }
  const resume = parseResumeEnv();
  const { roundDuration, bondDuration } = parseCycleDurations();

  let provider = createBscProvider(rpcUrl);
  if ((await retryRead("getNetwork", () => provider.getNetwork())).chainId !== BSC_TESTNET_CHAIN_ID) {
    throw new Error("Expected BSC testnet (97)");
  }
  const artifacts = await loadArtifacts();
  const caps = ajoCapabilities(artifacts.ajoAbi);
  if (!artifacts.factoryAbi) throw new Error("AjoShieldFactory artifact missing; run npm run compile in repo root");
  if (!caps.hasVerifyPotFull || !caps.hasCleanStanding || !caps.hasDeadlines || !caps.hasAutoFill) {
    throw new Error("Loaded AjoShield artifact is not v2 (verifyPotFull/cleanStanding/deadlines/autoFill missing)");
  }
  const codeChecks: [string, string][] = [
    ["token", tokenAddress],
    ["factory", factoryAddress],
  ];
  if (resume) codeChecks.push(["resume ajo", resume.ajoAddress]);
  for (const [label, addr] of codeChecks) {
    const code = await retryRead(`getCode ${label}`, () => provider.getCode(addr));
    if (code === "0x") throw new Error(`${label} ${addr} has no code on chain 97`);
  }

  const [judge] = await loadKeystores(provider, ["ajoshield_deployer"]);
  const bots = await loadBotKeystores(provider, ["bot1", "bot2", "bot3"], {
    keystoreDir: process.env.BOT_KEYSTORE_DIR || undefined,
    sharedPassword: process.env.BOT_SHARED_PASSWORD === "1",
  });
  let members: LoadedBot[] = [judge, ...bots];
  const labels = ["judge", "bot1", "bot2", "bot3"];
  if (new Set(members.map((m) => m.address.toLowerCase())).size !== 4) {
    throw new Error("judge and bots must be 4 distinct addresses");
  }
  const floors = resume ? CYCLE_RESUME_MIN_WEI : CYCLE_MIN_WEI;
  const balances = [];
  for (let i = 0; i < members.length; i++) {
    balances.push({
      name: labels[i],
      address: members[i].address,
      balanceWei: await retryRead(`getBalance ${labels[i]}`, () => provider.getBalance(members[i].address)),
      minWei: i === 0 ? floors.judge : i === 1 ? floors.bot1 : floors.bot,
    });
  }
  for (const r of balances) console.log(`[balance] ${r.name} ${r.address} ${formatEther(r.balanceWei)} tBNB`);
  assertBalanceFloors(balances);

  const fhe = new ZamaFheSdkAdapter({ chainId: 97, rpcUrl });
  await fhe.init();
  console.log("[warmup] first encrypt verifying Zama KMS keys, ~30-90s...");
  const coldMs = await fhe.warmup({ contractAddress: tokenAddress, userAddress: members[0].address });
  console.log(`[timing] cold encrypt incl KMS verify: ${coldMs} ms`);

  let queues = members.map(
    (m) => new BotTxQueue({ name: m.name, address: m.address, signer: m.signer }),
  );
  const ov = (nonce: number, gasLimit: bigint) => ({ nonce, ...BSC_TESTNET_GAS, gasLimit });
  const tokenBy = (signer: Signer) => new Contract(tokenAddress, artifacts.tokenAbi, signer);
  const ajoBy = (signer: Signer) => new Contract(ajoAddress, artifacts.ajoAbi, signer);

  let ajoAddress = resume?.ajoAddress ?? "";
  let circleId: bigint | null = resume?.circleId ?? null;
  let ajo: Contract | null = resume ? new Contract(ajoAddress, artifacts.ajoAbi, provider) : null;
  let startRound = 0;
  let pendingAnchors: number[] = [];
  let onChainRoundDuration = roundDuration;
  let autoFillTx = "";
  let finalSettleTx = "";
  let grantTx = "";
  let earlySettleProof = "not-in-this-run";

  const resumeHint = () =>
    ajoAddress
      ? `circle is resumable, rerun with AJO_RESUME_AJO=${ajoAddress}` +
        (circleId !== null ? ` AJO_RESUME_CIRCLE_ID=${circleId}` : "") +
        ` BOT_SHARED_PASSWORD=1 npm run live-cycle`
      : "no circle created yet; rerun fresh";

  /**
   * Re-probe every endpoint and reconnect signers/queues/reads if a
   * healthier endpoint wins. Only called when no tx is in flight, so
   * fresh queues resyncing nonces from chain is safe. The FHE adapter
   * keeps its original endpoint (KMS key cache); encrypt/decrypt go
   * through the relayer, and bids are submitted before anchoring so
   * a slow decrypt cannot eat a round window.
   */
  const rotateRpc = async (reason: string): Promise<boolean> => {
    let next: string;
    try {
      next = await pickRpcUrl(rpcUrls, { log: console.log });
    } catch (err) {
      console.log(
        `[rpc] rotate (${reason}): no healthy endpoint (${err instanceof Error ? err.message : String(err)}); keeping ${rpcUrl}`,
      );
      return false;
    }
    if (next === rpcUrl) {
      console.log(`[rpc] rotate (${reason}): ${rpcUrl} still healthiest`);
      return true;
    }
    console.log(`[rpc] rotate (${reason}): ${rpcUrl} -> ${next}`);
    rpcUrl = next;
    provider = createBscProvider(rpcUrl);
    members = members.map((m) => ({ ...m, signer: m.signer.connect(provider) }));
    queues = members.map(
      (m) => new BotTxQueue({ name: m.name, address: m.address, signer: m.signer }),
    );
    if (ajoAddress) ajo = new Contract(ajoAddress, artifacts.ajoAbi, provider);
    return true;
  };

  /** Plain read with retry, then one endpoint rotation + retry. */
  const read = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await retryRead(label, fn, 2);
    } catch (err) {
      console.log(`[rpc] read ${label} failed (${err instanceof Error ? err.message : String(err)}); rotating`);
      await rotateRpc(`read ${label}`);
      return retryRead(label, fn, 2);
    }
  };

  const submittedFlags = async (): Promise<boolean[]> => {
    const flags: boolean[] = [];
    for (const m of members) {
      flags.push(Boolean(await read(`submittedThisRound ${m.name}`, () => ajo!.submittedThisRound(m.address))));
    }
    return flags;
  };

  /**
   * Submit only the planned bids not yet on-chain for this round
   * (resume-safe; the ghost's null bid is never submitted). On
   * failure, rotate endpoint, re-read flags, and retry only the
   * still-missing members once: a submission that landed despite a
   * timeout is seen in the flags and never resent.
   */
  const submitMissingBids = async (round: number): Promise<void> => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const flags = await submittedFlags();
      if (flags[GHOST_MEMBER_INDEX] && CYCLE_BIDS[round][GHOST_MEMBER_INDEX] === null) {
        throw new Error(`ghost member unexpectedly submitted in round ${round}; ${resumeHint()}`);
      }
      const entries = CYCLE_BIDS[round]
        .map((bid, idx) => ({ bid, idx }))
        .filter((e): e is { bid: bigint; idx: number } => e.bid !== null && !flags[e.idx]);
      const submissions = await read("submissionsThisRound", () => ajo!.submissionsThisRound());
      console.log(`[round ${round}] submissionsThisRound=${submissions} missing=${entries.length}`);
      if (!entries.length) return;
      try {
        const encrypted = await Promise.all(
          entries.map(async (e) => ({
            ...e,
            enc: await fhe.encryptUint64({
              contractAddress: ajoAddress,
              userAddress: members[e.idx].address,
              value: e.bid,
            }),
          })),
        );
        await allOrThrow(
          encrypted.map((e) =>
            queues[e.idx].enqueue(`round ${round} submit ${labels[e.idx]}`, async (signer, nonce) =>
              ajoBy(signer).submitFromDeposit(
                e.enc.handle, e.enc.inputProof, ov(nonce, GAS_LIMITS.submitFromDeposit),
              ),
            ),
          ),
        );
        return;
      } catch (err) {
        console.log(
          `[round ${round}] submit attempt ${attempt} failed (${err instanceof Error ? err.message : String(err)})`,
        );
        if (attempt === 2) throw new Error(`round ${round} submissions failed twice; ${resumeHint()}`);
        await rotateRpc(`round ${round} submit`);
      }
    }
  };

  /** Anchor one settled round's potFull proof on-chain (idempotent). */
  const anchorRound = async (round: number): Promise<void> => {
    if (await read(`potFullVerified ${round}`, () => ajo!.potFullVerified(round))) {
      const outcome = await read(`potFullOutcome ${round}`, () => ajo!.potFullOutcome(round));
      console.log(`[v2] potFull[${round}] already verified on-chain outcome=${outcome}; no tx sent`);
      if (outcome !== true) throw new Error(`potFull[${round}] verified outcome is not true`);
      return;
    }
    const potHandle = assertHandle(
      (await read(`potFullProof ${round}`, () => ajo!.potFullProof(round))) as string,
      `potFullProof[${round}]`,
    );
    let pub: Awaited<ReturnType<typeof fhe.decryptPublicBool>> | null = null;
    for (let attempt = 1; attempt <= 3 && !pub; attempt++) {
      const tDec = Date.now();
      try {
        pub = await fhe.decryptPublicBool(potHandle);
        console.log(
          `[round ${round}] potFull=${pub.value} publicDecrypt=${Date.now() - tDec} ms proofBytes=${(pub.decryptionProof.length - 2) / 2}`,
        );
      } catch (err) {
        console.log(
          `[round ${round}] public decrypt attempt ${attempt} failed (${err instanceof Error ? err.message : String(err)})`,
        );
        if (attempt === 3) throw err;
        await sleep(3_000 * attempt);
      }
    }
    if (!pub || pub.value !== true) throw new Error(`potFull[${round}] decrypted false; pot did not fill`);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await verifyPotFullOnChain({
          ajo: {
            potFullVerified: async (r) => Boolean(await read("potFullVerified", () => ajo!.potFullVerified(r))),
            potFullOutcome: async (r) => Boolean(await read("potFullOutcome", () => ajo!.potFullOutcome(r))),
            verifyPotFull: async (r, proof) => {
              let vHash = "";
              await queues[1].enqueue(`verifyPotFull ${round}`, async (signer, nonce) => {
                const tx = await ajoBy(signer).verifyPotFull(
                  r, proof.abiEncodedClearValues, proof.decryptionProof, ov(nonce, GAS_LIMITS.verifyPotFull),
                );
                vHash = tx.hash;
                return tx;
              });
              return { txHash: vHash };
            },
          },
          round: BigInt(round),
          pub,
        });
        return;
      } catch (err) {
        console.log(
          `[round ${round}] verifyPotFull attempt ${attempt} failed (${err instanceof Error ? err.message : String(err)})`,
        );
        if (attempt === 2) throw err;
        await rotateRpc(`verifyPotFull ${round}`);
      }
    }
  };

  /**
   * Flush deferred anchors. Best-effort mid-cycle (a failing anchor
   * must not strand the circle; it can anchor after Complete), strict
   * at the end.
   */
  const flushAnchors = async (strict: boolean): Promise<void> => {
    for (const round of [...pendingAnchors]) {
      try {
        await anchorRound(round);
        pendingAnchors = pendingAnchors.filter((r) => r !== round);
      } catch (err) {
        console.log(
          `[anchor] round ${round} deferred (${err instanceof Error ? err.message : String(err)})`,
        );
        if (strict) {
          throw new Error(`verifyPotFull(${round}) anchoring failed; ${resumeHint()}`);
        }
      }
    }
  };

  /**
   * Settle one round with landed-tx recovery: on failure, rotate
   * endpoint and check on-chain state before retrying, so a settle
   * that landed despite a receipt timeout is adopted (receipt
   * fetched by hash for the auto-fill event assertion), never resent
   * into the next round.
   */
  const settleRoundOnly = async (
    round: number,
    settlerIdx: number,
  ): Promise<{ txHash: string; receipt: { logs?: readonly ReceiptLog[] } | null }> => {
    const current = Number(await read("currentRound", () => ajo!.currentRound()));
    if (current > round) {
      console.log(`[round ${round}] already settled (currentRound=${current}); adopting on-chain state`);
      return { txHash: "prior-or-external", receipt: null };
    }
    if (current < round) throw new Error(`currentRound=${current}, cannot settle round ${round}`);
    for (let attempt = 1; attempt <= 2; attempt++) {
      let txHash = "";
      try {
        const receipt = await queues[settlerIdx].enqueue(`settleRound ${round}`, async (signer, nonce) => {
          const tx = await ajoBy(signer).settleRound(ov(nonce, GAS_LIMITS.settleRound));
          txHash = tx.hash;
          return tx;
        });
        console.log(`[round ${round}] settled tx=${txHash}`);
        return { txHash, receipt };
      } catch (err) {
        console.log(
          `[round ${round}] settle attempt ${attempt} failed (${err instanceof Error ? err.message : String(err)})`,
        );
        await rotateRpc(`settle round ${round}`);
        const settled = Boolean(await read(`roundSettled ${round}`, () => ajo!.roundSettled(round)));
        if (settled) {
          console.log(`[round ${round}] settle landed despite the error; adopting it`);
          let receipt: { logs?: readonly ReceiptLog[] } | null = null;
          if (txHash) {
            receipt = await read("getTransactionReceipt", () =>
              provider.getTransactionReceipt(txHash),
            ).catch(() => null);
          }
          return { txHash: txHash || "landed-hash-unknown", receipt };
        }
        if (attempt === 2) throw new Error(`settleRound(${round}) failed twice; ${resumeHint()}`);
      }
    }
    throw new Error(`settleRound(${round}) unreachable; ${resumeHint()}`);
  };

  if (resume) {
    // Validate the existing circle against the plan before any tx.
    const state: ResumeCircleState = {
      phase: Number(await read("phase", () => ajo!.phase())),
      currentRound: BigInt(await read("currentRound", () => ajo!.currentRound())),
      bondsPosted: BigInt(await read("bondsPosted", () => ajo!.bondsPosted())),
      memberCount: BigInt(await read("memberCount", () => ajo!.memberCount())),
      members: [],
      token: String(await read("token", () => ajo!.token())),
      contributionTarget: BigInt(await read("contributionTarget", () => ajo!.contributionTarget())),
      bondTarget: BigInt(await read("bondTarget", () => ajo!.bondTarget())),
      submissionsThisRound: BigInt(await read("submissionsThisRound", () => ajo!.submissionsThisRound())),
      submitted: await submittedFlags(),
      roundSettled: [],
      potFullVerified: [],
    };
    for (let i = 0; i < 4; i++) {
      state.members.push(String(await read(`members ${i}`, () => ajo!.members(i))));
    }
    for (let r = 0; r < 4; r++) {
      state.roundSettled.push(Boolean(await read(`roundSettled ${r}`, () => ajo!.roundSettled(r))));
      state.potFullVerified.push(Boolean(await read(`potFullVerified ${r}`, () => ajo!.potFullVerified(r))));
    }
    const plan = planResume(state, members.map((m) => m.address), tokenAddress);
    startRound = plan.startRound;
    pendingAnchors = plan.pendingAnchors;
    onChainRoundDuration = BigInt(await read("roundDuration", () => ajo!.roundDuration()));
    const deadline = BigInt(await read("roundDeadline", () => ajo!.roundDeadline()));
    console.log(
      `[resume] circleId=${circleId ?? "?"} ajo=${ajoAddress} phase=${PHASES[state.phase]} ` +
        `currentRound=${state.currentRound} submissionsThisRound=${state.submissionsThisRound} ` +
        `submitted=[${state.submitted.join(",")}] roundDeadline=${deadline} ` +
        `roundDuration=${onChainRoundDuration}s pendingAnchors=[${pendingAnchors.join(",")}]`,
    );
    if (startRound > GHOST_ROUND) autoFillTx = "prior-run";
    if (plan.complete) finalSettleTx = "prior-run";
  } else {
    // 1. Factory circle (bot1 pays). Address parsed from the receipt's
    // CircleCreated event, never from a racy circleCount index read.
    const createArgs = buildCreateCircleArgs(ajoFunctionInputs(artifacts.ajoAbi, "createCircle"), {
      members: members.map((m) => m.address),
      contributionTarget: CONTRIBUTION_TARGET,
      bondTarget: BOND_TARGET,
      token: tokenAddress,
      roundDuration,
      bondDuration,
    });
    let factoryTxHash = "";
    const factoryReceipt = await queues[1].enqueue("factory createCircle", async (signer, nonce) => {
      const factory = new Contract(factoryAddress, artifacts.factoryAbi!, signer);
      const tx = await factory.createCircle(...createArgs, ov(nonce, GAS_LIMITS.createCircleViaFactory));
      factoryTxHash = tx.hash;
      return tx;
    });
    ajoAddress = parseFactoryCircleCreated(artifacts.factoryAbi, factoryAddress, factoryReceipt);
    const factoryIface = new Interface(artifacts.factoryAbi);
    for (const log of factoryReceipt.logs ?? []) {
      try {
        const parsed = factoryIface.parseLog({ topics: [...log.topics], data: log.data });
        if (parsed?.name === "CircleCreated") circleId = BigInt(parsed.args.id);
      } catch { /* keep scanning */ }
    }
    console.log(
      `[factory] circleId=${circleId ?? "?"} ajo=${ajoAddress} tx=${factoryTxHash} roundDuration=${roundDuration}s bondDuration=${bondDuration}s`,
    );
    ajo = new Contract(ajoAddress, artifacts.ajoAbi, provider);

    // 2. Faucet + deposit + bond, parallel across members (proven
    // pattern), serialized per wallet by each queue.
    const encDeposits = await Promise.all(
      members.map((m, i) =>
        fhe.encryptUint64({ contractAddress: tokenAddress, userAddress: m.address, value: CYCLE_DEPOSITS[i] }),
      ),
    );
    await allOrThrow(
      members.map(async (m, i) => {
        await queues[i].enqueue(`${labels[i]} faucetMint`, async (signer, nonce) =>
          tokenBy(signer).faucetMint(m.address, CYCLE_DEPOSITS[i], ov(nonce, GAS_LIMITS.faucetMint)),
        );
        await queues[i].enqueue(`${labels[i]} deposit`, async (signer, nonce) =>
          tokenBy(signer).confidentialTransferAndCall(
            ajoAddress, encDeposits[i].handle, encDeposits[i].inputProof, "0x",
            ov(nonce, GAS_LIMITS.confidentialTransferAndCall),
          ),
        );
        await queues[i].enqueue(`${labels[i]} postBondFromDeposit`, async (signer, nonce) =>
          ajoBy(signer).postBondFromDeposit(ov(nonce, GAS_LIMITS.postBondFromDeposit)),
        );
      }),
    );
    const phaseAfterBond = Number(await read("phase", () => ajo!.phase()));
    console.log(
      `[bonded] phase=${PHASES[phaseAfterBond]} bondsPosted=${await read("bondsPosted", () => ajo!.bondsPosted())} ` +
        `currentRound=${await read("currentRound", () => ajo!.currentRound())} ` +
        `roundDeadline=${await read("roundDeadline", () => ajo!.roundDeadline())}`,
    );
    if (phaseAfterBond !== 2) throw new Error(`expected Active after bonding, got ${PHASES[phaseAfterBond]}; ${resumeHint()}`);
  }

  // 3. Rounds from startRound..3. Next round's bids go in before
  // anchoring the settled round, and anchoring is skipped entirely
  // while the ghost round's early-settle window is ticking.
  for (let round = startRound; round < 4; round++) {
    await submitMissingBids(round);
    if (round === GHOST_ROUND) {
      const submissions = BigInt(await read("submissionsThisRound", () => ajo!.submissionsThisRound()));
      if (submissions !== 3n) {
        throw new Error(`expected 3/4 submissions in ghost round, got ${submissions}; ${resumeHint()}`);
      }
      const deadline = BigInt(await read("roundDeadline", () => ajo!.roundDeadline()));
      let sample: ChainTimeSample | null = null;
      for (let attempt = 1; attempt <= 6 && !sample; attempt++) {
        try {
          sample = await fetchChainTimestamp(rpcUrls);
        } catch (err) {
          console.log(
            `[round 1] chain-time sample attempt ${attempt} failed (${err instanceof Error ? err.message : String(err)})`,
          );
          await sleep(5_000);
        }
      }
      const wallNow = BigInt(Math.floor(Date.now() / 1000));
      console.log(
        `[round 1] bot1 ghosted; deadline=${deadline} chainNow=${sample?.timestamp ?? "unknown"} wallNow=${wallNow}`,
      );
      if (sample && sample.timestamp < deadline) {
        // Early settle must revert with exactly RoundNotReady().
        try {
          await ajoBy(members[0].signer).settleRound.staticCall();
          throw new Error("ACL FAIL: settleRound staticCall succeeded before roundDeadline");
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("ACL FAIL")) throw err;
          if (!isRoundNotReadyError(err)) {
            throw new Error(
              `early settle reverted, but not RoundNotReady: ${err instanceof Error ? err.message : String(err)}; ${resumeHint()}`,
            );
          }
          earlySettleProof = "done-this-run";
          console.log("[round 1] early settle correctly reverted RoundNotReady before deadline");
        }
      } else {
        console.log(
          "[round 1] deadline already passed (or chain time unreadable); early-settle revert " +
            "cannot be re-proven in this run and is not claimed here",
        );
      }
      try {
        const waited = await waitForChainDeadline({
          deadline,
          urls: rpcUrls,
          maxWaitMs: (Number(onChainRoundDuration) + 900) * 1000,
        });
        console.log(
          `[round 1] deadline reached chainNow=${waited.chainNow} via ${waited.url} ` +
            `(${waited.polls} polls, ${waited.failures} RPC failures tolerated)`,
        );
      } catch (err) {
        throw new Error(`${err instanceof Error ? err.message : String(err)}; ${resumeHint()}`);
      }
      // The settle tx must not go out on an endpoint that just died
      // during the wait (the original 17 Dec failure mode).
      await rotateRpc("post-deadline settle");
      const { txHash, receipt } = await settleRoundOnly(round, 0); // judge settles; bot1 absent
      autoFillTx = txHash;
      if (receipt?.logs?.length) {
        assertAutoFillEvents(
          artifacts.ajoAbi, ajoAddress, receipt.logs,
          members[GHOST_MEMBER_INDEX].address, BigInt(round),
        );
        console.log(`[round 1 AUTO-FILL PASS] tx=${txHash} MemberAutoFilled(bot1,1)+RoundAutoFilled(1,1) verified`);
      } else {
        console.log(
          `[round 1] settled tx=${txHash} without a receipt in this run; auto-fill events not re-asserted here`,
        );
      }
    } else {
      const { txHash } = await settleRoundOnly(round, 1);
      if (round === 3) finalSettleTx = txHash;
    }
    if (!(await read(`roundSettled ${round}`, () => ajo!.roundSettled(round)))) {
      throw new Error(`roundSettled[${round}] false after settle; ${resumeHint()}`);
    }
    pendingAnchors.push(round);
    if (round + 1 < 4) {
      await submitMissingBids(round + 1);
      if (round + 1 !== GHOST_ROUND) await flushAnchors(false);
    }
  }
  await flushAnchors(true);

  const finalPhase = Number(await read("phase", () => ajo!.phase()));
  console.log(
    `[complete] phase=${PHASES[finalPhase]} currentRound=${await read("currentRound", () => ajo!.currentRound())}`,
  );
  if (finalPhase !== 3) throw new Error(`expected Complete, got ${PHASES[finalPhase]}; ${resumeHint()}`);

  // 4. cleanStanding both branches + unlocked dividend + grant.
  const handleOf = async (fn: string, addr: string) =>
    assertHandle((await read(fn, () => ajo![fn](addr))) as string, `${fn} handle`);
  const judgeStanding = await handleOf("cleanStandingOf", members[0].address);
  const bot3Standing = await handleOf("cleanStandingOf", members[3].address);
  const judgeBondH = await handleOf("bondOf", members[0].address);
  const bot3BondH = await handleOf("bondOf", members[3].address);
  const judgeDivH = await handleOf("accruedDividendOf", members[0].address);
  const judgeClaimH = await handleOf("claimableOf", members[0].address);

  const decBool = (signer: Signer, handle: HexBytes) =>
    fhe.decryptUserBool({ signer, contractAddress: ajoAddress, handle });
  const decUint = (signer: Signer, handle: HexBytes) =>
    fhe.decryptUserUint64({ signer, contractAddress: ajoAddress, handle });

  const judgeClean = await decBool(members[0].signer, judgeStanding);
  const judgeBond = await decUint(members[0].signer, judgeBondH);
  const judgeDiv = await decUint(members[0].signer, judgeDivH);
  const judgeClaim = await decUint(members[0].signer, judgeClaimH);
  console.log(
    `[CLEAN STANDING PASS] judge cleanStanding=${judgeClean} bond=${judgeBond} unlockedDividend=${judgeDiv} claimable=${judgeClaim}`,
  );
  if (judgeClean !== EXPECTED.judgeCleanStanding || judgeBond !== EXPECTED.judgeBond ||
      judgeDiv !== EXPECTED.judgeDividend || judgeClaim !== EXPECTED.judgeClaimable) {
    throw new Error("judge Complete-state values differ from expected plan arithmetic");
  }

  const bot3Clean = await decBool(members[3].signer, bot3Standing);
  const bot3Bond = await decUint(members[3].signer, bot3BondH);
  console.log(`[DEPLETED STANDING PASS] bot3 cleanStanding=${bot3Clean} remainingBond=${bot3Bond}`);
  if (bot3Clean !== EXPECTED.bot3CleanStanding || bot3Bond !== EXPECTED.bot3Bond) {
    throw new Error("bot3 standing/bond differ from expected silent auto-cover outcome");
  }

  // Verifier bot2: denied before grant, one bit after, bond stays
  // sealed. In resume mode an already-granted bit (prior run reached
  // the grant, then died) is adopted and logged, not treated as an
  // ACL failure; in a fresh run a pre-grant decrypt still fails loud.
  let alreadyGranted = false;
  try {
    const pre = await decBool(members[2].signer, judgeStanding);
    if (!resume) {
      throw new Error(`ACL FAIL: bot2 pre-grant cleanStandingOf(judge) decrypted unexpectedly (value=${pre})`);
    }
    if (pre !== true) throw new Error("bot2 pre-grant decrypt returned cleanStanding != true");
    alreadyGranted = true;
    grantTx = "prior-run";
    console.log("[resume] bot2 already holds the standing grant from a prior run; skipping grant tx");
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("ACL FAIL")) throw err;
    if (!isAclDenial(err)) {
      throw new Error(
        `bot2 pre-grant check inconclusive (not an ACL denial): ${err instanceof Error ? err.message : String(err)}; ${resumeHint()}`,
      );
    }
    console.log("[ACL DENIED PASS] bot2 pre-grant cleanStandingOf(judge)");
  }
  if (!alreadyGranted) {
    await queues[0].enqueue("grantStandingProof(bot2)", async (signer, nonce) => {
      const tx = await ajoBy(signer).grantStandingProof(
        members[2].address, ov(nonce, GAS_LIMITS.grantStandingProof),
      );
      grantTx = tx.hash;
      return tx;
    });
    console.log(`[GRANT TX] grantStandingProof(bot2=${members[2].address}) tx=${grantTx} (permanent one-bit grant)`);
    const verifiedClean = await decBool(members[2].signer, judgeStanding);
    console.log(`[SELECTIVE DISCLOSURE PASS] verifier bot2 decrypted judge cleanStanding=${verifiedClean}`);
    if (verifiedClean !== true) throw new Error("verifier did not decrypt judge cleanStanding=true");
  }
  await expectAclDenied("bot2 post-grant bondOf(judge) stays sealed", () =>
    decUint(members[2].signer, judgeBondH),
  );

  console.log(
    `[done] LIVE CYCLE PASS factory=${factoryAddress} circleId=${circleId ?? "?"} ajo=${ajoAddress} ` +
      `token=${tokenAddress} resumedFromRound=${resume ? startRound : "fresh"} ` +
      `earlySettleProof=${earlySettleProof} autoFillTx=${autoFillTx || "prior-run"} ` +
      `finalSettleTx=${finalSettleTx || "prior-run"} grantTx=${grantTx || "prior-run"} ` +
      `cleanStanding judge=true bot3=false winnerRotation=sealed`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    });
}
