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
 *   createCircle(members, contributionTarget, bondTarget, token)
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
 * addresses. The FHE adapter is stubbed until the 22 Dec 2026 Zama
 * workshop verifies the @fhevm/sdk 0.14.9 surface, so main() will
 * refuse to start a live session until then; --check validates ABIs
 * and config without unlocking anything.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  ZeroAddress,
  type InterfaceAbi,
} from "ethers";
import { BotTxQueue, type QueueSigner, type QueuedTx } from "./botQueue.js";
import {
  ZamaFheSdkAdapter,
  assertAddress,
  assertUint64,
  type FheEncryptAdapter,
} from "./fheAdapter.js";
import { loadBotKeystores } from "./keystore.js";

export const BSC_TESTNET_CHAIN_ID = 97n;
export const DEFAULT_RPC_URL = "https://data-seed-prebsc-1-s1.binance.org:8545";

/** Transaction overrides the queue passes through (explicit nonce). */
export interface TxOverrides {
  nonce: number;
}

/** The AjoShield surface the runner calls. Nothing else exists to call. */
export interface AjoShieldContract {
  createCircle(
    members: string[],
    contributionTarget: bigint,
    bondTarget: bigint,
    token: string,
    overrides: TxOverrides,
  ): Promise<QueuedTx>;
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
  deployAjo(signer: QueueSigner, nonce: number): Promise<{ address: string; tx: QueuedTx }>;
}

export interface AjoArtifacts {
  ajoAbi: InterfaceAbi;
  ajoBytecode: string;
  tokenAbi: InterfaceAbi;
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

function artifactPaths(): { ajo: string; token: string } {
  // bot-runner/src/runner.ts -> ../../artifacts/... (Hardhat artifacts).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, "..", "..");
  return {
    ajo: path.join(root, "artifacts", "contracts", "AjoShield.sol", "AjoShield.json"),
    token: path.join(root, "artifacts", "contracts", "AjoTestToken.sol", "AjoTestToken.json"),
  };
}

/**
 * Load ABIs (+ AjoShield bytecode for fresh deployments) from the
 * Hardhat artifacts. Run `npm run compile` in the repo root first if
 * artifacts are missing (they are gitignored).
 */
export async function loadArtifacts(
  paths: { ajo: string; token: string } = artifactPaths(),
): Promise<AjoArtifacts> {
  let ajoRaw: string;
  let tokenRaw: string;
  try {
    [ajoRaw, tokenRaw] = await Promise.all([
      fs.readFile(paths.ajo, "utf8"),
      fs.readFile(paths.token, "utf8"),
    ]);
  } catch {
    throw new Error(
      `Hardhat artifacts not found under artifacts/. Run "npm run compile" in the repo root first.`,
    );
  }
  const ajo = JSON.parse(ajoRaw) as { abi: InterfaceAbi; bytecode: string };
  const token = JSON.parse(tokenRaw) as { abi: InterfaceAbi };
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
  return { ajoAbi: ajo.abi, ajoBytecode: ajo.bytecode, tokenAbi: token.abi };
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
    async deployAjo(signer, nonce) {
      const factory = new ContractFactory(
        artifacts.ajoAbi,
        artifacts.ajoBytecode,
        signer as never,
      );
      const contract = await factory.deploy({ nonce });
      const tx = contract.deploymentTransaction();
      if (!tx) throw new Error("deployment transaction missing");
      return { address: await contract.getAddress(), tx: tx as unknown as QueuedTx };
    },
  };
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
}

export class AjoBotRunner {
  private readonly bots: readonly [BotTxQueue, BotTxQueue, BotTxQueue];
  private readonly tokenAddress: string;
  private readonly fhe: FheEncryptAdapter;
  private readonly connector: ContractConnector;
  private readonly sessionRateLimit: { maxPerWindow: number; windowMs: number };
  private readonly now: () => number;
  private sessionStarts: number[] = [];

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
  }): Promise<JudgeSession> {
    const judgeAddress = assertAddress(params.judgeAddress, "judgeAddress");
    if (this.botAddresses.some((a) => a.toLowerCase() === judgeAddress.toLowerCase())) {
      throw new Error("judgeAddress must not be one of the bot addresses");
    }
    const contributionTarget = params.contributionTarget ?? 100n;
    const bondTarget = params.bondTarget ?? 50n;
    assertUint64(contributionTarget, "contributionTarget");
    assertUint64(bondTarget, "bondTarget");
    if (contributionTarget === 0n || bondTarget === 0n) {
      throw new Error("contributionTarget and bondTarget must be non-zero (contract ZeroTarget)");
    }
    const depositPerBot = params.depositPerBot ?? bondTarget + contributionTarget * 4n;
    assertUint64(depositPerBot, "depositPerBot");
    if (this.tokenAddress === ZeroAddress) {
      throw new Error(
        "createJudgeSession needs a token address for the deposit path; " +
          "use the direct postBond/submit path for ledger-only smoke tests",
      );
    }
    this.checkSessionRateCap();

    // 1. Fresh deployment per judge, sent through bot1's queue so its
    //    nonce stays serialized against every other session.
    let ajoAddress = "";
    await this.bots[0].enqueue("deploy fresh AjoShield", async (signer, nonce) => {
      const deployed = await this.connector.deployAjo(signer, nonce);
      ajoAddress = deployed.address;
      return deployed.tx;
    });
    ajoAddress = assertAddress(ajoAddress, "deployed AjoShield address");

    // 2. Create the circle: judge first, then the three bots.
    const members = [judgeAddress, ...this.botAddresses];
    await this.bots[0].enqueue("createCircle", async (signer, nonce) => {
      const ajo = this.connector.connectAjo(ajoAddress, signer);
      return ajo.createCircle(members, contributionTarget, bondTarget, this.tokenAddress, {
        nonce,
      });
    });

    // 3. Bots bond in parallel; each bot's own steps stay ordered by
    //    its queue. Encryption binds to (token, bot) for the deposit.
    await Promise.all(
      this.bots.map(async (bot) => {
        await bot.enqueue("faucetMint", async (signer, nonce) => {
          const token = this.connector.connectToken(this.tokenAddress, signer);
          return token.faucetMint(bot.address, depositPerBot, { nonce });
        });
        const encDeposit = await this.fhe.encryptUint64({
          contractAddress: this.tokenAddress,
          userAddress: bot.address,
          value: depositPerBot,
        });
        await bot.enqueue("confidentialTransferAndCall deposit", async (signer, nonce) => {
          const token = this.connector.connectToken(this.tokenAddress, signer);
          return token.confidentialTransferAndCall(
            ajoAddress,
            encDeposit.handle,
            encDeposit.inputProof,
            "0x",
            { nonce },
          );
        });
        await bot.enqueue("postBondFromDeposit", async (signer, nonce) => {
          const ajo = this.connector.connectAjo(ajoAddress, signer);
          return ajo.postBondFromDeposit({ nonce });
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
    };
  }

  /**
   * Bots submit their sealed bids for the current round from deposit.
   * The judge submits their own bid from the UI; settle only after all
   * four submissions are in (contract RoundNotReady otherwise).
   */
  async botSubmitRoundFromDeposit(ajoAddress: string, bids: readonly [bigint, bigint, bigint]) {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    await Promise.all(
      this.bots.map(async (bot, i) => {
        assertUint64(bids[i], `bids[${i}]`);
        const encBid = await this.fhe.encryptUint64({
          contractAddress: ajo,
          userAddress: bot.address,
          value: bids[i],
        });
        await bot.enqueue("submitFromDeposit", async (signer, nonce) => {
          const contract = this.connector.connectAjo(ajo, signer);
          return contract.submitFromDeposit(encBid.handle, encBid.inputProof, { nonce });
        });
      }),
    );
  }

  /** Settle the current round. Anyone may call; bot1 does it here. */
  async settleRound(ajoAddress: string) {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    await this.bots[0].enqueue("settleRound", async (signer, nonce) => {
      const contract = this.connector.connectAjo(ajo, signer);
      return contract.settleRound({ nonce });
    });
  }

  /** Direct ledger path: bots post encrypted bonds without a token. */
  async botPostBondDirect(ajoAddress: string, bondValue: bigint) {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    assertUint64(bondValue, "bondValue");
    await Promise.all(
      this.bots.map(async (bot) => {
        const enc = await this.fhe.encryptUint64({
          contractAddress: ajo,
          userAddress: bot.address,
          value: bondValue,
        });
        await bot.enqueue("postBond", async (signer, nonce) => {
          const contract = this.connector.connectAjo(ajo, signer);
          return contract.postBond(enc.handle, enc.inputProof, { nonce });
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
    await Promise.all(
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
            { nonce },
          );
        });
      }),
    );
  }

  /** After cycle end: bots reclaim bond into claimable, then withdraw. */
  async botReclaimAndWithdraw(ajoAddress: string, amounts: readonly [bigint, bigint, bigint]) {
    const ajo = assertAddress(ajoAddress, "ajoAddress");
    await Promise.all(
      this.bots.map(async (bot, i) => {
        assertUint64(amounts[i], `amounts[${i}]`);
        await bot.enqueue("reclaimBond", async (signer, nonce) => {
          const contract = this.connector.connectAjo(ajo, signer);
          return contract.reclaimBond({ nonce });
        });
        const enc = await this.fhe.encryptUint64({
          contractAddress: ajo,
          userAddress: bot.address,
          value: amounts[i],
        });
        await bot.enqueue("withdraw", async (signer, nonce) => {
          const contract = this.connector.connectAjo(ajo, signer);
          return contract.withdraw(enc.handle, enc.inputProof, { nonce });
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
}

async function main(): Promise<void> {
  const artifacts = await loadArtifacts();
  if (process.argv.includes("--check")) {
    console.log("AjoShield ABI functions:", REQUIRED_AJO_FNS.join(", "));
    console.log("AjoTestToken ABI functions:", REQUIRED_TOKEN_FNS.join(", "));
    console.log("Artifacts OK. No keystores unlocked, nothing sent.");
    return;
  }

  // Public config only. Never put a key or password in the environment.
  const rpcUrl = process.env.BSC_TESTNET_RPC_URL ?? DEFAULT_RPC_URL;
  const tokenAddress = process.env.AJO_TOKEN_ADDRESS ?? "";
  if (!tokenAddress) {
    throw new Error("Set AJO_TOKEN_ADDRESS (public AjoTestToken address) before starting.");
  }
  assertAddress(tokenAddress, "AJO_TOKEN_ADDRESS");

  const provider = new JsonRpcProvider(rpcUrl, Number(BSC_TESTNET_CHAIN_ID), {
    staticNetwork: true,
  });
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
  await fhe.init(); // throws until the 22 Dec workshop wiring lands

  const runner = new AjoBotRunner({
    bots: [
      BotTxQueue.fromLoadedBot(loaded[0]),
      BotTxQueue.fromLoadedBot(loaded[1]),
      BotTxQueue.fromLoadedBot(loaded[2]),
    ],
    tokenAddress,
    fhe,
    connector: ethersConnector(artifacts),
  });
  console.log("AjoBotRunner ready for judge sessions.", { bots: runner.botAddresses });
  // January: mount `runner` in a long-lived HTTP service so keystores
  // unlock once at boot and the FHE client stays cached. Deliberately
  // no server yet; session creation is driven by the demo UI backend.
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
