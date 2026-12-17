/**
 * Full live Round 0 on BSC testnet (chain 97), one process:
 *   warmup encrypt (cold KMS) + second encrypt (warm timing)
 *   fresh AjoShield + circle [judge=ajoshield_deployer, bot1..3]
 *   bots faucet/deposit/bond (runner), judge faucet/deposit/bond
 *   phase Active -> sealed bids (bots + judge) -> settleRound
 *   potFullProof(0) handle -> public decrypt (expect true)
 *   EIP-712 user decrypt: judge decrypts own claimableOf (permit
 *   signed by judge keystore), then judge trying bot1's claimableOf
 *   must be ACL-denied (negative peer check)
 *
 * Existing-session mode (no new round, no tx, judge password only):
 *   EXISTING_AJO=0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb npm run live-round
 * runs only the user-decrypt checks against that settled session
 * (peer defaults to bot1, override PEER_ADDRESS; optional
 * EXPECTED_JUDGE_CLAIMABLE=0 asserts the value).
 *
 * Judge is Alex's existing ajoshield_deployer keystore, so no browser
 * wallet is needed for this proof round. Winner stays sealed: only
 * the judge's own claimable is decrypted, with the judge's own
 * signer, in this operator script. The shared judge API server must
 * never do user decryption; production belongs in the judge browser.
 *
 * Secrets: keystore passwords are prompted on a masked TTY only.
 * Env carries public values only: JUDGE_BID, BOT_BIDS="10,0,30",
 * AJO_TOKEN_ADDRESS, BSC_TESTNET_RPC_URL, BOT_SHARED_PASSWORD=1.
 * If it fails after "[session]" prints, that circle is spent; a
 * rerun creates a fresh circle (small tBNB cost), it does not resume.
 */
import { AbiCoder, Contract, formatEther, keccak256, type Signer } from "ethers";
import { fileURLToPath } from "node:url";
import { BotTxQueue } from "./botQueue.js";
import {
  ZamaFheSdkAdapter,
  assertAddress,
  assertHandle,
  assertUint64,
  isAclDenial,
  type HexBytes,
} from "./fheAdapter.js";
import { loadBotKeystores, loadKeystores } from "./keystore.js";
import {
  AjoBotRunner,
  BSC_TESTNET_CHAIN_ID,
  BSC_TESTNET_GAS,
  GAS_LIMITS,
  ethersConnector,
  loadArtifacts,
} from "./runner.js";
import { createBscProvider, pickRpcUrl, resolveRpcUrls, retryRead } from "./rpc.js";

export const PHASES = ["Setup", "Bonding", "Active", "Complete"] as const;
export const MIN_BOT_WEI = 15_000_000_000_000_000n; // 0.015 tBNB
export const MIN_BOT1_WEI = 20_000_000_000_000_000n; // bot1 deploys fresh AjoShield: upfront 6.5M*2gwei=0.013, actual up to ~0.0051 unoptimized + createCircle/deposit/bond/bid/settle
export const MIN_JUDGE_WEI = 10_000_000_000_000_000n; // 0.01 tBNB

export function parseBids(raw: string | undefined): [bigint, bigint, bigint] {
  if (!raw) return [10n, 0n, 30n];
  const parts = raw.split(",").map((x) => x.trim());
  if (parts.length !== 3 || parts.some((x) => !/^\d+$/.test(x))) {
    throw new Error(`BOT_BIDS must be three non-negative integers, got "${raw}"`);
  }
  const bids = parts.map((x) => BigInt(x)) as [bigint, bigint, bigint];
  bids.forEach((b, i) => assertUint64(b, `BOT_BIDS[${i}]`));
  return bids;
}

export function assertBalanceFloors(
  rows: { name: string; address: string; balanceWei: bigint; minWei: bigint }[],
): void {
  const low = rows.filter((r) => r.balanceWei < r.minWei);
  if (low.length) {
    throw new Error(
      "tBNB below floor, fund first (see LIVE-ROUND.md):\n" +
        low
          .map(
            (r) =>
              `  ${r.name} ${r.address} has ${formatEther(r.balanceWei)} tBNB, needs >= ${formatEther(r.minWei)}`,
          )
          .join("\n"),
    );
  }
}

/** Settled live session from 17 Dec 2026, for EXISTING_AJO mode. */
export const LIVE_SESSION_AJO = "0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb";
export const BOT1_ADDRESS = "0x5c6dA4F70fdBE0E265C382B123860e75757f72c8";

/**
 * Judge claimable after Round 0 with known demo bids. Members are
 * [judge, bot1, bot2, bot3]; earliest highest bid wins (contract
 * strict-greater loop), payout = pot - winningBid + remainder.
 * Defaults (judge 20, bots 10/0/30, contribution 100): bot3 wins,
 * judge claimable is exactly 0.
 */
export function expectedJudgeClaimable(
  judgeBid: bigint,
  botBids: readonly [bigint, bigint, bigint],
  contributionTarget = 100n,
): bigint {
  const bids = [judgeBid, ...botBids];
  const n = BigInt(bids.length);
  const pot = contributionTarget * n;
  let winnerIdx = 0;
  for (let i = 1; i < bids.length; i++) if (bids[i] > bids[winnerIdx]) winnerIdx = i;
  if (winnerIdx !== 0) return 0n;
  const winningBid = bids[0] > pot ? pot : bids[0];
  const dividendShare = winningBid / (n - 1n);
  const remainder = winningBid - dividendShare * (n - 1n);
  return pot - winningBid + remainder;
}

export interface UserDecryptor {
  decryptUserUint64(params: {
    signer: Signer;
    contractAddress: string;
    handle: HexBytes;
  }): Promise<bigint>;
}

/**
 * EIP-712 user-decrypt proof: judge decrypts own claimableOf, then
 * the same judge signer must be ACL-denied on the peer's claimableOf.
 * A peer success or an inconclusive (non-ACL) error both fail.
 */
export async function runUserDecryptChecks(params: {
  fhe: UserDecryptor;
  ajo: {
    claimableOf(address: string): Promise<string>;
    bondOf?: (address: string) => Promise<string>;
    accruedDividendOf?: (address: string) => Promise<string>;
    /** Raw _roundBid[peer] handle from storage slot 13. */
    peerBidHandle?: (address: string) => Promise<string>;
  };
  ajoAddress: string;
  judge: { address: string; signer: Signer };
  peerAddress: string;
  expectedJudgeClaimable?: bigint;
  expectedJudgeBond?: bigint;
  log?: (line: string) => void;
}): Promise<{ judgeClaimable: bigint; judgeMs: number; peerMs: number }> {
  const log = params.log ?? console.log;
  const ajoAddress = assertAddress(params.ajoAddress, "ajoAddress");
  const peerAddress = assertAddress(params.peerAddress, "peerAddress");
  if (peerAddress.toLowerCase() === params.judge.address.toLowerCase()) {
    throw new Error("peerAddress must differ from judge address");
  }
  const judgeHandle = assertHandle(
    await params.ajo.claimableOf(params.judge.address),
    "judge claimableOf handle",
  );
  const peerHandle = assertHandle(
    await params.ajo.claimableOf(peerAddress),
    "peer claimableOf handle",
  );
  const tJudge = Date.now();
  const judgeClaimable = await params.fhe.decryptUserUint64({
    signer: params.judge.signer,
    contractAddress: ajoAddress,
    handle: judgeHandle,
  });
  const judgeMs = Date.now() - tJudge;
  log(
    `[timing] user decrypt judge claimableOf: ${judgeMs} ms value=${judgeClaimable} handle=${judgeHandle}`,
  );
  if (
    params.expectedJudgeClaimable !== undefined &&
    judgeClaimable !== params.expectedJudgeClaimable
  ) {
    throw new Error(
      `judge claimable ${judgeClaimable} != expected ${params.expectedJudgeClaimable}`,
    );
  }
  // Positive 2: own bond (ACL allow(member) in postBondFromDeposit).
  if (params.ajo.bondOf) {
    const bondHandle = assertHandle(await params.ajo.bondOf(params.judge.address), "judge bondOf handle");
    const tBond = Date.now();
    const judgeBond = await params.fhe.decryptUserUint64({ signer: params.judge.signer, contractAddress: ajoAddress, handle: bondHandle });
    log(`[timing] user decrypt judge bondOf: ${Date.now()-tBond} ms value=${judgeBond}`);
    if (params.expectedJudgeBond !== undefined && judgeBond !== params.expectedJudgeBond)
      throw new Error(`judge bond ${judgeBond} != expected ${params.expectedJudgeBond}`);
  }
  // Strict negatives: only a true ACL denial passes; timeout/relayer
  // errors are inconclusive and FAIL (pasted plan passed on any error).
  const expectDenied = async (label: string, handle: string) => {
    const h = assertHandle(handle, label);
    const t = Date.now();
    try {
      const v = await params.fhe.decryptUserUint64({ signer: params.judge.signer, contractAddress: ajoAddress, handle: h });
      throw new Error(`ACL FAIL: ${label} decrypted (value=${v})`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("ACL FAIL")) throw err;
      if (!isAclDenial(err)) throw new Error(`${label} check inconclusive (not an ACL denial): ${err instanceof Error ? err.message : String(err)}`);
      log(`[timing] user decrypt ${label} ACL-denied as expected: ${Date.now()-t} ms`);
    }
  };
  if (params.ajo.bondOf) await expectDenied("peer bondOf", await params.ajo.bondOf(peerAddress));
  if (params.ajo.accruedDividendOf) await expectDenied("own accruedDividendOf mid-cycle", await params.ajo.accruedDividendOf(params.judge.address));
  if (params.ajo.peerBidHandle) await expectDenied("raw slot13 _roundBid[peer]", await params.ajo.peerBidHandle(peerAddress));
  const tPeer = Date.now();
  try {
    const peerValue = await params.fhe.decryptUserUint64({
      signer: params.judge.signer,
      contractAddress: ajoAddress,
      handle: peerHandle,
    });
    throw new Error(
      `ACL FAIL: judge decrypted peer claimableOf (value=${peerValue}); peer handle must stay sealed`,
    );
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("ACL FAIL")) throw err;
    if (!isAclDenial(err)) {
      throw new Error(
        `peer decrypt check inconclusive (not an ACL denial): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const peerMs = Date.now() - tPeer;
    log(
      `[timing] user decrypt peer claimableOf ACL-denied as expected: ${peerMs} ms peer=${peerAddress}`,
    );
    return { judgeClaimable, judgeMs, peerMs };
  }
}

async function main(): Promise<void> {
  // Probe RPC BEFORE password prompts: a dead endpoint must fail fast,
  // not hang after unlocking keystores (17 Dec timeout).
  const rpcUrl = await pickRpcUrl(resolveRpcUrls(), { log: console.log });
  const tokenAddress =
    process.env.AJO_TOKEN_ADDRESS ?? "0xEd2E15B9455552C912C2622269d8cBB8004D94b1";
  const botBids = parseBids(process.env.BOT_BIDS);
  const judgeBid = BigInt(process.env.JUDGE_BID ?? "20");
  assertUint64(judgeBid, "JUDGE_BID");

  const provider = createBscProvider(rpcUrl);
  if ((await provider.getNetwork()).chainId !== BSC_TESTNET_CHAIN_ID) {
    throw new Error("Expected BSC testnet (97)");
  }
  const artifacts = await loadArtifacts();
  const connector = ethersConnector(artifacts);

  // Existing settled session: user-decrypt checks only. No bots, no
  // balance floors, no transactions, judge password only.
  if (process.env.EXISTING_AJO) {
    const ajoAddress = assertAddress(process.env.EXISTING_AJO, "EXISTING_AJO");
    const peerAddress = assertAddress(process.env.PEER_ADDRESS ?? BOT1_ADDRESS, "PEER_ADDRESS");
    const expectedRaw = process.env.EXPECTED_JUDGE_CLAIMABLE;
    if (expectedRaw !== undefined && !/^\d+$/.test(expectedRaw)) {
      throw new Error(`EXPECTED_JUDGE_CLAIMABLE must be a non-negative integer, got "${expectedRaw}"`);
    }
    const [judge] = await loadKeystores(provider, ["ajoshield_deployer"]);
    const ajo = new Contract(ajoAddress, artifacts.ajoAbi, provider);
    const settled = await ajo.roundSettled(0);
    console.log(
      `[existing] ajo=${ajoAddress} judge=${judge.address} peer=${peerAddress} roundSettled[0]=${settled} currentRound=${await ajo.currentRound()}`,
    );
    if (!settled) throw new Error("roundSettled[0] is false; user-decrypt check needs a settled round");
    const fhe = new ZamaFheSdkAdapter({ chainId: 97, rpcUrl });
    const { judgeClaimable } = await runUserDecryptChecks({
      fhe,
      ajo: {
        claimableOf: async (a: string) => (await ajo.claimableOf(a)) as string,
        bondOf: async (a: string) => (await ajo.bondOf(a)) as string,
        accruedDividendOf: async (a: string) => (await ajo.accruedDividendOf(a)) as string,
        peerBidHandle: async (a: string) =>
          (await provider.getStorage(ajoAddress, keccak256(AbiCoder.defaultAbiCoder().encode(["address","uint256"],[a,13n])))) as string,
      },
      ajoAddress,
      judge,
      peerAddress,
      expectedJudgeClaimable: expectedRaw === undefined ? undefined : BigInt(expectedRaw),
    });
    console.log(
      `[done] USER DECRYPT + ACL DENIALS PASS ajo=${ajoAddress} judgeClaimable=${judgeClaimable} peer=ACL-denied winner=sealed`,
    );
    return;
  }

  // Judge keystore first (its own password), then bots (shared if set).
  const [judge] = await loadKeystores(provider, ["ajoshield_deployer"]);
  const bots = await loadBotKeystores(provider, ["bot1", "bot2", "bot3"], {
    keystoreDir: process.env.BOT_KEYSTORE_DIR || undefined,
    sharedPassword: process.env.BOT_SHARED_PASSWORD === "1",
  });
  const everyone = [judge, ...bots];
  // Sequential reads with retry: parallel batching chokes seed nodes.
  const balances = [];
  for (const b of everyone) {
    balances.push({
      name: b.name,
      address: b.address,
      balanceWei: await retryRead(`getBalance ${b.name}`, () => provider.getBalance(b.address)),
      minWei:
        b.name === "ajoshield_deployer" ? MIN_JUDGE_WEI : b.name === "bot1" ? MIN_BOT1_WEI : MIN_BOT_WEI,
    });
  }
  for (const r of balances) {
    console.log(`[balance] ${r.name} ${r.address} ${formatEther(r.balanceWei)} tBNB`);
  }
  assertBalanceFloors(balances);

  const fhe = new ZamaFheSdkAdapter({ chainId: 97, rpcUrl });
  await fhe.init();
  console.log("[warmup] first encrypt verifying Zama KMS keys, ~30-90s...");
  const coldMs = await fhe.warmup({ contractAddress: tokenAddress, userAddress: judge.address });
  console.log(`[timing] cold encrypt incl KMS verify: ${coldMs} ms`);
  const tWarm = Date.now();
  await fhe.encryptUint64({ contractAddress: tokenAddress, userAddress: judge.address, value: 450n });
  console.log(`[timing] warm encrypt (KMS cached): ${Date.now() - tWarm} ms`);

  const runner = new AjoBotRunner({
    bots: [
      BotTxQueue.fromLoadedBot(bots[0]),
      BotTxQueue.fromLoadedBot(bots[1]),
      BotTxQueue.fromLoadedBot(bots[2]),
    ],
    tokenAddress,
    fhe,
    connector,
  });
  const judgeQueue = BotTxQueue.fromLoadedBot(judge);
  const ov = (nonce: number, gasLimit: bigint) => ({ nonce, ...BSC_TESTNET_GAS, gasLimit });

  const tSession = Date.now();
  const session = await runner.createJudgeSession({ judgeAddress: judge.address });
  console.log(
    `[session] ajo=${session.ajoAddress} judge=${session.judgeAddress} bots=${session.botAddresses.join(",")} depositPerBot=${session.depositPerBot} (${Date.now() - tSession} ms, bots bonded)`,
  );
  const ajo = new Contract(session.ajoAddress, artifacts.ajoAbi, provider);
  console.log(
    `[on-chain] phase=${PHASES[Number(await ajo.phase())]} bondsPosted=${await ajo.bondsPosted()}`,
  );

  // Judge bonds the same way bots did: faucet -> deposit -> bond.
  await judgeQueue.enqueue("judge faucetMint", async (signer, nonce) =>
    connector.connectToken(tokenAddress, signer).faucetMint(judge.address, session.depositPerBot, ov(nonce, GAS_LIMITS.faucetMint)),
  );
  const encDeposit = await fhe.encryptUint64({
    contractAddress: tokenAddress,
    userAddress: judge.address,
    value: session.depositPerBot,
  });
  await judgeQueue.enqueue("judge deposit", async (signer, nonce) =>
    connector
      .connectToken(tokenAddress, signer)
      .confidentialTransferAndCall(session.ajoAddress, encDeposit.handle, encDeposit.inputProof, "0x", ov(nonce, GAS_LIMITS.confidentialTransferAndCall)),
  );
  await judgeQueue.enqueue("judge postBondFromDeposit", async (signer, nonce) =>
    connector.connectAjo(session.ajoAddress, signer).postBondFromDeposit(ov(nonce, GAS_LIMITS.postBondFromDeposit)),
  );
  const phaseAfterBond = Number(await ajo.phase());
  console.log(
    `[on-chain] phase=${PHASES[phaseAfterBond]} bondsPosted=${await ajo.bondsPosted()} currentRound=${await ajo.currentRound()}`,
  );
  if (phaseAfterBond !== 2) throw new Error(`expected Active after judge bond, got ${PHASES[phaseAfterBond]}`);

  // Sealed bids: bots via runner, judge directly. Values never printed
  // beyond the public demo defaults chosen by env.
  const tBids = Date.now();
  const encJudgeBid = await fhe.encryptUint64({
    contractAddress: session.ajoAddress,
    userAddress: judge.address,
    value: judgeBid,
  });
  await Promise.all([
    runner.botSubmitRoundFromDeposit(session.ajoAddress, botBids),
    judgeQueue.enqueue("judge submitFromDeposit", async (signer, nonce) =>
      connector
        .connectAjo(session.ajoAddress, signer)
        .submitFromDeposit(encJudgeBid.handle, encJudgeBid.inputProof, ov(nonce, GAS_LIMITS.submitFromDeposit)),
    ),
  ]);
  const submissions = await ajo.submissionsThisRound();
  console.log(`[bids] submissionsThisRound=${submissions} (${Date.now() - tBids} ms)`);
  if (submissions !== 4n) throw new Error(`expected 4 submissions, got ${submissions}`);

  const tSettle = Date.now();
  await runner.settleRound(session.ajoAddress);
  console.log(`[settle] settleRound confirmed (${Date.now() - tSettle} ms)`);
  const settled = await ajo.roundSettled(0);
  const potHandle = (await ajo.potFullProof(0)) as HexBytes;
  console.log(
    `[on-chain] roundSettled[0]=${settled} currentRound=${await ajo.currentRound()} phase=${PHASES[Number(await ajo.phase())]} potFullProof[0]=${potHandle}`,
  );
  if (!settled) throw new Error("roundSettled[0] is false after settleRound");
  if (/^0x0{64}$/.test(potHandle)) throw new Error("potFullProof[0] handle is zero");

  const tDec = Date.now();
  const pub = await fhe.decryptPublicBool(potHandle);
  console.log(
    `[timing] public decrypt potFullProof[0]: ${Date.now() - tDec} ms value=${pub.value} proofBytes=${(pub.decryptionProof.length - 2) / 2}`,
  );
  if (pub.value !== true) {
    throw new Error("potFullProof decrypted false: pot did not reach full target");
  }

  // Last primitive: EIP-712 user decryption. Judge decrypts own
  // claimable (expected from known demo bids); peer must ACL-deny.
  await runUserDecryptChecks({
    fhe,
    ajo: {
      claimableOf: async (a: string) => (await ajo.claimableOf(a)) as string,
      bondOf: async (a: string) => (await ajo.bondOf(a)) as string,
      accruedDividendOf: async (a: string) => (await ajo.accruedDividendOf(a)) as string,
      peerBidHandle: async (a: string) =>
        (await provider.getStorage(session.ajoAddress, keccak256(AbiCoder.defaultAbiCoder().encode(["address","uint256"],[a,13n])))) as string,
    },
    ajoAddress: session.ajoAddress,
    judge,
    peerAddress: bots[0].address,
    expectedJudgeClaimable: expectedJudgeClaimable(judgeBid, botBids),
    expectedJudgeBond: 50n, // bondTarget default; deposit covers contribution, no auto-cover
  });
  console.log(
    `[done] LIVE ROUND 0 PASS ajo=${session.ajoAddress} token=${tokenAddress} potFull=true userDecrypt=pass peer=ACL-denied winner=sealed`,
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
