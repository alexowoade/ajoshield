/**
 * Live bonding-expiry smoke on BSC testnet (chain 97), one wallet.
 *
 * Proves the last v2 contract path the Round 0 / full-cycle runs do
 * not exercise: a factory circle where only the judge bonds and the
 * three bot members ghost bonding. expireBonding() must revert
 * DeadlineNotReached before bondDeadline; after the deadline anyone
 * may abort the circle (phase Aborted, BondingExpired(1)), then the
 * judge reclaims bond 50 + surplus deposit 70 into claimable 120 and
 * withdraws exactly 120 back to the AjoTestToken wallet balance.
 *
 * Arithmetic (contracts/AjoShield.sol): deposit 120, then
 * postBondFromDeposit moves min(120, bondTarget=50) to bond and
 * leaves 70 in deposit. reclaimBond sweeps bond + deposit into
 * claimable (50 + 70 = 120, both sources zeroed); withdraw(120) in
 * phase Aborted debits claimable only and returns the actual token
 * amount. The judge's token balance is decrypted before the faucet
 * (baseline) and after withdraw; the delta must be exactly +120.
 * Demo amounts are public by construction (faucetMint is plaintext).
 *
 * Deliberately reuses the proven live-round / live-cycle machinery
 * instead of a standalone script: RPC probe before the password
 * prompt (rpc.ts), masked keystore loading (keystore.ts), the real
 * @zama-fhe/sdk 3.9.2 adapter (fheAdapter.ts; a pasted standalone
 * version used an invalid {provider, signer} raw-ethers SDK config),
 * per-wallet nonce queue (botQueue.ts), pinned gas limits
 * (runner.ts GAS_LIMITS / BSC_TESTNET_GAS), factory CircleCreated
 * receipt parsing (never a racy circleCount index), multi-RPC
 * deadline waiting (liveCycleSmoke.ts), and landed-tx checks before
 * any retry so a tx that landed despite an RPC timeout is adopted,
 * never blindly resent into a second deposit/withdraw.
 *
 * Timing: deposit encryption (cold KMS verify included) and
 * faucetMint finish BEFORE factory.createCircle starts the
 * bondDeadline clock. bondDuration defaults to 180s (min 120s), not
 * 45s: after createCircle, deposit + postBondFromDeposit are two
 * more sequential txs on flaky public seed RPCs, and the
 * early-expire guard needs real margin inside the window. The cost
 * is a longer deadline wait. Withdraw encryption is done while
 * waiting (it is bound to the circle address, unknown before
 * createCircle, so it cannot be pre-encrypted).
 *
 * Resume: failure after "[factory]" does not spend the circle.
 * Rerun with AJO_BOND_EXPIRY_RESUME_AJO=<ajo> (optional
 * AJO_BOND_EXPIRY_RESUME_CIRCLE_ID=<id>). Resume validates
 * members/token/targets/phase/bondsPosted against this plan, then
 * classifies the judge's encrypted bond/deposit/claimable state and
 * continues from the exact stage (needs-deposit, needs-bond,
 * bonded, aborted-needs-reclaim, aborted-needs-withdraw, already
 * recovered). The early-expire revert is only claimed when this run
 * actually proves it before the deadline; a resume after the
 * deadline logs it as not-in-this-run.
 *
 * Env (public values only): AJO_TOKEN_ADDRESS, AJO_FACTORY_ADDRESS,
 * AJO_BOND_DURATION_SEC (default 180, 120..3600),
 * AJO_ROUND_DURATION_SEC (default 180, 60..86400; rounds never run
 * in this smoke, the value only has to be valid),
 * AJO_BOND_EXPIRY_RESUME_AJO, AJO_BOND_EXPIRY_RESUME_CIRCLE_ID,
 * JUDGE_KEYSTORE (default ajoshield_deployer), BOT_KEYSTORE_DIR.
 * Only the judge keystore is unlocked; bot1/bot2/bot3 are public
 * ghost member addresses and never transact.
 */
import { Contract, Interface, formatEther, id, type Signer } from "ethers";
import { fileURLToPath } from "node:url";
import { BotTxQueue } from "./botQueue.js";
import {
  ZamaFheSdkAdapter,
  assertAddress,
  assertHandle,
  type HexBytes,
} from "./fheAdapter.js";
import { loadKeystores, type LoadedBot } from "./keystore.js";
import {
  DEFAULT_FACTORY,
  DEFAULT_TOKEN,
  SEPOLIA_CUSDC_MOCK,
  fetchChainTimestamp,
  waitForChainDeadline,
  type ReceiptLog,
} from "./liveCycleSmoke.js";
import { PHASES, assertBalanceFloors } from "./liveRound.js";
import { createBscProvider, pickRpcUrl, resolveRpcUrls, retryRead } from "./rpc.js";
import {
  BSC_TESTNET_CHAIN_ID,
  BSC_TESTNET_GAS,
  GAS_LIMITS,
  ajoCapabilities,
  ajoFunctionInputs,
  buildCreateCircleArgs,
  loadArtifacts,
  parseFactoryCircleCreated,
} from "./runner.js";

/** Ghost members: public bot addresses, never unlocked or funded here. */
export const GHOST_BOTS = [
  "0x5c6dA4F70fdBE0E265C382B123860e75757f72c8", // bot1
  "0x2271449e996f3eaF5277AdB1E8C2d6F264B91674", // bot2
  "0xe6FE2F4fCB8E6cbdfd8d2D3C5dF35E4a0D6EAC49", // bot3
] as const;

export const BOND_EXPIRY_PLAN = {
  contributionTarget: 100n,
  bondTarget: 50n,
  surplusDeposit: 70n,
  totalDeposit: 120n, // bondTarget + surplusDeposit
} as const;

/** Judge pays factory create (upfront 8M gas x 2 gwei = 0.016 tBNB). */
export const BOND_EXPIRY_MIN_JUDGE_WEI = 30_000_000_000_000_000n; // 0.03
/** Resume: no factory create left. */
export const BOND_EXPIRY_RESUME_MIN_JUDGE_WEI = 10_000_000_000_000_000n; // 0.01

export function parseBondExpiryDurations(env: NodeJS.ProcessEnv = process.env): {
  roundDuration: bigint;
  bondDuration: bigint;
} {
  const parse = (
    name: string,
    raw: string | undefined,
    fallback: bigint,
    min: bigint,
    max: bigint,
  ) => {
    if (raw === undefined || raw === "") return fallback;
    if (!/^\d+$/.test(raw.trim())) {
      throw new Error(`${name} must be a positive integer number of seconds, got "${raw}"`);
    }
    const value = BigInt(raw.trim());
    if (value < min || value > max) {
      throw new Error(`${name} must be ${min}..${max} seconds for this smoke, got ${value}`);
    }
    return value;
  };
  return {
    roundDuration: parse("AJO_ROUND_DURATION_SEC", env.AJO_ROUND_DURATION_SEC, 180n, 60n, 86_400n),
    bondDuration: parse("AJO_BOND_DURATION_SEC", env.AJO_BOND_DURATION_SEC, 180n, 120n, 3_600n),
  };
}

/** Resume target from env; both values are public on-chain ids. */
export function parseBondExpiryResumeEnv(env: NodeJS.ProcessEnv = process.env): {
  ajoAddress: string;
  circleId: bigint | null;
} | null {
  const rawAjo = env.AJO_BOND_EXPIRY_RESUME_AJO?.trim();
  const rawId = env.AJO_BOND_EXPIRY_RESUME_CIRCLE_ID?.trim();
  if (!rawAjo && !rawId) return null;
  if (!rawAjo) {
    throw new Error("AJO_BOND_EXPIRY_RESUME_CIRCLE_ID set without AJO_BOND_EXPIRY_RESUME_AJO");
  }
  const ajoAddress = assertAddress(rawAjo, "AJO_BOND_EXPIRY_RESUME_AJO");
  let circleId: bigint | null = null;
  if (rawId) {
    if (!/^\d+$/.test(rawId)) {
      throw new Error(
        `AJO_BOND_EXPIRY_RESUME_CIRCLE_ID must be a non-negative integer, got "${rawId}"`,
      );
    }
    circleId = BigInt(rawId);
  }
  return { ajoAddress, circleId };
}

export const DEADLINE_NOT_REACHED_SELECTOR = id("DeadlineNotReached()")
  .slice(0, 10)
  .toLowerCase();

/** True only for the contract's DeadlineNotReached() custom error. */
export function isDeadlineNotReachedError(err: unknown): boolean {
  const e = err as { data?: unknown; message?: string } | null;
  const data = typeof e?.data === "string" ? e.data.toLowerCase() : "";
  if (data.startsWith(DEADLINE_NOT_REACHED_SELECTOR)) return true;
  return (e?.message ?? "").toLowerCase().includes(DEADLINE_NOT_REACHED_SELECTOR);
}

/** Assert the expireBonding receipt carries BondingExpired(bondsPosted). */
export function assertBondingExpiredEvent(
  ajoAbi: ConstructorParameters<typeof Interface>[0],
  ajoAddress: string,
  logs: readonly ReceiptLog[],
  bondsPosted: bigint,
): void {
  const iface = new Interface(ajoAbi);
  for (const log of logs) {
    if (log.address.toLowerCase() !== ajoAddress.toLowerCase()) continue;
    let parsed;
    try {
      parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      continue;
    }
    if (parsed?.name === "BondingExpired" && BigInt(parsed.args.bondsPosted) === bondsPosted) {
      return;
    }
  }
  throw new Error(`BondingExpired(${bondsPosted}) event missing from expireBonding receipt`);
}

export interface BondExpiryCircleState {
  phase: number;
  currentRound: bigint;
  bondsPosted: bigint;
  memberCount: bigint;
  members: string[];
  token: string;
  contributionTarget: bigint;
  bondTarget: bigint;
  bondDuration: bigint;
}

/**
 * Validate an existing circle against this smoke's exact plan before
 * resuming it. Anything unexpected refuses: resuming the wrong
 * circle would silently invalidate the 50 + 70 = 120 arithmetic.
 */
export function planBondExpiryResume(
  state: BondExpiryCircleState,
  expectedMembers: readonly string[],
  expectedToken: string,
): { phase: number; bondsPosted: bigint } {
  const fail = (why: string): never => {
    throw new Error(`bond-expiry resume refused: ${why}`);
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
  if (
    state.contributionTarget !== BOND_EXPIRY_PLAN.contributionTarget ||
    state.bondTarget !== BOND_EXPIRY_PLAN.bondTarget
  ) {
    fail(
      `targets contribution=${state.contributionTarget} bond=${state.bondTarget}, ` +
        `expected ${BOND_EXPIRY_PLAN.contributionTarget}/${BOND_EXPIRY_PLAN.bondTarget}`,
    );
  }
  if (state.phase !== 1 && state.phase !== 4) {
    fail(`phase=${PHASES[state.phase] ?? state.phase}, expected Bonding or Aborted`);
  }
  if (state.currentRound !== 0n) fail(`currentRound=${state.currentRound}, expected 0`);
  if (state.bondsPosted !== 0n && state.bondsPosted !== 1n) {
    fail(`bondsPosted=${state.bondsPosted}, expected 0 or 1 (only the judge bonds)`);
  }
  if (state.bondDuration < 1n || state.bondDuration > 3_600n) {
    fail(`bondDuration=${state.bondDuration}s, expected 1..3600 for this smoke`);
  }
  return { phase: state.phase, bondsPosted: state.bondsPosted };
}

export type BondExpiryStage =
  | "needs-deposit"
  | "needs-bond"
  | "bonded"
  | "aborted-needs-reclaim"
  | "aborted-needs-withdraw"
  | "recovered"
  | "recovery-only";

/**
 * Classify the judge's encrypted state into the exact next stage.
 * Anything off-plan throws: guessing here is how a second deposit or
 * a double withdraw happens. "recovery-only" means funds can still
 * be recovered (bond never posted, so the 50/70 split was never
 * proven); the caller recovers and reports the proof incomplete.
 */
export function classifyBondExpiryStage(params: {
  phase: number;
  bondsPosted: bigint;
  bond: bigint;
  deposit: bigint;
  claimable: bigint;
}): BondExpiryStage {
  const { phase, bondsPosted, bond, deposit, claimable } = params;
  const { bondTarget, surplusDeposit, totalDeposit } = BOND_EXPIRY_PLAN;
  if (phase === 1) {
    if (bondsPosted === 0n && bond === 0n && deposit === 0n && claimable === 0n) {
      return "needs-deposit";
    }
    if (bondsPosted === 0n && bond === 0n && deposit === totalDeposit && claimable === 0n) {
      return "needs-bond";
    }
    if (
      bondsPosted === 1n &&
      bond === bondTarget &&
      deposit === surplusDeposit &&
      claimable === 0n
    ) {
      return "bonded";
    }
  }
  if (phase === 4) {
    if (
      bondsPosted === 1n &&
      bond === bondTarget &&
      deposit === surplusDeposit &&
      claimable === 0n
    ) {
      return "aborted-needs-reclaim";
    }
    if (bondsPosted === 1n && bond === 0n && deposit === 0n && claimable === totalDeposit) {
      return "aborted-needs-withdraw";
    }
    if (bondsPosted === 1n && bond === 0n && deposit === 0n && claimable === 0n) {
      return "recovered";
    }
    // Bond never posted before the abort: the whole deposit (or the
    // already-reclaimed claimable) is still recoverable, but the
    // bond + surplus split proof is not in this circle.
    if (
      bondsPosted === 0n &&
      bond === 0n &&
      ((deposit === totalDeposit && claimable === 0n) ||
        (deposit === 0n && claimable === totalDeposit) ||
        (deposit === 0n && claimable === 0n))
    ) {
      return "recovery-only";
    }
  }
  throw new Error(
    `bond-expiry state off-plan: phase=${PHASES[phase] ?? phase} bondsPosted=${bondsPosted} ` +
      `bond=${bond} deposit=${deposit} claimable=${claimable}; refusing to guess the next step`,
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ZERO_HANDLE = `0x${"0".repeat(64)}`;

async function main(): Promise<void> {
  // Probe RPC BEFORE the password prompt (17 Dec post-password hang).
  const rpcUrls = resolveRpcUrls();
  let rpcUrl = await pickRpcUrl(rpcUrls, { log: console.log });
  const tokenAddress = assertAddress(
    process.env.AJO_TOKEN_ADDRESS ?? DEFAULT_TOKEN,
    "AJO_TOKEN_ADDRESS",
  );
  const factoryAddress = assertAddress(
    process.env.AJO_FACTORY_ADDRESS ?? DEFAULT_FACTORY,
    "AJO_FACTORY_ADDRESS",
  );
  if (tokenAddress.toLowerCase() === SEPOLIA_CUSDC_MOCK.toLowerCase()) {
    throw new Error(
      "AJO_TOKEN_ADDRESS is the Sepolia cUSDCMock lookalike (zero code on chain 97); refusing",
    );
  }
  const resume = parseBondExpiryResumeEnv();
  const { roundDuration, bondDuration } = parseBondExpiryDurations();
  const judgeKeystore = process.env.JUDGE_KEYSTORE?.trim() || "ajoshield_deployer";
  if (/[/\\]/.test(judgeKeystore)) {
    throw new Error(`JUDGE_KEYSTORE must be a keystore name, not a path: "${judgeKeystore}"`);
  }

  let provider = createBscProvider(rpcUrl);
  if (
    (await retryRead("getNetwork", () => provider.getNetwork())).chainId !== BSC_TESTNET_CHAIN_ID
  ) {
    throw new Error("Expected BSC testnet (97)");
  }
  const artifacts = await loadArtifacts();
  const caps = ajoCapabilities(artifacts.ajoAbi);
  if (!artifacts.factoryAbi) {
    throw new Error("AjoShieldFactory artifact missing; run npm run compile in repo root");
  }
  if (!caps.hasExpireBonding || !caps.hasDeadlines) {
    throw new Error("Loaded AjoShield artifact is not v2 (expireBonding/deadlines missing)");
  }
  for (const fn of ["bondOf", "depositOf", "claimableOf", "reclaimBond", "withdraw"]) {
    if (!ajoFunctionInputs(artifacts.ajoAbi, fn)) {
      throw new Error(`AjoShield artifact is missing ${fn}(); recompile`);
    }
  }
  if (!ajoFunctionInputs(artifacts.tokenAbi, "confidentialBalanceOf")) {
    throw new Error("AjoTestToken artifact is missing confidentialBalanceOf(); recompile");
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

  const [judgeLoaded] = await loadKeystores(provider, [judgeKeystore], {
    keystoreDir: process.env.BOT_KEYSTORE_DIR || undefined,
  });
  let judge: LoadedBot = judgeLoaded;
  const expectedMembers = [judge.address, ...GHOST_BOTS];
  if (new Set(expectedMembers.map((m) => m.toLowerCase())).size !== 4) {
    throw new Error("judge address collides with a ghost bot address; members must be distinct");
  }
  const judgeBalance = await retryRead("getBalance judge", () =>
    provider.getBalance(judge.address),
  );
  console.log(`[balance] judge ${judge.address} ${formatEther(judgeBalance)} tBNB`);
  assertBalanceFloors([
    {
      name: "judge",
      address: judge.address,
      balanceWei: judgeBalance,
      minWei: resume ? BOND_EXPIRY_RESUME_MIN_JUDGE_WEI : BOND_EXPIRY_MIN_JUDGE_WEI,
    },
  ]);

  const fhe = new ZamaFheSdkAdapter({ chainId: 97, rpcUrl });
  await fhe.init();

  let queue = new BotTxQueue({
    name: judge.name,
    address: judge.address,
    signer: judge.signer,
  });
  const ov = (nonce: number, gasLimit: bigint) => ({ nonce, ...BSC_TESTNET_GAS, gasLimit });
  const tokenBy = (signer: Signer) => new Contract(tokenAddress, artifacts.tokenAbi, signer);
  const tokenRead = () => new Contract(tokenAddress, artifacts.tokenAbi, provider);
  const ajoBy = (signer: Signer) => new Contract(ajoAddress, artifacts.ajoAbi, signer);

  let ajoAddress = resume?.ajoAddress ?? "";
  let circleId: bigint | null = resume?.circleId ?? null;
  let ajo: Contract | null = resume ? new Contract(ajoAddress, artifacts.ajoAbi, provider) : null;
  let earlyRevertProof = resume ? "not-in-this-run" : "not-proven";
  let expireTx = "";
  let reclaimTx = "";
  let withdrawTx = "";
  let recoveredDelta: bigint | null = null;
  let tokenBaseline: bigint | null = null;

  const resumeHint = () =>
    ajoAddress
      ? `circle is resumable, rerun with AJO_BOND_EXPIRY_RESUME_AJO=${ajoAddress}` +
        (circleId !== null ? ` AJO_BOND_EXPIRY_RESUME_CIRCLE_ID=${circleId}` : "") +
        " npm run live-bond-expiry"
      : "no circle created yet; rerun fresh";

  /**
   * Re-probe every endpoint and reconnect signer/queue/reads if a
   * healthier endpoint wins. Only called when no tx is in flight.
   * The FHE adapter keeps its original endpoint (KMS key cache).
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
    judge = { ...judge, signer: judge.signer.connect(provider) };
    queue = new BotTxQueue({ name: judge.name, address: judge.address, signer: judge.signer });
    if (ajoAddress) ajo = new Contract(ajoAddress, artifacts.ajoAbi, provider);
    return true;
  };

  /** Plain read with retry, then one endpoint rotation + retry. */
  const read = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await retryRead(label, fn, 2);
    } catch (err) {
      console.log(
        `[rpc] read ${label} failed (${err instanceof Error ? err.message : String(err)}); rotating`,
      );
      await rotateRpc(`read ${label}`);
      return retryRead(label, fn, 2);
    }
  };

  /** Decrypt one judge-owned euint64 handle; zero handle reads as 0. */
  const decryptUint = async (
    contractAddress: string,
    handleRaw: unknown,
    label: string,
  ): Promise<bigint> => {
    const handle = String(handleRaw);
    if (handle.toLowerCase() === ZERO_HANDLE) return 0n;
    return fhe.decryptUserUint64({
      signer: judge.signer,
      contractAddress,
      handle: assertHandle(handle, `${label} handle`) as HexBytes,
    });
  };
  const ajoValue = async (fn: "bondOf" | "depositOf" | "claimableOf"): Promise<bigint> =>
    decryptUint(ajoAddress, await read(fn, () => ajo![fn](judge.address)), fn);
  const tokenBalance = async (): Promise<bigint> =>
    decryptUint(
      tokenAddress,
      await read("confidentialBalanceOf", () =>
        tokenRead().confidentialBalanceOf(judge.address),
      ),
      "confidentialBalanceOf",
    );
  const encryptedState = async () => ({
    bond: await ajoValue("bondOf"),
    deposit: await ajoValue("depositOf"),
    claimable: await ajoValue("claimableOf"),
  });

  /**
   * Send one judge tx with landed-tx recovery: on failure, rotate
   * endpoint, fetch the receipt by hash if known, and check on-chain
   * state before retrying once. A tx that landed despite a timeout
   * is adopted, never blindly resent (a second deposit/withdraw
   * would break the exact 120 arithmetic). A reverted receipt never
   * retries. An inconclusive landed check also never retries.
   */
  const sendTx = async (
    label: string,
    gasLimit: bigint,
    send: (signer: Signer, overrides: ReturnType<typeof ov>) => Promise<{
      hash: string;
      wait: () => Promise<{ status: number | null; logs?: readonly ReceiptLog[] } | null>;
    }>,
    landed?: () => Promise<boolean>,
  ): Promise<{ txHash: string; receipt: { logs?: readonly ReceiptLog[] } | null }> => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      let txHash = "";
      try {
        const receipt = await queue.enqueue(label, async (signer, nonce) => {
          const tx = await send(signer as unknown as Signer, ov(nonce, gasLimit));
          txHash = tx.hash;
          return tx;
        });
        return { txHash, receipt };
      } catch (err) {
        console.log(
          `[tx] ${label} attempt ${attempt} failed (${err instanceof Error ? err.message : String(err)})`,
        );
        await rotateRpc(label);
        if (txHash) {
          const receipt = await read("getTransactionReceipt", () =>
            provider.getTransactionReceipt(txHash),
          ).catch(() => null);
          if (receipt && receipt.status === 1) {
            console.log(`[tx] ${label} landed despite the error; adopting tx=${txHash}`);
            return { txHash, receipt };
          }
          if (receipt && receipt.status === 0) {
            throw new Error(`${label} reverted on-chain (tx ${txHash}); ${resumeHint()}`);
          }
        }
        if (landed) {
          await sleep(3_000);
          let isLanded: boolean;
          try {
            isLanded = await landed();
          } catch (checkErr) {
            throw new Error(
              `${label} failed and the landed check is inconclusive ` +
                `(${checkErr instanceof Error ? checkErr.message : String(checkErr)}); ` +
                `not retrying blindly; ${resumeHint()}`,
            );
          }
          if (isLanded) {
            console.log(`[tx] ${label} landed despite the error; adopting on-chain state`);
            return { txHash: txHash || "landed-hash-unknown", receipt: null };
          }
        }
        if (attempt === 2) throw new Error(`${label} failed twice; ${resumeHint()}`);
      }
    }
    throw new Error(`${label} unreachable; ${resumeHint()}`);
  };

  const readCircleState = async (): Promise<BondExpiryCircleState> => {
    const members: string[] = [];
    for (let i = 0; i < 4; i++) {
      members.push(String(await read(`members ${i}`, () => ajo!.members(i))));
    }
    return {
      phase: Number(await read("phase", () => ajo!.phase())),
      currentRound: BigInt(await read("currentRound", () => ajo!.currentRound())),
      bondsPosted: BigInt(await read("bondsPosted", () => ajo!.bondsPosted())),
      memberCount: BigInt(await read("memberCount", () => ajo!.memberCount())),
      members,
      token: String(await read("token", () => ajo!.token())),
      contributionTarget: BigInt(
        await read("contributionTarget", () => ajo!.contributionTarget()),
      ),
      bondTarget: BigInt(await read("bondTarget", () => ajo!.bondTarget())),
      bondDuration: BigInt(await read("bondDuration", () => ajo!.bondDuration())),
    };
  };

  /** Encrypt + faucet + deposit 120, then post the bond. */
  const depositAndBond = async (encDeposit: {
    handle: HexBytes;
    inputProof: HexBytes;
  }): Promise<void> => {
    const { txHash: depositTx } = await sendTx(
      "deposit 120",
      GAS_LIMITS.confidentialTransferAndCall,
      (signer, overrides) =>
        tokenBy(signer).confidentialTransferAndCall(
          ajoAddress,
          encDeposit.handle,
          encDeposit.inputProof,
          "0x",
          overrides,
        ),
      async () => (await ajoValue("depositOf")) === BOND_EXPIRY_PLAN.totalDeposit,
    );
    console.log(`[deposit] tx=${depositTx} amount=${BOND_EXPIRY_PLAN.totalDeposit}`);
    await postBond();
  };

  const postBond = async (): Promise<void> => {
    const { txHash: bondTx } = await sendTx(
      "postBondFromDeposit",
      GAS_LIMITS.postBondFromDeposit,
      (signer, overrides) => ajoBy(signer).postBondFromDeposit(overrides),
      async () => BigInt(await read("bondsPosted", () => ajo!.bondsPosted())) === 1n,
    );
    const bondsPosted = BigInt(await read("bondsPosted", () => ajo!.bondsPosted()));
    const phase = Number(await read("phase", () => ajo!.phase()));
    console.log(
      `[bonded 1/4] bondTx=${bondTx} bondsPosted=${bondsPosted} phase=${PHASES[phase] ?? phase}`,
    );
    if (bondsPosted !== 1n || phase !== 1) {
      throw new Error(
        `expected Bonding with bondsPosted=1 after judge bond, got phase=${PHASES[phase] ?? phase} ` +
          `bondsPosted=${bondsPosted}; ${resumeHint()}`,
      );
    }
  };

  const faucetAndEncryptDeposit = async (): Promise<{
    handle: HexBytes;
    inputProof: HexBytes;
  }> => {
    tokenBaseline = await tokenBalance();
    console.log(`[token] judge balance before faucet=${tokenBaseline}`);
    const tEnc = Date.now();
    const encDeposit = await fhe.encryptUint64({
      contractAddress: tokenAddress,
      userAddress: judge.address,
      value: BOND_EXPIRY_PLAN.totalDeposit,
    });
    console.log(
      `[pre-encrypt] deposit(${BOND_EXPIRY_PLAN.totalDeposit}) encrypted (${Date.now() - tEnc} ms, incl. any cold KMS verify)`,
    );
    const { txHash: faucetTx } = await sendTx(
      "faucetMint 120",
      GAS_LIMITS.faucetMint,
      (signer, overrides) =>
        tokenBy(signer).faucetMint(judge.address, BOND_EXPIRY_PLAN.totalDeposit, overrides),
      async () => (await tokenBalance()) >= tokenBaseline! + BOND_EXPIRY_PLAN.totalDeposit,
    );
    console.log(`[faucet] tx=${faucetTx} amount=${BOND_EXPIRY_PLAN.totalDeposit}`);
    return encDeposit;
  };

  /** Chain-time sample across all endpoints; null if none answered. */
  const chainSample = async () => {
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        return await fetchChainTimestamp(rpcUrls);
      } catch (err) {
        console.log(
          `[bonding] chain-time sample attempt ${attempt} failed (${err instanceof Error ? err.message : String(err)})`,
        );
        await sleep(5_000);
      }
    }
    return null;
  };

  /**
   * Early expire must revert with exactly DeadlineNotReached().
   * Runs immediately after bonding, before decrypts/encryption eat
   * the window; needs >= 15s margin so the staticCall cannot race
   * the deadline itself.
   */
  const proveEarlyExpireReverts = async (deadline: bigint): Promise<void> => {
    const sample = await chainSample();
    const remaining = sample ? deadline - sample.timestamp : null;
    console.log(
      `[bonding] bot1,bot2,bot3 ghosted; bondDeadline=${deadline} ` +
        `chainNow=${sample?.timestamp ?? "unknown"} remaining=${remaining ?? "unknown"}s`,
    );
    if (!sample || remaining === null || remaining < 15n) {
      console.log(
        "[guard] deadline too close/passed (or chain time unreadable); early-expire revert " +
          "cannot be proven in this run and is not claimed here",
      );
      return;
    }
    try {
      await ajoBy(judge.signer).expireBonding.staticCall();
      throw new Error("SECURITY FAIL: expireBonding staticCall succeeded before bondDeadline");
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("SECURITY FAIL")) throw err;
      if (!isDeadlineNotReachedError(err)) {
        throw new Error(
          `early expireBonding reverted, but not DeadlineNotReached: ` +
            `${err instanceof Error ? err.message : String(err)}; ${resumeHint()}`,
        );
      }
      earlyRevertProof = "done-this-run";
      console.log(
        `[guard] early expireBonding() reverted DeadlineNotReached before bondDeadline (${remaining}s left)`,
      );
    }
  };

  /** Wait for bondDeadline, rotate RPC, expire, assert Aborted + event. */
  const waitAndExpire = async (
    deadline: bigint,
    duration: bigint,
    expectedBondsPosted: bigint,
  ): Promise<void> => {
    try {
      const waited = await waitForChainDeadline({
        deadline,
        urls: rpcUrls,
        label: "[bonding]",
        deadlineName: "bondDeadline",
        maxWaitMs: (Number(duration) + 900) * 1000,
      });
      console.log(
        `[bonding] deadline reached chainNow=${waited.chainNow} via ${waited.url} ` +
          `(${waited.polls} polls, ${waited.failures} RPC failures tolerated)`,
      );
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}; ${resumeHint()}`);
    }
    // The expire tx must not go out on an endpoint that just died.
    await rotateRpc("post-deadline expireBonding");
    const { txHash, receipt } = await sendTx(
      "expireBonding",
      GAS_LIMITS.expireBonding,
      (signer, overrides) => ajoBy(signer).expireBonding(overrides),
      async () => Number(await read("phase", () => ajo!.phase())) === 4,
    );
    expireTx = txHash;
    if (receipt?.logs?.length) {
      assertBondingExpiredEvent(artifacts.ajoAbi, ajoAddress, receipt.logs, expectedBondsPosted);
    }
    const phaseAfter = Number(await read("phase", () => ajo!.phase()));
    console.log(
      `[BONDING EXPIRED PASS] tx=${expireTx} phase=${PHASES[phaseAfter] ?? phaseAfter} ` +
        `BondingExpired(${expectedBondsPosted})${receipt?.logs?.length ? " verified" : " not re-asserted (no receipt this run)"}`,
    );
    if (phaseAfter !== 4) {
      throw new Error(
        `expected phase Aborted after expireBonding, got ${PHASES[phaseAfter] ?? phaseAfter}; ${resumeHint()}`,
      );
    }
  };

  let stage: BondExpiryStage;
  let bondDeadline: bigint;
  let onChainBondDuration: bigint;
  let needsExpire = false;

  if (resume) {
    const state = await readCircleState();
    planBondExpiryResume(state, expectedMembers, tokenAddress);
    bondDeadline = BigInt(await read("bondDeadline", () => ajo!.bondDeadline()));
    onChainBondDuration = state.bondDuration;
    const enc = await encryptedState();
    stage = classifyBondExpiryStage({
      phase: state.phase,
      bondsPosted: state.bondsPosted,
      ...enc,
    });
    console.log(
      `[resume] circleId=${circleId ?? "?"} ajo=${ajoAddress} phase=${PHASES[state.phase]} ` +
        `bondsPosted=${state.bondsPosted} bond=${enc.bond} deposit=${enc.deposit} ` +
        `claimable=${enc.claimable} stage=${stage} bondDeadline=${bondDeadline}`,
    );
    if (stage === "needs-deposit" || stage === "needs-bond") {
      // Bonding is only possible before bondDeadline; a late resume
      // expires and recovers instead of looping on a reverting bond.
      const sample = await chainSample();
      const remaining = sample ? bondDeadline - sample.timestamp : null;
      const needed = stage === "needs-deposit" ? 60n : 20n;
      if (remaining === null || remaining < needed) {
        console.log(
          `[resume] only ${remaining ?? "unknown"}s left before bondDeadline; ` +
            `bonding cannot finish safely, expiring for recovery only`,
        );
        tokenBaseline = await tokenBalance();
        stage = "recovery-only";
        needsExpire = true;
      } else if (stage === "needs-deposit") {
        const encDeposit = await faucetAndEncryptDeposit();
        await depositAndBond(encDeposit);
        stage = "bonded";
        needsExpire = true;
      } else {
        tokenBaseline = await tokenBalance();
        await postBond();
        stage = "bonded";
        needsExpire = true;
      }
    } else if (stage === "bonded") {
      needsExpire = true;
      tokenBaseline = await tokenBalance();
    } else if (stage !== "recovered") {
      tokenBaseline = await tokenBalance();
    }
  } else {
    // Pre-encrypt + faucet BEFORE createCircle starts the bond clock.
    const encDeposit = await faucetAndEncryptDeposit();
    const createArgs = buildCreateCircleArgs(ajoFunctionInputs(artifacts.ajoAbi, "createCircle"), {
      members: expectedMembers,
      contributionTarget: BOND_EXPIRY_PLAN.contributionTarget,
      bondTarget: BOND_EXPIRY_PLAN.bondTarget,
      token: tokenAddress,
      roundDuration,
      bondDuration,
    });
    const { txHash: factoryTx, receipt: factoryReceipt } = await sendTx(
      "factory createCircle",
      GAS_LIMITS.createCircleViaFactory,
      (signer, overrides) => {
        const factory = new Contract(factoryAddress, artifacts.factoryAbi!, signer);
        return factory.createCircle(...createArgs, overrides);
      },
    );
    if (!factoryReceipt?.logs?.length) {
      throw new Error(
        `factory createCircle landed without a receipt in this run (tx ${factoryTx}); ` +
          `circle address unknown, find it via the factory CircleCreated event and resume`,
      );
    }
    ajoAddress = parseFactoryCircleCreated(artifacts.factoryAbi, factoryAddress, factoryReceipt);
    const factoryIface = new Interface(artifacts.factoryAbi);
    for (const log of factoryReceipt.logs) {
      try {
        const parsed = factoryIface.parseLog({ topics: [...log.topics], data: log.data });
        if (parsed?.name === "CircleCreated") circleId = BigInt(parsed.args.id);
      } catch {
        /* keep scanning */
      }
    }
    ajo = new Contract(ajoAddress, artifacts.ajoAbi, provider);
    bondDeadline = BigInt(await read("bondDeadline", () => ajo!.bondDeadline()));
    onChainBondDuration = bondDuration;
    console.log(
      `[factory] circleId=${circleId ?? "?"} ajo=${ajoAddress} tx=${factoryTx} ` +
        `bondDuration=${bondDuration}s bondDeadline=${bondDeadline} members=[judge,bot1,bot2,bot3] ghosts=bot1,bot2,bot3`,
    );
    const state = await readCircleState();
    planBondExpiryResume(state, expectedMembers, tokenAddress);
    await depositAndBond(encDeposit);
    stage = "bonded";
    needsExpire = true;
  }

  if (stage === "recovered") {
    console.log(
      `[done] LIVE BONDING EXPIRY RECOVERY PASS factory=${factoryAddress} circleId=${circleId ?? "?"} ` +
        `ajo=${ajoAddress} token=${tokenAddress} earlyRevert=${earlyRevertProof} ` +
        `expireTx=prior-run reclaimTx=prior-run withdrawTx=prior-run recovered=prior-run`,
    );
    return;
  }

  // Guard first, immediately after bonding: decrypts and withdraw
  // encryption below must not eat the early-expire window.
  if (stage === "bonded") await proveEarlyExpireReverts(bondDeadline);

  // Pre-abort / pre-reclaim encrypted state must match the plan.
  if (stage === "bonded" || stage === "aborted-needs-reclaim") {
    const enc = await encryptedState();
    const tok = await tokenBalance();
    console.log(
      `[pre-abort decrypt] bond=${enc.bond} surplusDeposit=${enc.deposit} claimable=${enc.claimable} tokenBalance=${tok}`,
    );
    if (
      enc.bond !== BOND_EXPIRY_PLAN.bondTarget ||
      enc.deposit !== BOND_EXPIRY_PLAN.surplusDeposit ||
      enc.claimable !== 0n
    ) {
      throw new Error(`pre-abort state off-plan; ${resumeHint()}`);
    }
    if (tokenBaseline !== null && tok < tokenBaseline) {
      throw new Error(
        `token balance ${tok} < baseline ${tokenBaseline} before recovery; ${resumeHint()}`,
      );
    }
    if (tokenBaseline !== null && tok > tokenBaseline) {
      // A faucet retry that landed twice leaves extra test tokens in
      // the wallet; the recovery delta is measured from here.
      console.log(
        `[token] balance ${tok} above baseline ${tokenBaseline} (extra faucet); delta measured from ${tok}`,
      );
    }
    tokenBaseline = tok;
  }

  // Withdraw encryption is bound to the circle address; do it while
  // waiting for the deadline so it never eats the guard window.
  const encWithdraw = await fhe.encryptUint64({
    contractAddress: ajoAddress,
    userAddress: judge.address,
    value: BOND_EXPIRY_PLAN.totalDeposit,
  });

  if (needsExpire) {
    await waitAndExpire(bondDeadline, onChainBondDuration, stage === "bonded" ? 1n : 0n);
    if (stage === "bonded") stage = "aborted-needs-reclaim";
  } else if (!expireTx) {
    expireTx = "prior-run";
  }

  if (stage === "aborted-needs-reclaim" || stage === "recovery-only") {
    const encBefore = await encryptedState();
    if (encBefore.bond === 0n && encBefore.deposit === 0n && encBefore.claimable === 0n) {
      // Nothing was ever deposited (or a prior run recovered it):
      // expiry is proven, there is nothing to reclaim or withdraw.
      reclaimTx = "prior-run";
      withdrawTx = "prior-run";
      recoveredDelta = 0n;
      console.log("[reclaim] nothing deposited in this circle; nothing to recover");
    } else if (encBefore.claimable === BOND_EXPIRY_PLAN.totalDeposit && encBefore.bond === 0n && encBefore.deposit === 0n) {
      reclaimTx = "prior-run";
      console.log("[reclaim] already swept in a prior run; claimable=120 bond=0 deposit=0");
    } else {
      const { txHash } = await sendTx(
        "reclaimBond",
        GAS_LIMITS.reclaimBond,
        (signer, overrides) => ajoBy(signer).reclaimBond(overrides),
        async () => {
          const enc = await encryptedState();
          return (
            enc.claimable === BOND_EXPIRY_PLAN.totalDeposit && enc.bond === 0n && enc.deposit === 0n
          );
        },
      );
      reclaimTx = txHash;
    }
    if (recoveredDelta === null) {
      const enc = await encryptedState();
      console.log(
        `[RECLAIM PASS] tx=${reclaimTx} claimable=${enc.claimable} bond=${enc.bond} deposit=${enc.deposit}`,
      );
      if (
        enc.claimable !== BOND_EXPIRY_PLAN.totalDeposit ||
        enc.bond !== 0n ||
        enc.deposit !== 0n
      ) {
        throw new Error(`reclaim state off-plan; ${resumeHint()}`);
      }
      stage = "aborted-needs-withdraw";
    }
  } else {
    reclaimTx = "prior-run";
  }

  if (stage === "aborted-needs-withdraw") {
    if (tokenBaseline === null) tokenBaseline = await tokenBalance();
    const { txHash } = await sendTx(
      "withdraw 120",
      GAS_LIMITS.withdraw,
      (signer, overrides) =>
        ajoBy(signer).withdraw(encWithdraw.handle, encWithdraw.inputProof, overrides),
      async () =>
        (await ajoValue("claimableOf")) === 0n &&
        (await tokenBalance()) - tokenBaseline! === BOND_EXPIRY_PLAN.totalDeposit,
    );
    withdrawTx = txHash;
    const finalClaimable = await ajoValue("claimableOf");
    const tokAfter = await tokenBalance();
    recoveredDelta = tokAfter - tokenBaseline;
    console.log(
      `[WITHDRAW RECOVERY PASS] tx=${withdrawTx} finalClaimable=${finalClaimable} ` +
        `tokenDelta=+${recoveredDelta} (before=${tokenBaseline} after=${tokAfter})`,
    );
    if (finalClaimable !== 0n || recoveredDelta !== BOND_EXPIRY_PLAN.totalDeposit) {
      throw new Error(
        `expected finalClaimable=0 and tokenDelta=+${BOND_EXPIRY_PLAN.totalDeposit}, ` +
          `got ${finalClaimable} / +${recoveredDelta}; ${resumeHint()}`,
      );
    }
  }

  const fullProof = earlyRevertProof === "done-this-run" && recoveredDelta === BOND_EXPIRY_PLAN.totalDeposit;
  console.log(
    `[done] LIVE BONDING EXPIRY ${fullProof ? "PASS" : "RECOVERY PASS"} factory=${factoryAddress} ` +
      `circleId=${circleId ?? "?"} ajo=${ajoAddress} token=${tokenAddress} ` +
      `earlyRevert=${earlyRevertProof} expireTx=${expireTx || "prior-run"} ` +
      `reclaimTx=${reclaimTx || "prior-run"} withdrawTx=${withdrawTx || "prior-run"} ` +
      `recovered=${recoveredDelta ?? "prior-run"}/${BOND_EXPIRY_PLAN.totalDeposit}`,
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
