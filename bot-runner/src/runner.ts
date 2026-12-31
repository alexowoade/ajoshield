/**
 * AjoShield bot runner: fresh circle per judge.
 *
 * AjoShield holds exactly one circle per deployment (createCircle runs
 * once, members fixed), so every judge session deploys a FRESH
 * AjoShield instance and creates a 4-member circle of
 * [judge, bot1, bot2, bot3]. Every judge gets a clean Round 0; nobody
 * stares at a previous judge's already-active circle.
 *
 * Real contract flow (contracts/AjoShield.sol, contracts/AjoTestToken.sol):
 *   deploy AjoShield
 *   createCircle(members, contributionTarget, bondTarget, token,
 *                roundDuration, bondDuration)   [v2; v1 artifact = 4 args,
 *                detected from the artifact ABI at runtime, see
 *                buildCreateCircleArgs]
 *   per bot: token.faucetMint(bot, deposit)
 *            token.confidentialTransferAndCall(ajo, encDeposit, proof, 0x)
 *            ajo.postBondFromDeposit()
 *   judge does the same three steps from the demo UI; the last bond
 *   flips the circle to Active.
 *   per round, per bot: ajo.submitFromDeposit(encBid, proof)
 *   judge submits their own sealed bid; then anyone: ajo.settleRound()
 * Direct (ledger) variants postBond(enc, proof) and
 * submit(encContribution, proof, encBid, proof) are also wired for
 * smoke tests against a token-less deployment.
 *
 * Secrets: none here. Bot keys come from V3 keystores (keystore.ts).
 * Environment variables carry only public values: RPC URL and contract
 * addresses. Real @zama-fhe/sdk 3.9.2 adapter wired 17 Dec 2026 (signerless
 * encrypt/public-decrypt; user decryption stays in the browser).
 * --check validates ABIs
 * and config without unlocking anything.
 */
import {
  Contract as EthersContract,
  type ContractRunner as EthersContractRunner,
  type Signer as EthersSigner,
} from "ethers";
import {
  AJO_SHIELD_RELAYER_ABI,
  AJO_SHIELD_V3_ACTIONS_ABI,
  V3_CHAIN97_ADDRESSES,
  V3_GAS_LIMITS,
  buildSignedRelayedBatch,
  type SignedRelayedBid,
} from "./v3Relayer.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Contract,
  ContractFactory,
  Interface,
  ZeroAddress,
  type InterfaceAbi,
} from "ethers";
import { BotTxQueue, type QueueSigner, type QueuedTx } from "./botQueue.js";
import {
  ZamaFheSdkAdapter,
  assertAddress,
  assertUint64,
  type EncryptedUint64Input,
  type FheEncryptAdapter,
} from "./fheAdapter.js";
import { loadBotKeystores } from "./keystore.js";
import { createBscProvider, pickRpcUrl, resolveRpcUrls } from "./rpc.js";
import { timeStage, type StageTimingSink } from "./timing.js";
import { DepositPrewarmer, isRevertError, type PrewarmOptions } from "./prewarm.js";

export const BSC_TESTNET_CHAIN_ID = 97n;
export { DEFAULT_RPC_URL } from "./rpc.js";

/** Transaction overrides the queue passes through (explicit nonce). */
export interface TxOverrides {
  nonce: number;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  gasLimit?: bigint;
}

/**
 * BSC testnet rejects tip cap below 100000000 wei (0.1 gwei) and
 * ethers fee estimation can propose 1 wei when base fee is 0 (forge
 * deploy hit exactly this 17 Dec). Pin a safe tip on every tx.
 * Effective price on chain 97 is ~1 gwei, so a full round costs
 * well under 0.01 tBNB total.
 */
export const BSC_TESTNET_GAS = {
  maxFeePerGas: 2_000_000_000n, // base fee 0 + 1 gwei tip; lower cap keeps gasLimit*maxFee within bot balance
  maxPriorityFeePerGas: 1_000_000_000n,
} as const;

/**
 * Explicit per-call gas limits with headroom. Do NOT rely on ethers'
 * exact eth_estimateGas: 17 Dec live round, bot2 deposit was sent
 * with limit 557,805, burned 555,976 and reverted empty (out of gas);
 * the identical calldata succeeds in eth_call at 604,836. Parallel
 * bot deposits mutate shared state (ajo token balance / ACL handles)
 * between estimate and execution, so the estimate goes stale.
 * Unused gas is refunded; limits are sized ~2x observed need while
 * keeping gasLimit*maxFee within a 0.03 tBNB bot balance.
 */
export const GAS_LIMITS = {
  deployAjo: 6_500_000n, // Hardhat default-profile artifact is UNOPTIMIZED: 22,661 B deployed, eth_estimateGas 5,068,569 (17 Dec, 3.2M limit burned all = OOG). Forge/optimized deploy was 2,551,313 (11,196 B). 6.5M covers both; upfront check 6.5M*2gwei=0.013 tBNB, bot1 must hold >=0.02 (see liveRound).
  createCircle: 1_500_000n,
  faucetMint: 400_000n, // observed 150,433
  confidentialTransferAndCall: 1_200_000n, // observed need 604,836
  postBondFromDeposit: 800_000n,
  postBond: 600_000n,
  submitFromDeposit: 1_200_000n,
  submit: 1_500_000n,
  settleRound: 6_000_000n, // v2 post-deadline settle also auto-fills non-submitters in-tx
  withdraw: 1_200_000n,
  reclaimBond: 800_000n,
  // v2 calls. Unmeasured on chain (no v2 deployment yet): sized with the
  // same ~2x headroom rule; unused gas is refunded, and each limit keeps
  // gasLimit*maxFee (2 gwei) <= 0.003 tBNB so bot floors still hold.
  verifyPotFull: 1_500_000n, // FHE.checkSignatures KMS signature verification
  expireBonding: 800_000n,
  grantStandingProof: 600_000n, // one FHE.allow ACL write
  autoFill: 1_500_000n, // per-member auto-submit FHE ops, if split out of settle
  createCircleViaFactory: 8_000_000n, // child deploy (up to ~5.07M unoptimized) + createCircle in one tx
  // v3 hardening calls (Chain 97 verified; unused gas refunded)
  submitRelayedBidsBatch: V3_GAS_LIMITS.submitRelayedBidsBatch,
  distributeRoundBatch: V3_GAS_LIMITS.distributeRoundBatch,
  sweepReserve: V3_GAS_LIMITS.sweepReserve,
} as const;

/**
 * Judge-session durations (v2 liveness deadlines). A judge session must
 * never expire mid-demo: the judge may bond, read the UI, and submit
 * over minutes, and a stalled demo tab must not auto-fill their round.
 * 24h for both bonding and each round is far beyond any demo sitting
 * while still bounding a forgotten circle to a day. Short values
 * (e.g. 120s) are for explicitly testing auto-fill/expireBonding via
 * AJO_ROUND_DURATION_SEC / AJO_BOND_DURATION_SEC, never the default.
 */
/** Judge-session defaults; the prewarmer pre-mints this deposit. */
export const DEFAULT_CONTRIBUTION_TARGET = 100n;
export const DEFAULT_BOND_TARGET = 50n;
/** Bond plus a full 4-round cycle of contributions. */
export const DEFAULT_DEPOSIT_PER_BOT = DEFAULT_BOND_TARGET + DEFAULT_CONTRIBUTION_TARGET * 4n;
/** Prepared bid encryptions kept per circle at most this long. */
export const DEFAULT_PREPARED_BID_MAX_AGE_MS = 15 * 60_000;
const MAX_PREPARED_BID_CIRCLES = 64;
export const DEFAULT_ROUND_DURATION_SEC = 86_400n; // 24h
export const DEFAULT_BOND_DURATION_SEC = 86_400n; // 24h
const MAX_DURATION_SEC = 365n * 86_400n;

export function assertDurationSec(value: bigint, label: string): bigint {
  if (value <= 0n || value > MAX_DURATION_SEC) {
    throw new Error(`${label} must be 1..${MAX_DURATION_SEC} seconds, got ${value}`);
  }
  return value;
}

/** Parse AJO_ROUND_DURATION_SEC / AJO_BOND_DURATION_SEC style env values. */
export function parseDurationEnv(name: string, raw: string | undefined, fallback: bigint): bigint {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer number of seconds, got "${raw}"`);
  }
  return assertDurationSec(BigInt(raw.trim()), name);
}

/** Optional AJO_FACTORY_ADDRESS (public); undefined = direct deploy. */
export function factoryAddressFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.AJO_FACTORY_ADDRESS;
  if (!raw) return undefined;
  return assertAddress(raw, "AJO_FACTORY_ADDRESS");
}

export function durationsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  roundDuration: bigint;
  bondDuration: bigint;
} {
  return {
    roundDuration: parseDurationEnv(
      "AJO_ROUND_DURATION_SEC",
      env.AJO_ROUND_DURATION_SEC,
      DEFAULT_ROUND_DURATION_SEC,
    ),
    bondDuration: parseDurationEnv(
      "AJO_BOND_DURATION_SEC",
      env.AJO_BOND_DURATION_SEC,
      DEFAULT_BOND_DURATION_SEC,
    ),
  };
}

/** Run all, then throw one aggregate error (never orphan siblings). */
export async function allOrThrow(tasks: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const failed = results.filter(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  if (failed.length) {
    throw new Error(
      failed.map((f) => (f.reason instanceof Error ? f.reason.message : String(f.reason))).join("\n"),
    );
  }
}

/** The AjoShield surface the runner calls. v2 members are optional:
 *  present only when the loaded artifact ABI declares them. */
export interface AjoShieldContract {
  /** Args built by buildCreateCircleArgs from the artifact ABI. */
  createCircle(...args: unknown[]): Promise<QueuedTx>;
  postBond(handle: string, inputProof: string, overrides: TxOverrides): Promise<QueuedTx>;
  postBondFromDeposit(overrides: TxOverrides): Promise<QueuedTx>;
  submit(
    contributionHandle: string,
    contributionProof: string,
    bidHandle: string,
    bidProof: string,
    overrides: TxOverrides,
  ): Promise<QueuedTx>;
  submitFromDeposit(bidHandle: string, bidProof: string, overrides: TxOverrides): Promise<QueuedTx>;
  settleRound(overrides: TxOverrides): Promise<QueuedTx>;
  withdraw(handle: string, inputProof: string, overrides: TxOverrides): Promise<QueuedTx>;
  reclaimBond(overrides: TxOverrides): Promise<QueuedTx>;
  // ---- v2 (absent on a v1 artifact; callers must feature-check) ----
  verifyPotFull?(
    round: bigint,
    abiEncodedClearValues: string,
    decryptionProof: string,
    overrides: TxOverrides,
  ): Promise<QueuedTx>;
  expireBonding?(overrides: TxOverrides): Promise<QueuedTx>;
  grantStandingProof?(verifier: string, overrides: TxOverrides): Promise<QueuedTx>;
  /** Split auto-fill, if the contract exposes it (member arg optional). */
  autoFill?(...args: unknown[]): Promise<QueuedTx>;
  potFullVerified?(round: bigint): Promise<boolean>;
  potFullOutcome?(round: bigint): Promise<boolean>;
  bondDeadline?(): Promise<bigint>;
  roundDeadline?(): Promise<bigint>;
  cleanStandingOf?(member: string): Promise<string>;
  // ---- v3 hardening (absent on v1/v2 artifacts; callers feature-check) ----
  currentRound?(): Promise<bigint>;
  authorizedRelayer?(): Promise<string>;
  distributeRoundBatch?(overrides: TxOverrides): Promise<QueuedTx>;
  sweepReserve?(overrides: TxOverrides): Promise<QueuedTx>;
}

export interface AjoShieldRelayerContract {
  relayNonce(ajo: string, member: string): Promise<bigint>;
  submitRelayedBidsBatch(
    ajo: string,
    bids: readonly SignedRelayedBid[],
    overrides: TxOverrides,
  ): Promise<QueuedTx>;
}

export interface AbiInput {
  name?: string;
  type?: string;
}

interface AbiFragment {
  type?: string;
  name?: string;
  inputs?: AbiInput[];
}

/** Inputs of one function in an artifact ABI, or null if absent. */
export function ajoFunctionInputs(abi: InterfaceAbi, fn: string): AbiInput[] | null {
  const frag = (abi as AbiFragment[]).find((x) => x.type === "function" && x.name === fn);
  return frag ? (frag.inputs ?? []) : null;
}

export interface AjoCapabilities {
  createCircleInputs: AbiInput[] | null;
  hasVerifyPotFull: boolean;
  hasExpireBonding: boolean;
  hasGrantStandingProof: boolean;
  hasAutoFill: boolean;
  hasCleanStanding: boolean;
  hasDeadlines: boolean;
  hasSubmitRelayed: boolean;
  hasDistributeRoundBatch: boolean;
  hasSweepReserve: boolean;
}

export function ajoCapabilities(abi: InterfaceAbi): AjoCapabilities {
  const has = (fn: string) => ajoFunctionInputs(abi, fn) !== null;
  return {
    createCircleInputs: ajoFunctionInputs(abi, "createCircle"),
    hasVerifyPotFull: has("verifyPotFull"),
    hasExpireBonding: has("expireBonding"),
    hasGrantStandingProof: has("grantStandingProof"),
    hasAutoFill: has("autoFill"),
    hasCleanStanding: has("cleanStandingOf") && has("grantStandingProof"),
    hasDeadlines: has("bondDeadline") && has("roundDeadline"),
    hasSubmitRelayed: has("submitRelayed"),
    hasDistributeRoundBatch: has("distributeRoundBatch"),
    hasSweepReserve: has("sweepReserve"),
  };
}

export interface CreateCircleValues {
  members: string[];
  contributionTarget: bigint;
  bondTarget: bigint;
  token: string;
  roundDuration: bigint;
  bondDuration: bigint;
}

/**
 * Build createCircle args from the artifact ABI, by input name/type,
 * so v1 (4 args), v2 spec order (durations last) and a reordered v2
 * signature all encode correctly. With no ABI inputs supplied, assume
 * the v2 spec order. Unknown inputs throw: guessing an argument order
 * for a live deployment is how funds get locked in a wrong circle.
 */
export function buildCreateCircleArgs(
  inputs: readonly AbiInput[] | null | undefined,
  v: CreateCircleValues,
): unknown[] {
  if (!inputs) {
    return [v.members, v.contributionTarget, v.bondTarget, v.token, v.roundDuration, v.bondDuration];
  }
  const args: unknown[] = [];
  let sawMembers = false;
  let sawToken = false;
  for (const input of inputs) {
    const name = (input.name ?? "").toLowerCase();
    const type = input.type ?? "";
    if (type === "address[]") {
      args.push(v.members);
      sawMembers = true;
    } else if (type === "address") {
      args.push(v.token);
      sawToken = true;
    } else if (/^uint\d*$/.test(type) && name.includes("round") && name.includes("duration")) {
      args.push(v.roundDuration);
    } else if (/^uint\d*$/.test(type) && name.includes("bond") && name.includes("duration")) {
      args.push(v.bondDuration);
    } else if (/^uint\d*$/.test(type) && name.includes("contribution")) {
      args.push(v.contributionTarget);
    } else if (/^uint\d*$/.test(type) && name.includes("bond")) {
      args.push(v.bondTarget);
    } else {
      throw new Error(
        `createCircle ABI input "${input.name ?? "?"}:${type}" is not recognised; ` +
          `update buildCreateCircleArgs for the new signature before deploying`,
      );
    }
  }
  if (!sawMembers || !sawToken) {
    throw new Error("createCircle ABI must take members (address[]) and token (address)");
  }
  return args;
}

/** The AjoTestToken surface the runner calls. */
export interface AjoTokenContract {
  faucetMint(to: string, amount: bigint, overrides: TxOverrides): Promise<QueuedTx>;
  confidentialTransferAndCall(
    to: string,
    handle: string,
    inputProof: string,
    data: string,
    overrides: TxOverrides,
  ): Promise<QueuedTx>;
}

/** Injectable contract construction, so tests can record every call. */
export interface ContractConnector {
  connectAjo(address: string, signer: QueueSigner): AjoShieldContract;
  connectToken(address: string, signer: QueueSigner): AjoTokenContract;
  /** Optional v3 AjoShieldRelayer binding for batched EIP-712 bid relay. */
  connectRelayer?(address: string, signer: QueueSigner): AjoShieldRelayerContract;
  deployAjo(signer: QueueSigner, overrides: TxOverrides): Promise<{ address: string; tx: QueuedTx }>;
  /**
   * Optional AjoShieldFactory.createCircle(...same args): deploys the
   * child and creates the circle in one tx. ajoAddress may be "" when
   * it must be parsed from the receipt's CircleCreated event (ethers
   * path); the runner does that parse when factoryAbi is supplied.
   */
  createCircleViaFactory?(
    factoryAddress: string,
    signer: QueueSigner,
    args: unknown[],
    overrides: TxOverrides,
  ): Promise<{ ajoAddress: string; tx: QueuedTx }>;
}

/** Parse factory CircleCreated(id, ajo, token, members) from a receipt. */
export function parseFactoryCircleCreated(
  factoryAbi: InterfaceAbi,
  factoryAddress: string,
  receipt: { logs?: readonly { address: string; topics: readonly string[]; data: string }[] },
): string {
  const iface = new Interface(factoryAbi);
  for (const log of receipt.logs ?? []) {
    if (log.address.toLowerCase() !== factoryAddress.toLowerCase()) continue;
    try {
      const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed?.name === "CircleCreated") return assertAddress(String(parsed.args.ajo), "factory ajo");
    } catch {
      /* not a factory event we know; keep scanning */
    }
  }
  throw new Error("factory receipt has no CircleCreated event; circle address unknown");
}

export interface AjoArtifacts {
  ajoAbi: InterfaceAbi;
  ajoBytecode: string;
  tokenAbi: InterfaceAbi;
  /** Present only if contracts/AjoShieldFactory.sol has been compiled. */
  factoryAbi?: InterfaceAbi;
  factoryBytecode?: string;
}

const REQUIRED_AJO_FNS = [
  "createCircle",
  "postBond",
  "postBondFromDeposit",
  "submit",
  "submitFromDeposit",
  "settleRound",
  "withdraw",
  "reclaimBond",
];
const REQUIRED_TOKEN_FNS = ["faucetMint", "confidentialTransferAndCall"];

export interface ArtifactPaths { ajo: string; token: string; factory: string; }

/**
 * Public artifacts committed under bot-runner/artifacts/ (ABI +
 * bytecode only) so a hosted bot API (Render) needs no Hardhat
 * compile and no repo-root artifacts/ (gitignored). Local fallback:
 * Hardhat artifacts at repo root after `npm run compile`.
 */
export function artifactPathCandidates(): ArtifactPaths[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const botRoot = path.resolve(here, "..");
  const repoRoot = path.resolve(here, "..", "..");
  return [
    {
      ajo: path.join(botRoot, "artifacts", "AjoShield.json"),
      token: path.join(botRoot, "artifacts", "AjoTestToken.json"),
      factory: path.join(botRoot, "artifacts", "AjoShieldFactory.json"),
    },
    {
      ajo: path.join(repoRoot, "artifacts", "contracts", "AjoShield.sol", "AjoShield.json"),
      token: path.join(repoRoot, "artifacts", "contracts", "AjoTestToken.sol", "AjoTestToken.json"),
      factory: path.join(repoRoot, "artifacts", "contracts", "AjoShieldFactory.sol", "AjoShieldFactory.json"),
    },
  ];
}

async function firstReadable(candidates: ArtifactPaths[]): Promise<ArtifactPaths> {
  for (const c of candidates) {
    try {
      await Promise.all([fs.access(c.ajo), fs.access(c.token)]);
      return c;
    } catch { /* try next candidate */ }
  }
  throw new Error(
    "AjoShield artifacts not found in bot-runner/artifacts/ or repo-root artifacts/. " +
      'Run "npm run compile" in the repo root, or restore bot-runner/artifacts/.',
  );
}

function assertArtifactShape(name: string, parsed: unknown): { abi: InterfaceAbi; bytecode: string } {
  const a = parsed as { abi?: unknown; bytecode?: unknown };
  if (!Array.isArray(a.abi)) throw new Error(`${name} artifact has no ABI array; restore bot-runner/artifacts/.`);
  if (typeof a.bytecode !== "string" || !/^0x[0-9a-fA-F]*$/.test(a.bytecode)) {
    throw new Error(`${name} artifact bytecode is not hex; restore bot-runner/artifacts/.`);
  }
  return { abi: a.abi as InterfaceAbi, bytecode: a.bytecode };
}

/**
 * Load ABIs (+ bytecode for fresh deployments). Prefers the committed
 * public artifacts in bot-runner/artifacts/; falls back to Hardhat
 * artifacts at repo root. Explicit paths (tests) are used as given.
 */
export async function loadArtifacts(
  paths?: { ajo: string; token: string; factory?: string },
): Promise<AjoArtifacts> {
  const resolved: ArtifactPaths = paths
    ? { factory: path.join(path.dirname(paths.ajo), "AjoShieldFactory.json"), ...paths }
    : await firstReadable(artifactPathCandidates());
  let ajoRaw: string;
  let tokenRaw: string;
  try {
    [ajoRaw, tokenRaw] = await Promise.all([
      fs.readFile(resolved.ajo, "utf8"),
      fs.readFile(resolved.token, "utf8"),
    ]);
  } catch {
    throw new Error(
      "AjoShield artifacts not readable. Restore bot-runner/artifacts/ or run \"npm run compile\" in the repo root.",
    );
  }
  const ajo = assertArtifactShape("AjoShield", JSON.parse(ajoRaw) as unknown);
  const token = assertArtifactShape("AjoTestToken", JSON.parse(tokenRaw) as unknown);
  const fnNames = (abi: InterfaceAbi) =>
    new Set(
      (abi as { type?: string; name?: string }[])
        .filter((x) => x.type === "function")
        .map((x) => x.name),
    );
  const ajoFns = fnNames(ajo.abi);
  const tokenFns = fnNames(token.abi);
  for (const fn of REQUIRED_AJO_FNS) {
    if (!ajoFns.has(fn)) throw new Error(`AjoShield artifact is missing ${fn}(); recompile.`);
  }
  for (const fn of REQUIRED_TOKEN_FNS) {
    if (!tokenFns.has(fn)) throw new Error(`AjoTestToken artifact is missing ${fn}(); recompile.`);
  }
  if (!ajo.bytecode || ajo.bytecode === "0x") {
    throw new Error("AjoShield artifact has no bytecode; recompile.");
  }
  const bytecodeBytes = (ajo.bytecode.length - 2) / 2;
  if (bytecodeBytes > 16_000) {
    console.warn(
      `[warn] AjoShield artifact bytecode is ${bytecodeBytes} B (unoptimized Hardhat default profile; optimized is ~11,196 B deployed). ` +
        `Fresh deploys will cost ~5.07M gas instead of ~2.55M. Run "npm run compile" in the repo root (optimizer now on) before live sessions.`,
    );
  }
  // Optional factory artifact beside the resolved ajo/token pair:
  // absence is normal, never an error.
  let factory: { factoryAbi: InterfaceAbi; factoryBytecode: string } | undefined;
  try {
    const raw = await fs.readFile(resolved.factory, "utf8");
    const parsed = assertArtifactShape("AjoShieldFactory", JSON.parse(raw) as unknown);
    if (parsed.bytecode !== "0x") {
      factory = { factoryAbi: parsed.abi, factoryBytecode: parsed.bytecode };
    }
  } catch {
    factory = undefined;
  }
  return { ajoAbi: ajo.abi, ajoBytecode: ajo.bytecode, tokenAbi: token.abi, ...factory };
}

/** Default connector backed by ethers and the loaded artifacts. */
export function ethersConnector(artifacts: AjoArtifacts): ContractConnector {
  return {
    connectAjo(address, signer) {
      return new Contract(
        address,
        artifacts.ajoAbi,
        signer as never,
      ) as unknown as AjoShieldContract;
    },
    connectToken(address, signer) {
      return new Contract(
        address,
        artifacts.tokenAbi,
        signer as never,
      ) as unknown as AjoTokenContract;
    },
    async deployAjo(signer, overrides) {
      const factory = new ContractFactory(
        artifacts.ajoAbi,
        artifacts.ajoBytecode,
        signer as never,
      );
      const contract = await factory.deploy(overrides);
      const tx = contract.deploymentTransaction();
      if (!tx) throw new Error("deployment transaction missing");
      return { address: await contract.getAddress(), tx: tx as unknown as QueuedTx };
    },
    async createCircleViaFactory(factoryAddress, signer, args, overrides) {
      if (!artifacts.factoryAbi) {
        throw new Error("AjoShieldFactory artifact missing; recompile contracts first");
      }
      const factory = new Contract(factoryAddress, artifacts.factoryAbi, signer as never);
      const tx = await factory.createCircle(...args, overrides);
      // Address comes from the CircleCreated receipt log, parsed by the
      // runner after the queue confirms (never from a staticCall race).
      return { ajoAddress: "", tx: tx as unknown as QueuedTx };
    },
  };
}

/** Read non-submitters + round deadline from a v2 AjoShield (view calls). */
export async function readMissingMembers(contract: {
  memberCount(): Promise<bigint>;
  members(i: bigint): Promise<string>;
  submittedThisRound(m: string): Promise<boolean>;
  roundDeadline(): Promise<bigint>;
}): Promise<{ missing: string[]; roundDeadline: bigint }> {
  const n = Number(await contract.memberCount());
  const missing: string[] = [];
  for (let i = 0; i < n; i++) {
    const m = await contract.members(BigInt(i));
    if (!(await contract.submittedThisRound(m))) missing.push(m);
  }
  return { missing, roundDeadline: await contract.roundDeadline() };
}

export interface JudgeSession {
  /** Fresh AjoShield deployment for this judge only. */
  ajoAddress: string;
  judgeAddress: string;
  botAddresses: [string, string, string];
  contributionTarget: bigint;
  bondTarget: bigint;
  /** What each bot fauceted and deposited (bond + full-cycle contributions). */
  depositPerBot: bigint;
  /** v2 durations passed to createCircle (seconds). */
  roundDuration: bigint;
  bondDuration: bigint;
  /** On-chain deadlines (unix seconds) when the ABI/reader exposes them. */
  bondDeadline?: bigint;
  roundDeadline?: bigint;
}

export interface AjoBotRunnerOptions {
  bots: readonly [BotTxQueue, BotTxQueue, BotTxQueue];
  /** Shared AjoTestToken address (public). Zero address = ledger-only direct path. */
  tokenAddress: string;
  fhe: FheEncryptAdapter;
  connector: ContractConnector;
  /** Cap on judge sessions created in a window. Default 20/hour. */
  sessionRateLimit?: { maxPerWindow: number; windowMs: number };
  now?: () => number;
  /** Fee overrides merged into every tx. Default BSC_TESTNET_GAS. */
  gas?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  /**
   * Artifact ABI of the AjoShield being deployed. Drives createCircle
   * arg building and v2 feature checks. Omit only in tests that assert
   * the assumed v2 spec order; production call sites must pass it, or a
   * v1 deployment would be called with 6 args and revert.
   */
  ajoAbi?: InterfaceAbi;
  /** Default v2 durations for judge sessions (see DEFAULT_*_SEC). */
  roundDuration?: bigint;
  bondDuration?: bigint;
  /** Optional on-chain deadline reader for session responses. */
  deadlineReader?: (
    ajoAddress: string,
  ) => Promise<{ bondDeadline?: bigint; roundDeadline?: bigint }>;
  /**
   * Optional reader of members who have not submitted this round plus
   * the round deadline. settleRound uses it to pre-fill via autoFill()
   * when more than MAX_SETTLE_AUTO_FILLS (3) are missing, since the
   * contract reverts TooManyAutoFills instead of exceeding HCU caps.
   */
  missingMembersReader?: (
    ajoAddress: string,
  ) => Promise<{ missing: string[]; roundDeadline?: bigint }>;
  /**
   * Optional deployed AjoShieldFactory: sessions then deploy+create in
   * one factory tx (registry + CircleCreated) instead of two txs.
   * Requires factoryAbi (receipt parse) and a connector that implements
   * createCircleViaFactory. Unset = direct deploy, the proven path.
   */
  factoryAddress?: string;
  factoryAbi?: InterfaceAbi;
  /** Optional default v3 AjoShieldRelayer address (Chain 97 default if omitted at call time). */
  relayerAddress?: string;
  /** Chain ID for v3 EIP-712 RelayedBid domain binding. Default 97n (BSC Testnet). */
  chainId?: bigint;
  /** Optional reader for v3 relayed batch state (current round + per-member relayer nonces). */
  relayerStateReader?: (
    ajoAddress: string,
    relayerAddress: string,
    members: readonly string[],
  ) => Promise<{ round: bigint; nonces: readonly bigint[] }>;
  /**
   * Optional per-stage timing sink (server.ts passes consoleTimingSink).
   * Receives stage names, public addresses and durations only.
   */
  timingSink?: StageTimingSink;
}

export class AjoBotRunner {
  private readonly bots: readonly [BotTxQueue, BotTxQueue, BotTxQueue];
  private readonly tokenAddress: string;
  private readonly fhe: FheEncryptAdapter;
  private readonly connector: ContractConnector;
  private readonly sessionRateLimit: { maxPerWindow: number; windowMs: number };
  private readonly now: () => number;
  private readonly gas: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  private readonly ajoAbi?: InterfaceAbi;
  private readonly defaultRoundDuration: bigint;
  private readonly defaultBondDuration: bigint;
  private readonly deadlineReader?: AjoBotRunnerOptions["deadlineReader"];
  private readonly missingMembersReader?: AjoBotRunnerOptions["missingMembersReader"];
  private readonly factoryAddress?: string;
  private readonly factoryAbi?: InterfaceAbi;
  private readonly relayerAddress?: string;
  private readonly chainId: bigint;
  private readonly relayerStateReader?: AjoBotRunnerOptions["relayerStateReader"];
  private readonly timingSink?: StageTimingSink;
  private sessionStarts: number[] = [];
  private prewarmer: DepositPrewarmer | null = null;
  /** Bid encryptions started at session create, keyed by lowercased circle. */
  private preparedBids = new Map<
    string,
    { bids: readonly bigint[]; startedAt: number; encs: Promise<EncryptedUint64Input>[] }
  >();
  private preparedBidMaxAgeMs = DEFAULT_PREPARED_BID_MAX_AGE_MS;

  private ov(nonce: number, gasLimit: bigint): TxOverrides {
    return { nonce, ...this.gas, gasLimit };
  }

  constructor(options: AjoBotRunnerOptions) {
    this.bots = options.bots;
    this.tokenAddress =
      options.tokenAddress === ZeroAddress
        ? ZeroAddress
        : assertAddress(options.tokenAddress, "tokenAddress");
    this.fhe = options.fhe;
    this.connector = options.connector;
    this.sessionRateLimit = options.sessionRateLimit ?? {
      maxPerWindow: 20,
      windowMs: 60 * 60 * 1000,
    };
    this.now = options.now ?? Date.now;
    this.gas = options.gas ?? { ...BSC_TESTNET_GAS };
    this.ajoAbi = options.ajoAbi;
    this.defaultRoundDuration = assertDurationSec(
      options.roundDuration ?? DEFAULT_ROUND_DURATION_SEC,
      "roundDuration",
    );
    this.defaultBondDuration = assertDurationSec(
      options.bondDuration ?? DEFAULT_BOND_DURATION_SEC,
      "bondDuration",
    );
    this.deadlineReader = options.deadlineReader;
    this.missingMembersReader = options.missingMembersReader;
    this.relayerAddress = options.relayerAddress
      ? assertAddress(options.relayerAddress, "relayerAddress")
      : undefined;
    this.chainId = options.chainId ?? 97n;
    this.relayerStateReader = options.relayerStateReader;
    this.timingSink = options.timingSink;
    this.factoryAddress = options.factoryAddress
      ? assertAddress(options.factoryAddress, "factoryAddress")
      : undefined;
    this.factoryAbi = options.factoryAbi;
    if (this.factoryAddress && !this.factoryAbi) {
      throw new Error("factoryAddress requires factoryAbi to parse CircleCreated");
    }
    const addrs = new Set(this.bots.map((b) => b.address.toLowerCase()));
    if (addrs.size !== 3) throw new Error("the 3 bots must have distinct addresses");
  }

  get botAddresses(): [string, string, string] {
    return [this.bots[0].address, this.bots[1].address, this.bots[2].address];
  }

  /**
   * Create a fresh judge session: deploy a new AjoShield, create the
   * [judge, bot1, bot2, bot3] circle, and have each bot faucet, deposit
   * and post its bond from deposit. The judge then faucets/deposits/
   * bonds from the demo UI; their bond flips the circle to Active.
   */
  async createJudgeSession(params: {
    judgeAddress: string;
    contributionTarget?: bigint;
    bondTarget?: bigint;
    /** Defaults to bond + contribution * 4 (bond plus a full 4-round cycle). */
    depositPerBot?: bigint;
    /** v2 durations (seconds); default 24h each, see DEFAULT_*_SEC. */
    roundDuration?: bigint;
    bondDuration?: bigint;
    /**
     * Bot bids to pre-encrypt for this circle once the bots have
     * bonded, so the judge's bonding time covers the encrypt cost.
     * Used by botSubmitRoundFromDeposit only if it gets the same bids.
     */
    prepareBids?: readonly [bigint, bigint, bigint];
  }): Promise<JudgeSession> {
    const judgeAddress = assertAddress(params.judgeAddress, "judgeAddress");
    if (this.botAddresses.some((a) => a.toLowerCase() === judgeAddress.toLowerCase())) {
      throw new Error("judgeAddress must not be one of the bot addresses");
    }
    const contributionTarget = params.contributionTarget ?? DEFAULT_CONTRIBUTION_TARGET;
    const bondTarget = params.bondTarget ?? DEFAULT_BOND_TARGET;
    assertUint64(contributionTarget, "contributionTarget");
    assertUint64(bondTarget, "bondTarget");
    if (contributionTarget === 0n || bondTarget === 0n) {
      throw new Error("contributionTarget and bondTarget must be non-zero (contract ZeroTarget)");
    }
    const depositPerBot = params.depositPerBot ?? bondTarget + contributionTarget * 4n;
    assertUint64(depositPerBot, "depositPerBot");
    const roundDuration = assertDurationSec(
      params.roundDuration ?? this.defaultRoundDuration,
      "roundDuration",
    );
    const bondDuration = assertDurationSec(
      params.bondDuration ?? this.defaultBondDuration,
      "bondDuration",
    );
    if (this.tokenAddress === ZeroAddress) {
      throw new Error(
        "createJudgeSession needs a token address for the deposit path; " +
          "use the direct postBond/submit path for ledger-only smoke tests",
      );
    }
    if (params.prepareBids) {
      if (params.prepareBids.length !== 3) throw new Error("prepareBids must have 3 bids");
      params.prepareBids.forEach((b, i) => assertUint64(b, `prepareBids[${i}]`));
    }
    // Rate cap first: a refused session must not consume prewarm slots.
    this.checkSessionRateCap();
    const t0 = performance.now();
    try {
      const session = await this.deployAndBond({
        judgeAddress, contributionTarget, bondTarget, depositPerBot, roundDuration, bondDuration,
      });
      this.reportStage("session", "session_total", session.ajoAddress, performance.now() - t0);
      // Judge bonds next (Step 2, wallet prompts); encrypt the bot bids
      // now so Step 3 only waits for the submit txs.
      if (params.prepareBids) this.prepareBotBids(session.ajoAddress, params.prepareBids);
      return session;
    } catch (err) {
      this.reportStage("session", "session_total", undefined, performance.now() - t0, false);
      throw err;
    } finally {
      // Refill claimed prewarm slots after this session's own txs, so
      // refill mints never queue ahead of them.
      this.prewarmer?.kick();
    }
  }

  /**
   * Start background pre-warm (pre-mint + pre-encrypt each bot's
   * deposit for the default session amount). Idempotent. Sessions with
   * a non-default deposit, or arriving before a slot is ready, use the
   * normal inline mint + encrypt path.
   */
  startDepositPrewarm(
    options: PrewarmOptions & { amount?: bigint; log?: (msg: string) => void } = {},
  ): DepositPrewarmer {
    if (this.tokenAddress === ZeroAddress) throw new Error("deposit prewarm needs a token address");
    if (this.prewarmer) return this.prewarmer;
    const amount = options.amount ?? DEFAULT_DEPOSIT_PER_BOT;
    assertUint64(amount, "prewarm amount");
    this.preparedBidMaxAgeMs = options.maxAgeMs ?? DEFAULT_PREPARED_BID_MAX_AGE_MS;
    this.prewarmer = new DepositPrewarmer(
      {
        bots: this.bots,
        tokenAddress: this.tokenAddress,
        amount,
        fhe: this.fhe,
        timingSink: this.timingSink,
        now: this.now,
        log: options.log,
        mint: (bot, value) =>
          bot.enqueue("prewarm faucetMint", async (signer, nonce) => {
            const token = this.connector.connectToken(this.tokenAddress, signer);
            return token.faucetMint(bot.address, value, this.ov(nonce, GAS_LIMITS.faucetMint));
          }),
      },
      options,
    );
    this.prewarmer.start();
    return this.prewarmer;
  }

  stopDepositPrewarm(): void {
    this.prewarmer?.stop();
    this.prewarmer = null;
  }

  get depositPrewarmer(): DepositPrewarmer | null {
    return this.prewarmer;
  }

  /**
   * Begin encrypting the 3 bot bids bound to (circle, bot). Nothing is
   * sent; the ciphertexts wait in memory until botSubmitRoundFromDeposit
   * claims them (single use) or they age out. Never logged.
   */
  prepareBotBids(ajoAddress: string, bids: readonly [bigint, bigint, bigint]): void {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    bids.forEach((b, i) => assertUint64(b, `bids[${i}]`));
    const nowMs = this.now();
    for (const [k, v] of this.preparedBids) {
      if (nowMs - v.startedAt >= this.preparedBidMaxAgeMs) this.preparedBids.delete(k);
    }
    while (this.preparedBids.size >= MAX_PREPARED_BID_CIRCLES) {
      this.preparedBids.delete(this.preparedBids.keys().next().value as string);
    }
    const encs = this.bots.map((bot, i) => {
      const p = timeStage(this.timingSink, "bids", `prep_bid_bot${i + 1}_encrypt`, ajo, () =>
        this.fhe.encryptUint64({ contractAddress: ajo, userAddress: bot.address, value: bids[i] }),
      );
      p.catch(() => {}); // a failed prep falls back to a fresh encrypt at submit
      return p;
    });
    this.preparedBids.set(ajo.toLowerCase(), { bids: [...bids], startedAt: nowMs, encs });
  }

  /** Claim prepared bid encryptions for this circle if they match and are fresh. */
  private takePreparedBids(ajo: string, bids: readonly bigint[]): Promise<EncryptedUint64Input>[] | null {
    const key = ajo.toLowerCase();
    const entry = this.preparedBids.get(key);
    if (!entry) return null;
    this.preparedBids.delete(key); // single use, matched or not
    const same = entry.bids.length === bids.length && entry.bids.every((b, i) => b === bids[i]);
    if (!same || this.now() - entry.startedAt >= this.preparedBidMaxAgeMs) return null;
    return entry.encs;
  }

  /** Timed body of createJudgeSession (inputs already validated). */
  private async deployAndBond(p: {
    judgeAddress: string;
    contributionTarget: bigint;
    bondTarget: bigint;
    depositPerBot: bigint;
    roundDuration: bigint;
    bondDuration: bigint;
  }): Promise<JudgeSession> {
    const { judgeAddress, contributionTarget, bondTarget, depositPerBot, roundDuration, bondDuration } = p;
    const t = <T>(stage: string, ajo: string | undefined, fn: () => Promise<T>) =>
      timeStage(this.timingSink, "session", stage, ajo, fn);

    // 1+2. Fresh circle per judge, sent through bot1's queue so its
    //    nonce stays serialized. Either direct deploy + createCircle,
    //    or one AjoShieldFactory.createCircle tx when configured.
    //    Args are built from the artifact ABI (v1 4-arg vs v2
    //    durations, any order; factory mirrors the child signature).
    const members = [judgeAddress, ...this.botAddresses];
    const createArgs = buildCreateCircleArgs(
      this.ajoAbi ? ajoFunctionInputs(this.ajoAbi, "createCircle") : undefined,
      {
        members,
        contributionTarget,
        bondTarget,
        token: this.tokenAddress,
        roundDuration,
        bondDuration,
      },
    );
    const deployT0 = performance.now();
    let ajoAddress = "";
    if (this.factoryAddress) {
      if (!this.connector.createCircleViaFactory) {
        throw new Error("factoryAddress set but connector has no createCircleViaFactory");
      }
      const factoryAddress = this.factoryAddress;
      const receipt = await this.bots[0].enqueue("factory createCircle", async (signer, nonce) => {
        const created = await this.connector.createCircleViaFactory!(
          factoryAddress,
          signer,
          createArgs,
          this.ov(nonce, GAS_LIMITS.createCircleViaFactory),
        );
        ajoAddress = created.ajoAddress;
        return created.tx;
      });
      if (!ajoAddress) {
        ajoAddress = parseFactoryCircleCreated(this.factoryAbi!, factoryAddress, receipt);
      }
    } else {
      await this.bots[0].enqueue("deploy fresh AjoShield", async (signer, nonce) => {
        const deployed = await this.connector.deployAjo(signer, this.ov(nonce, GAS_LIMITS.deployAjo));
        ajoAddress = deployed.address;
        return deployed.tx;
      });
      ajoAddress = assertAddress(ajoAddress, "deployed AjoShield address");
      await this.bots[0].enqueue("createCircle", async (signer, nonce) => {
        const ajo = this.connector.connectAjo(ajoAddress, signer);
        return ajo.createCircle(...createArgs, this.ov(nonce, GAS_LIMITS.createCircle));
      });
    }
    ajoAddress = assertAddress(ajoAddress, "circle AjoShield address");
    // deploy_circle is reported here, not via timeStage, so the line
    // carries the new circle address. A failed deploy shows up as
    // session_total FAILED.
    this.reportStage("session", "deploy_circle", ajoAddress, performance.now() - deployT0);

    // Deadlines for the session response. A read failure must not strand
    // a created circle before the bots bond: warn and continue.
    let deadlines: { bondDeadline?: bigint; roundDeadline?: bigint } = {};
    if (this.deadlineReader) {
      try {
        deadlines = { bondDeadline: BigInt(Math.floor(Date.now()/1000)) + bondDuration, roundDeadline: BigInt(Math.floor(Date.now()/1000)) + bondDuration + roundDuration };
      } catch (err) {
        console.warn(
          `[warn] deadline read failed for ${ajoAddress}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 3. Bots bond in parallel; each bot's own steps stay ordered by
    //    its queue. Encryption binds to (token, bot) for the deposit.
    //    Each bot reports bond_botN (its whole chain) plus sub-stages;
    //    encrypt overlaps the faucet tx, so its seconds are its own.
    //    A prewarm slot (confirmed mint, maybe a ready encryption)
    //    skips the faucet tx and, if ready, the encrypt wait.
    await allOrThrow(
      this.bots.map((bot, i) => {
        const b = `bond_bot${i + 1}`;
        return t(b, ajoAddress, async () => {
          const freshEncrypt = () =>
            this.fhe.encryptUint64({ contractAddress: this.tokenAddress, userAddress: bot.address, value: depositPerBot });
          const slot = this.prewarmer?.take(i, depositPerBot) ?? null;
          if (slot) this.reportStage("session", `${b}_prewarm_hit${slot.encrypted ? "" : "_mint_only"}`, ajoAddress, 0);
          const prepared = slot?.encrypted ?? null;
          const encP = t(`${b}_encrypt_deposit`, ajoAddress, () =>
            prepared ? prepared.catch(() => freshEncrypt()) : freshEncrypt(),
          );
          // Awaited after the faucet; this only stops an unhandled
          // rejection if encrypt fails while the faucet tx is pending.
          encP.catch(() => {});
          if (!slot) {
            await t(`${b}_faucet`, ajoAddress, () =>
              bot.enqueue("faucetMint", async (signer, nonce) => {
                const token = this.connector.connectToken(this.tokenAddress, signer);
                return token.faucetMint(bot.address, depositPerBot, this.ov(nonce, GAS_LIMITS.faucetMint));
              }),
            );
          }
          const sendDeposit = (enc: EncryptedUint64Input) =>
            bot.enqueue("confidentialTransferAndCall deposit", async (signer, nonce) => {
              const token = this.connector.connectToken(this.tokenAddress, signer);
              return token.confidentialTransferAndCall(
                ajoAddress,
                enc.handle,
                enc.inputProof,
                "0x",
                this.ov(nonce, GAS_LIMITS.confidentialTransferAndCall),
              );
            });
          const encDeposit = await encP;
          await t(`${b}_deposit`, ajoAddress, async () => {
            try {
              await sendDeposit(encDeposit);
            } catch (err) {
              // A prepared proof can go invalid if Zama rotates its
              // coprocessor signers. A revert changed nothing on chain
              // (minted balance intact), so one retry with a fresh
              // encryption is safe. Timeouts are never retried: the
              // tx may have landed.
              if (!prepared || !isRevertError(err)) throw err;
              console.warn(`[prewarm] ${b} deposit with prepared proof reverted; retrying once with a fresh encryption`);
              await t(`${b}_deposit_retry`, ajoAddress, async () => sendDeposit(await freshEncrypt()));
            }
          });
          await t(`${b}_post_bond`, ajoAddress, () =>
            bot.enqueue("postBondFromDeposit", async (signer, nonce) => {
              const ajo = this.connector.connectAjo(ajoAddress, signer);
              return ajo.postBondFromDeposit(this.ov(nonce, GAS_LIMITS.postBondFromDeposit));
            }),
          );
        });
      }),
    );

    return {
      ajoAddress,
      judgeAddress,
      botAddresses: this.botAddresses,
      contributionTarget,
      bondTarget,
      depositPerBot,
      roundDuration,
      bondDuration,
      ...deadlines,
    };
  }

  /**
   * Bots submit their sealed bids for the current round from deposit.
   * The judge submits their own bid from the UI; settle only after all
   * four submissions are in (contract RoundNotReady otherwise).
   */
  async botSubmitRoundFromDeposit(ajoAddress: string, bids: readonly [bigint, bigint, bigint]) {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    for (let i = 0; i < 3; i++) assertUint64(bids[i], `bids[${i}]`);
    // Bid values never reach the timing sink: stage names + seconds only.
    const t = <T>(stage: string, fn: () => Promise<T>) => timeStage(this.timingSink, "bids", stage, ajo, fn);
    const prepared = this.takePreparedBids(ajo, bids);
    if (prepared) this.reportStage("bids", "bids_prepared_hit", ajo, 0);
    await t("bids_total", () =>
      allOrThrow(
        this.bots.map((bot, i) =>
          t(`bid_bot${i + 1}`, async () => {
            const freshEncrypt = () =>
              this.fhe.encryptUint64({
                contractAddress: ajo,
                userAddress: bot.address,
                value: bids[i],
              });
            const encBid = await t(`bid_bot${i + 1}_encrypt`, () =>
              prepared ? prepared[i].catch(() => freshEncrypt()) : freshEncrypt(),
            );
            const send = (enc: EncryptedUint64Input) =>
              bot.enqueue("submitFromDeposit", async (signer, nonce) => {
                const contract = this.connector.connectAjo(ajo, signer);
                return contract.submitFromDeposit(enc.handle, enc.inputProof, this.ov(nonce, GAS_LIMITS.submitFromDeposit));
              });
            await t(`bid_bot${i + 1}_submit`, async () => {
              try {
                await send(encBid);
              } catch (err) {
                // Same rule as deposits: retry a reverted prepared proof
                // once, fresh. The contract's AlreadySubmitted guard
                // also blocks any double submit.
                if (!prepared || !isRevertError(err)) throw err;
                console.warn(`[prewarm] bot${i + 1} bid with prepared proof reverted; retrying once with a fresh encryption`);
                await t(`bid_bot${i + 1}_submit_retry`, async () => send(await freshEncrypt()));
              }
            });
          }),
        ),
      ),
    );
  }

  /**
   * Settle the current round. Anyone may call; bot1 does it here.
   * v2: after roundDeadline this auto-fills non-submitters in the same
   * tx (RoundAutoFilled); before the deadline with submissions missing
   * it reverts on-chain, exactly as v1 RoundNotReady did.
   */
  async settleRound(ajoAddress: string): Promise<{ txHash: string }> {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    const t = <T>(stage: string, fn: () => Promise<T>) => timeStage(this.timingSink, "settle", stage, ajo, fn);
    return t("settle_total", () => this.settleRoundTimed(ajo, t));
  }

  private async settleRoundTimed(
    ajo: string,
    t: <T>(stage: string, fn: () => Promise<T>) => Promise<T>,
  ): Promise<{ txHash: string }> {
    // HCU guard: contract in-tx auto-fills at most 3 missing members
    // (MAX_SETTLE_AUTO_FILLS); pre-fill the excess one tx each after
    // the deadline so settle cannot revert TooManyAutoFills.
    const reader = this.missingMembersReader;
    if (reader) {
      const { missing, roundDeadline } = await t("settle_read_missing", () => reader(ajo));
      const pastDeadline =
        roundDeadline !== undefined && BigInt(Math.floor(this.now() / 1000)) >= roundDeadline;
      if (pastDeadline && missing.length > 3) {
        for (const member of missing.slice(0, missing.length - 3)) {
          await this.autoFill(ajo, member);
        }
      }
    }
    let txHash = "";
    await t("settle_tx", () =>
      this.bots[0].enqueue("settleRound", async (signer, nonce) => {
        const contract = this.connector.connectAjo(ajo, signer);
        const tx = await contract.settleRound(this.ov(nonce, GAS_LIMITS.settleRound));
        txHash = tx.hash;
        return tx;
      }),
    );
    return { txHash };
  }

  private reportStage(flow: string, stage: string, ajoAddress: string | undefined, ms: number, ok = true): void {
    if (!this.timingSink) return;
    try {
      this.timingSink({ flow, stage, ...(ajoAddress ? { ajoAddress } : {}), ms, ok });
    } catch {
      /* timing must never fail a judge session */
    }
  }

  private requireV2(fn: string): void {
    if (this.ajoAbi && ajoFunctionInputs(this.ajoAbi, fn) === null) {
      throw new Error(
        `${fn}() is not in the loaded AjoShield artifact ABI (v1 contract?); ` +
          `recompile the v2 contract and restart before calling it`,
      );
    }
  }

  /**
   * Anchor a public potFull decryption on-chain (v2). Anyone may call;
   * bot1 pays. Idempotent handling lives with the caller: check
   * potFullVerified(round) first (contract may also no-op/revert on a
   * repeat, per its implementation).
   */
  async verifyPotFull(
    ajoAddress: string,
    round: bigint,
    pub: { abiEncodedClearValues: string; decryptionProof: string },
  ): Promise<{ txHash: string }> {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    if (round < 0n) throw new Error(`round must be non-negative, got ${round}`);
    this.requireV2("verifyPotFull");
    let txHash = "";
    await this.bots[0].enqueue("verifyPotFull", async (signer, nonce) => {
      const contract = this.connector.connectAjo(ajo, signer);
      if (!contract.verifyPotFull) throw new Error("verifyPotFull missing on connected contract");
      const tx = await contract.verifyPotFull(
        round,
        pub.abiEncodedClearValues,
        pub.decryptionProof,
        this.ov(nonce, GAS_LIMITS.verifyPotFull),
      );
      txHash = tx.hash;
      return tx;
    });
    return { txHash };
  }

  /** v2 bonding expiry: anyone may call after bondDeadline. Bot1 does. */
  async expireBonding(ajoAddress: string): Promise<{ txHash: string }> {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    this.requireV2("expireBonding");
    let txHash = "";
    await this.bots[0].enqueue("expireBonding", async (signer, nonce) => {
      const contract = this.connector.connectAjo(ajo, signer);
      if (!contract.expireBonding) throw new Error("expireBonding missing on connected contract");
      const tx = await contract.expireBonding(this.ov(nonce, GAS_LIMITS.expireBonding));
      txHash = tx.hash;
      return tx;
    });
    return { txHash };
  }

  /**
   * v2 split auto-fill for one member, only if the contract exposes
   * autoFill (settleRound may instead auto-fill in-tx; then this
   * throws a clear not-in-ABI error rather than sending a bad tx).
   */
  async autoFill(ajoAddress: string, member: string): Promise<{ txHash: string }> {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    const memberAddr = assertAddress(member, "member");
    this.requireV2("autoFill");
    const inputs = this.ajoAbi ? ajoFunctionInputs(this.ajoAbi, "autoFill") : null;
    let txHash = "";
    await this.bots[0].enqueue("autoFill", async (signer, nonce) => {
      const contract = this.connector.connectAjo(ajo, signer);
      if (!contract.autoFill) throw new Error("autoFill missing on connected contract");
      const tx =
        inputs && inputs.length === 0
          ? await contract.autoFill(this.ov(nonce, GAS_LIMITS.autoFill))
          : await contract.autoFill(memberAddr, this.ov(nonce, GAS_LIMITS.autoFill));
      txHash = tx.hash;
      return tx;
    });
    return { txHash };
  }

  /**
   * A bot grants a verifier permanent read of its own cleanStanding
   * boolean (v2, phase Complete). Only the member themself can grant,
   * so this runs on that bot's queue. Granting is irrevocable in this
   * ACL model and reveals exactly one bit.
   */
  async botGrantStandingProof(
    ajoAddress: string,
    botIndex: 0 | 1 | 2,
    verifier: string,
  ): Promise<{ txHash: string }> {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    const verifierAddr = assertAddress(verifier, "verifier");
    if (verifierAddr === ZeroAddress) throw new Error("verifier must not be the zero address");
    this.requireV2("grantStandingProof");
    let txHash = "";
    await this.bots[botIndex].enqueue("grantStandingProof", async (signer, nonce) => {
      const contract = this.connector.connectAjo(ajo, signer);
      if (!contract.grantStandingProof) {
        throw new Error("grantStandingProof missing on connected contract");
      }
      const tx = await contract.grantStandingProof(
        verifierAddr,
        this.ov(nonce, GAS_LIMITS.grantStandingProof),
      );
      txHash = tx.hash;
      return tx;
    });
    return { txHash };
  }

  /** Direct ledger path: bots post encrypted bonds without a token. */
  async botPostBondDirect(ajoAddress: string, bondValue: bigint) {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    assertUint64(bondValue, "bondValue");
    await allOrThrow(
      this.bots.map(async (bot) => {
        const enc = await this.fhe.encryptUint64({
          contractAddress: ajo,
          userAddress: bot.address,
          value: bondValue,
        });
        await bot.enqueue("postBond", async (signer, nonce) => {
          const contract = this.connector.connectAjo(ajo, signer);
          return contract.postBond(enc.handle, enc.inputProof, this.ov(nonce, GAS_LIMITS.postBond));
        });
      }),
    );
  }

  /**
   * Direct ledger path: bots submit encrypted contribution + sealed bid.
   * Two separate encrypted inputs with separate proofs, matching the
   * Hardhat test helper's shape.
   */
  async botSubmitDirect(
    ajoAddress: string,
    plans: readonly [
      { contribution: bigint; bid: bigint },
      { contribution: bigint; bid: bigint },
      { contribution: bigint; bid: bigint },
    ],
  ) {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    await allOrThrow(
      this.bots.map(async (bot, i) => {
        assertUint64(plans[i].contribution, `plans[${i}].contribution`);
        assertUint64(plans[i].bid, `plans[${i}].bid`);
        const encContribution = await this.fhe.encryptUint64({
          contractAddress: ajo,
          userAddress: bot.address,
          value: plans[i].contribution,
        });
        const encBid = await this.fhe.encryptUint64({
          contractAddress: ajo,
          userAddress: bot.address,
          value: plans[i].bid,
        });
        await bot.enqueue("submit", async (signer, nonce) => {
          const contract = this.connector.connectAjo(ajo, signer);
          return contract.submit(
            encContribution.handle,
            encContribution.inputProof,
            encBid.handle,
            encBid.inputProof,
            this.ov(nonce, GAS_LIMITS.submit),
          );
        });
      }),
    );
  }

  /** After cycle end: bots reclaim bond into claimable, then withdraw. */
  async botReclaimAndWithdraw(ajoAddress: string, amounts: readonly [bigint, bigint, bigint]) {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    await allOrThrow(
      this.bots.map(async (bot, i) => {
        assertUint64(amounts[i], `amounts[${i}]`);
        await bot.enqueue("reclaimBond", async (signer, nonce) => {
          const contract = this.connector.connectAjo(ajo, signer);
          return contract.reclaimBond(this.ov(nonce, GAS_LIMITS.reclaimBond));
        });
        const enc = await this.fhe.encryptUint64({
          contractAddress: ajo,
          userAddress: bot.address,
          value: amounts[i],
        });
        await bot.enqueue("withdraw", async (signer, nonce) => {
          const contract = this.connector.connectAjo(ajo, signer);
          return contract.withdraw(enc.handle, enc.inputProof, this.ov(nonce, GAS_LIMITS.withdraw));
        });
      }),
    );
  }

  private checkSessionRateCap(): void {
    const cutoff = this.now() - this.sessionRateLimit.windowMs;
    this.sessionStarts = this.sessionStarts.filter((t) => t > cutoff);
    if (this.sessionStarts.length >= this.sessionRateLimit.maxPerWindow) {
      throw new Error(
        `judge session rate cap hit (${this.sessionRateLimit.maxPerWindow} per ` +
          `${this.sessionRateLimit.windowMs}ms); refusing to drain bot tBNB`,
      );
    }
    this.sessionStarts.push(this.now());
  }

  /**
   * v3 hardened path: encrypt all 3 bot bids bound to (relayer, bot1),
   * collect off-chain EIP-712 RelayedBid signatures from each bot, and
   * submit them atomically in one AjoShieldRelayer.submitRelayedBidsBatch tx
   * paid by bot1 (zero gas and zero nonce increment on bot2/bot3).
   */
  async botSubmitRoundRelayed(
    ajoAddress: string,
    bids: readonly [bigint, bigint, bigint],
    options?: {
      relayerAddress?: string;
      chainId?: bigint;
      round?: bigint;
      nonces?: readonly [bigint, bigint, bigint];
      deadlineSec?: bigint;
      deadlineTtlSec?: bigint;
    },
  ): Promise<{
    txHash: string;
    round: bigint;
    relayerAddress: string;
    count: number;
    bids: SignedRelayedBid[];
  }> {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    const relayer = assertAddress(
      options?.relayerAddress ?? this.relayerAddress ?? V3_CHAIN97_ADDRESSES.relayer,
      "relayerAddress",
    );
    const chainId = options?.chainId ?? this.chainId;
    for (let i = 0; i < 3; i++) assertUint64(bids[i], `bids[${i}]`);

    let round = options?.round;
    let nonces: readonly bigint[] | undefined = options?.nonces;
    if (round === undefined || nonces === undefined) {
      const members = this.bots.map((b) => b.address);
      if (this.relayerStateReader) {
        const state = await this.relayerStateReader(ajo, relayer, members);
        round = round ?? state.round;
        nonces = nonces ?? state.nonces;
      } else if (this.bots[0].provider) {
        const runner = this.bots[0].provider as unknown as EthersContractRunner;
        if (round === undefined) {
          const ajoRead = new EthersContract(ajo, AJO_SHIELD_V3_ACTIONS_ABI, runner);
          round = BigInt(await ajoRead.currentRound());
        }
        if (nonces === undefined) {
          const relRead = new EthersContract(relayer, AJO_SHIELD_RELAYER_ABI, runner);
          nonces = await Promise.all(
            members.map(async (m) => BigInt(await relRead.relayNonce(ajo, m))),
          );
        }
      } else {
        throw new Error(
          "botSubmitRoundRelayed requires options.round & options.nonces, relayerStateReader, or a live provider",
        );
      }
    }
    if (nonces.length !== 3) {
      throw new Error(`botSubmitRoundRelayed expected 3 relayer nonces, got ${nonces.length}`);
    }

    const nowSec = BigInt(Math.floor(this.now() / 1000));
    const deadline = options?.deadlineSec ?? nowSec + (options?.deadlineTtlSec ?? 600n);
    const signedBids = await buildSignedRelayedBatch({
      chainId,
      relayerAddress: relayer,
      ajoAddress: ajo,
      round,
      batchSubmitterAddress: this.bots[0].address,
      fhe: this.fhe,
      nowSec,
      requests: this.bots.map((bot, i) => ({
        memberSigner: {
          getAddress: async () => bot.address,
          signTypedData: (domain, types, value) => bot.signTypedData(domain, types, value),
        },
        bid: bids[i],
        nonce: nonces[i],
        deadline,
      })),
    });

    let txHash = "";
    await this.bots[0].enqueue("submitRelayedBidsBatch", async (signer, nonce) => {
      const relayerContract: AjoShieldRelayerContract = this.connector.connectRelayer
        ? this.connector.connectRelayer(relayer, signer)
        : (new EthersContract(
            relayer,
            AJO_SHIELD_RELAYER_ABI,
            signer as unknown as EthersSigner,
          ) as unknown as AjoShieldRelayerContract);
      const tx = await relayerContract.submitRelayedBidsBatch(
        ajo,
        signedBids,
        this.ov(nonce, GAS_LIMITS.submitRelayedBidsBatch),
      );
      txHash = tx.hash;
      return tx;
    });

    return {
      txHash,
      round,
      relayerAddress: relayer,
      count: signedBids.length,
      bids: signedBids,
    };
  }

  /**
   * v3 hardened path: push uniform silent-zero ERC-7984 payouts to every
   * circle member in a single permissionless tx after settleRound().
   */
  async distributeRoundBatch(ajoAddress: string): Promise<{ txHash: string }> {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    let txHash = "";
    await this.bots[0].enqueue("distributeRoundBatch", async (signer, nonce) => {
      const contract = this.connector.connectAjo(ajo, signer);
      const ov = this.ov(nonce, GAS_LIMITS.distributeRoundBatch);
      const tx =
        typeof contract.distributeRoundBatch === "function"
          ? await contract.distributeRoundBatch(ov)
          : ((await new EthersContract(
              ajo,
              AJO_SHIELD_V3_ACTIONS_ABI,
              signer as unknown as EthersSigner,
            ).distributeRoundBatch(ov)) as unknown as QueuedTx);
      txHash = tx.hash;
      return tx;
    });
    return { txHash };
  }

  /**
   * v3 hardened path: sweep _reservePool to reserveRecipient once the circle
   * reaches Phase.Complete so zero dust stays locked.
   */
  async sweepReserve(ajoAddress: string): Promise<{ txHash: string }> {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    let txHash = "";
    await this.bots[0].enqueue("sweepReserve", async (signer, nonce) => {
      const contract = this.connector.connectAjo(ajo, signer);
      const ov = this.ov(nonce, GAS_LIMITS.sweepReserve);
      const tx =
        typeof contract.sweepReserve === "function"
          ? await contract.sweepReserve(ov)
          : ((await new EthersContract(
              ajo,
              AJO_SHIELD_V3_ACTIONS_ABI,
              signer as unknown as EthersSigner,
            ).sweepReserve(ov)) as unknown as QueuedTx);
      txHash = tx.hash;
      return tx;
    });
    return { txHash };
  }
}

async function main(): Promise<void> {
  const artifacts = await loadArtifacts();
  if (process.argv.includes("--check")) {
    console.log("AjoShield ABI functions:", REQUIRED_AJO_FNS.join(", "));
    console.log("AjoTestToken ABI functions:", REQUIRED_TOKEN_FNS.join(", "));
    const caps = ajoCapabilities(artifacts.ajoAbi);
    console.log(
      "v2 capabilities:",
      JSON.stringify({
        createCircleArgs: caps.createCircleInputs?.length ?? null,
        verifyPotFull: caps.hasVerifyPotFull,
        expireBonding: caps.hasExpireBonding,
        cleanStanding: caps.hasCleanStanding,
        deadlines: caps.hasDeadlines,
        autoFill: caps.hasAutoFill,
        factoryArtifact: Boolean(artifacts.factoryAbi),
      }),
    );
    console.log("Judge-session durations (sec):", durationsFromEnv());
    console.log("Artifacts OK. No keystores unlocked, nothing sent.");
    return;
  }

  // Public config here; the only secret env is BOT_KEYSTORE_PASSWORD
  // on the hosted bot API (Render), read inside loadBotKeystores.
  const rpcUrl = await pickRpcUrl(resolveRpcUrls(), { log: console.log });
  const tokenAddress = process.env.AJO_TOKEN_ADDRESS ?? "";
  if (!tokenAddress) {
    throw new Error("Set AJO_TOKEN_ADDRESS (public AjoTestToken address) before starting.");
  }
  assertAddress(tokenAddress, "AJO_TOKEN_ADDRESS");

  const provider = createBscProvider(rpcUrl);
  const network = await provider.getNetwork();
  if (network.chainId !== BSC_TESTNET_CHAIN_ID) {
    throw new Error(`Expected BSC testnet (97), connected to chainId ${network.chainId}`);
  }

  const loaded = await loadBotKeystores(provider, ["bot1", "bot2", "bot3"], {
    keystoreDir: process.env.BOT_KEYSTORE_DIR || undefined,
    sharedPassword: process.env.BOT_SHARED_PASSWORD === "1",
  });
  for (const bot of loaded) {
    const balance = await provider.getBalance(bot.address);
    console.log(`[ready] ${bot.name} ${bot.address} balance=${balance} wei`);
  }

  const fhe = new ZamaFheSdkAdapter({ chainId: 97, rpcUrl });
  await fhe.init();

  const runner = new AjoBotRunner({
    bots: [
      BotTxQueue.fromLoadedBot(loaded[0]),
      BotTxQueue.fromLoadedBot(loaded[1]),
      BotTxQueue.fromLoadedBot(loaded[2]),
    ],
    tokenAddress,
    fhe,
    connector: ethersConnector(artifacts),
    ajoAbi: artifacts.ajoAbi,
    ...durationsFromEnv(),
    factoryAddress: factoryAddressFromEnv(),
    factoryAbi: artifacts.factoryAbi,
  });
  console.log("AjoBotRunner ready for judge sessions.", { bots: runner.botAddresses });
  // HTTP service lives in server.ts (npm run server): keystores unlock
  // once at boot and the FHE client stays cached.
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
