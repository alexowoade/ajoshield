import fs from "node:fs/promises";
import path from "node:path";
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  ZeroAddress,
  formatEther,
  getAddress,
  parseUnits,
} from "ethers";
import { BotTxQueue, type QueueSigner } from "./botQueue.js";
import {
  AjoBotRunner,
  GAS_LIMITS,
  type AjoShieldContract,
  type AjoShieldRelayerContract,
  type ContractConnector,
} from "./runner.js";
import {
  AJO_SHIELD_RELAYER_ABI,
  AJO_SHIELD_V3_ACTIONS_ABI,
  V3_CHAIN97_ADDRESSES,
  computeRelayerDomainSeparator,
} from "./v3Relayer.js";
import type { FheEncryptAdapter } from "./fheAdapter.js";

const DEFAULT_RPC_URL = "https://data-seed-prebsc-1-s1.binance.org:8545";
const CHAIN_ID = 97n;

const V3_FACTORY_ABI = [
  "function isCanonicalToken(address token) view returns (bool)",
  "function isCanonicalCircle(address ajo) view returns (bool)",
  "function createHardenedCircle(address[] members, uint64 contributionTarget, uint64 bondTarget, address token, uint64 roundDuration, uint64 bondDuration, bool requireCanonical, (uint16 maxDiscountBps, uint8 reserveShift, uint8 holdbackShift, uint8 earlyRoundGateCount, address passport, address zkVerifier, address authorizedRelayer, address reserveRecipient) hardening) returns (uint256 id, address ajo)",
  "event CircleCreated(uint256 indexed id, address indexed ajo, address indexed token, address[] members)",
] as const;

const AJO_SMOKE_ABI = [
  ...AJO_SHIELD_V3_ACTIONS_ABI,
  "function submissionsThisRound() view returns (uint256)",
  "function roundSettled(uint256 round) view returns (bool)",
  "function submitFromDeposit(bytes32 bidHandle, bytes bidProof)",
  "function settleRound()",
] as const;

export interface V3SmokeConfig {
  rpcUrl: string;
  factoryAddress: string;
  relayerAddress: string;
  tokenAddress: string;
  existingCircle?: string;
  gasPriceWei: bigint;
  contributionTarget: bigint;
  bondTarget: bigint;
  roundDurationSec: bigint;
  bondDurationSec: bigint;
  botBids: readonly [bigint, bigint, bigint];
  judgeBid: bigint;
}

export function loadV3SmokeConfig(env: NodeJS.ProcessEnv = process.env): V3SmokeConfig {
  return {
    rpcUrl: env.BSC_TESTNET_RPC_URL ?? DEFAULT_RPC_URL,
    factoryAddress: getAddress(env.AJO_V3_FACTORY ?? V3_CHAIN97_ADDRESSES.factory),
    relayerAddress: getAddress(env.AJO_V3_RELAYER ?? V3_CHAIN97_ADDRESSES.relayer),
    tokenAddress: getAddress(env.AJO_V3_TOKEN ?? V3_CHAIN97_ADDRESSES.cUSDCMock),
    existingCircle: env.AJO_V3_CIRCLE ? getAddress(env.AJO_V3_CIRCLE) : undefined,
    gasPriceWei: parseUnits(env.AJO_GAS_PRICE_GWEI ?? "1", "gwei"),
    contributionTarget: BigInt(env.AJO_CONTRIBUTION ?? "100"),
    bondTarget: BigInt(env.AJO_BOND ?? "50"),
    roundDurationSec: BigInt(env.AJO_ROUND_DURATION_SEC ?? "180"),
    bondDurationSec: BigInt(env.AJO_BOND_DURATION_SEC ?? "600"),
    botBids: [
      BigInt(env.AJO_BOT1_BID ?? "10"),
      BigInt(env.AJO_BOT2_BID ?? "0"),
      BigInt(env.AJO_BOT3_BID ?? "30"),
    ],
    judgeBid: BigInt(env.AJO_JUDGE_BID ?? "20"),
  };
}

async function unlockWallet(keystorePath: string, password: string, provider: JsonRpcProvider) {
  const json = await fs.readFile(path.resolve(keystorePath), "utf8");
  const wallet = await Wallet.fromEncryptedJson(json, password);
  return wallet.connect(provider);
}

function makeEthersConnector(relayerAbi: readonly string[]): ContractConnector {
  return {
    connectAjo(address: string, signer: QueueSigner): AjoShieldContract {
      return new Contract(
        address,
        AJO_SMOKE_ABI,
        signer as unknown as Wallet,
      ) as unknown as AjoShieldContract;
    },
    connectToken() {
      throw new Error("Token deposit/bonding is handled prior to relayed round execution");
    },
    async deployAjo() {
      throw new Error("Use v3 AjoShieldFactory.createHardenedCircle");
    },
    connectRelayer(address: string, signer: QueueSigner): AjoShieldRelayerContract {
      return new Contract(
        address,
        relayerAbi,
        signer as unknown as Wallet,
      ) as unknown as AjoShieldRelayerContract;
    },
  };
}

async function loadRealFheAdapter(rpcUrl: string): Promise<FheEncryptAdapter> {
  // Dynamically load the repo's existing fheAdapter so this smoke script uses
  // the exact @zama-fhe/sdk configuration already tested in bot-runner.
  const mod = (await import("./fheAdapter.js")) as Record<string, unknown>;
  const factory =
    (mod.createRealFheAdapter as ((opts: { rpcUrl: string; chainId: number }) => Promise<FheEncryptAdapter>) | undefined) ??
    (mod.createFheAdapter as ((opts: { rpcUrl: string; chainId: number }) => Promise<FheEncryptAdapter>) | undefined);
  if (!factory) {
    throw new Error(
      "Could not locate createRealFheAdapter/createFheAdapter in ./fheAdapter.js",
    );
  }
  return factory({ rpcUrl, chainId: Number(CHAIN_ID) });
}

async function main() {
  const cfg = loadV3SmokeConfig();
  const botPassword = process.env.BOT_KEYSTORE_PASSWORD;
  const judgeKeystore = process.env.JUDGE_KEYSTORE_PATH;
  const judgePassword = process.env.JUDGE_KEYSTORE_PASSWORD ?? botPassword;
  const botKeystores = [
    process.env.BOT1_KEYSTORE_PATH ?? "keystores/bot1.json",
    process.env.BOT2_KEYSTORE_PATH ?? "keystores/bot2.json",
    process.env.BOT3_KEYSTORE_PATH ?? "keystores/bot3.json",
  ];

  if (!botPassword) {
    throw new Error("Set BOT_KEYSTORE_PASSWORD to unlock bot1/bot2/bot3 keystores");
  }
  if (!judgeKeystore || !judgePassword) {
    throw new Error("Set JUDGE_KEYSTORE_PATH (and JUDGE_KEYSTORE_PASSWORD if distinct)");
  }

  const provider = new JsonRpcProvider(cfg.rpcUrl, Number(CHAIN_ID));
  const net = await provider.getNetwork();
  if (net.chainId !== CHAIN_ID) {
    throw new Error(`Expected BSC Testnet chainId 97, got ${net.chainId}`);
  }

  // 1. Pre-flight on-chain v3 verification
  const factoryRead = new Contract(cfg.factoryAddress, V3_FACTORY_ABI, provider);
  const relayerRead = new Contract(cfg.relayerAddress, AJO_SHIELD_RELAYER_ABI, provider);

  const isCanonical: boolean = await factoryRead.isCanonicalToken(cfg.tokenAddress);
  if (!isCanonical) {
    throw new Error(`Token ${cfg.tokenAddress} is not canonical on factory ${cfg.factoryAddress}`);
  }
  const onChainDomain: string = await relayerRead.domainSeparator();
  const expectedDomain = computeRelayerDomainSeparator(CHAIN_ID, cfg.relayerAddress);
  if (onChainDomain.toLowerCase() !== expectedDomain.toLowerCase()) {
    throw new Error(
      `Relayer domainSeparator mismatch: on-chain=${onChainDomain} computed=${expectedDomain}`,
    );
  }
  console.log(`[ok] Chain 97 pre-flight: canonical token=true, domainSeparator=${onChainDomain}`);

  // 2. Unlock wallets and check tBNB floors
  const [judge, bot1, bot2, bot3] = await Promise.all([
    unlockWallet(judgeKeystore, judgePassword, provider),
    unlockWallet(botKeystores[0], botPassword, provider),
    unlockWallet(botKeystores[1], botPassword, provider),
    unlockWallet(botKeystores[2], botPassword, provider),
  ]);

  const [judgeBal, bot1Bal] = await Promise.all([
    provider.getBalance(judge.address),
    provider.getBalance(bot1.address),
  ]);
  console.log(
    `[ok] Balances: judge=${formatEther(judgeBal)} tBNB, bot1(relayer/settler)=${formatEther(bot1Bal)} tBNB`,
  );
  if (bot1Bal < parseUnits("0.02", "ether")) {
    throw new Error(`bot1 (${bot1.address}) below 0.02 tBNB floor for relayed batch + settle + distribute`);
  }

  // 3. Create or attach to a live hardened circle
  let ajoAddress = cfg.existingCircle;
  if (!ajoAddress) {
    const members = [judge.address, bot1.address, bot2.address, bot3.address];
    const hardening = [
      2000, // maxDiscountBps (20% cap)
      3, // reserveShift (12.5%)
      2, // holdbackShift (25%)
      0, // earlyRoundGateCount
      ZeroAddress, // passport
      ZeroAddress, // zkVerifier
      cfg.relayerAddress,
      judge.address, // reserveRecipient
    ] as const;

    const factoryWrite = new Contract(cfg.factoryAddress, V3_FACTORY_ABI, judge);
    const tx = await factoryWrite.createHardenedCircle(
      members,
      cfg.contributionTarget,
      cfg.bondTarget,
      cfg.tokenAddress,
      cfg.roundDurationSec,
      cfg.bondDurationSec,
      true,
      hardening,
      { gasLimit: GAS_LIMITS.createCircleViaFactory, gasPrice: cfg.gasPriceWei },
    );
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error("createHardenedCircle reverted");
    const parsed = receipt.logs
      .map((l: { topics: readonly string[]; data: string }) => {
        try {
          return factoryWrite.interface.parseLog({ topics: [...l.topics], data: l.data });
        } catch {
          return null;
        }
      })
      .find((e: { name: string } | null) => e?.name === "CircleCreated");
    if (!parsed) throw new Error("CircleCreated event not found in receipt");
    ajoAddress = getAddress(String(parsed.args.ajo));
    const canonicalCircle: boolean = await factoryRead.isCanonicalCircle(ajoAddress);
    console.log(
      `[ok] createHardenedCircle tx=${tx.hash} ajo=${ajoAddress} isCanonicalCircle=${canonicalCircle}`,
    );
    console.log(
      "[info] Fund deposits + postBondFromDeposit for all 4 members on this circle, then re-run with AJO_V3_CIRCLE=" +
        ajoAddress,
    );
    return;
  }

  // 4. Execute live hardened round via AjoBotRunner
  const fhe = await loadRealFheAdapter(cfg.rpcUrl);
  const ajoRead = new Contract(ajoAddress, AJO_SMOKE_ABI, provider);
  const phaseBefore = Number(await ajoRead.phase());
  const roundBefore = BigInt(await ajoRead.currentRound());
  console.log(`[info] Attached to hardened circle ${ajoAddress} (phase=${phaseBefore}, round=${roundBefore})`);

  const botQueues = [
    new BotTxQueue({ name: "bot1", address: bot1.address, signer: bot1 as unknown as QueueSigner }),
    new BotTxQueue({ name: "bot2", address: bot2.address, signer: bot2 as unknown as QueueSigner }),
    new BotTxQueue({ name: "bot3", address: bot3.address, signer: bot3 as unknown as QueueSigner }),
  ] as const;

  const runner = new AjoBotRunner({
    bots: botQueues,
    tokenAddress: cfg.tokenAddress,
    fhe,
    connector: makeEthersConnector(AJO_SHIELD_RELAYER_ABI),
    relayerAddress: cfg.relayerAddress,
    chainId: CHAIN_ID,
    gas: {
      maxFeePerGas: cfg.gasPriceWei,
      maxPriorityFeePerGas: cfg.gasPriceWei,
    },
  });

  // 4a. Judge sealed bid
  const encJudgeBid = await fhe.encryptUint64({
    contractAddress: ajoAddress,
    userAddress: judge.address,
    value: cfg.judgeBid,
  });
  const judgeAjo = new Contract(ajoAddress, AJO_SMOKE_ABI, judge);
  const judgeTx = await judgeAjo.submitFromDeposit(
    encJudgeBid.handle,
    encJudgeBid.inputProof,
    { gasLimit: GAS_LIMITS.submitFromDeposit, gasPrice: cfg.gasPriceWei },
  );
  await judgeTx.wait();
  console.log(`[ok] judge submitFromDeposit tx=${judgeTx.hash}`);

  // 4b. Atomic 3-bot EIP-712 relayed batch via AjoShieldRelayer (paid by bot1 only)
  const batchRes = await runner.botSubmitRoundRelayed(ajoAddress, cfg.botBids, {
    relayerAddress: cfg.relayerAddress,
    chainId: CHAIN_ID,
  });
  console.log(
    `[ok] botSubmitRoundRelayed tx=${batchRes.txHash} round=${batchRes.round} count=${batchRes.count}`,
  );

  // 4c. Settle round (homomorphic discount cap + reserve slice + early-win holdback)
  const settleRes = await runner.settleRound(ajoAddress);
  console.log(`[ok] settleRound tx=${settleRes.txHash}`);

  // 4d. Uniform silent-zero ERC-7984 batch distribution
  const distRes = await runner.distributeRoundBatch(ajoAddress);
  console.log(`[ok] distributeRoundBatch tx=${distRes.txHash}`);

  // 4e. Sweep reserve if the circle reached Phase.Complete (3)
  const phaseAfter = Number(await ajoRead.phase());
  if (phaseAfter === 3) {
    const sweepRes = await runner.sweepReserve(ajoAddress);
    console.log(`[ok] sweepReserve tx=${sweepRes.txHash}`);
  } else {
    console.log(
      `[info] phase=${phaseAfter} (not Phase.Complete yet); sweepReserve will run after the final round.`,
    );
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("[fatal]", err);
    process.exit(1);
  });
}
