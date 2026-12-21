import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Contract,
  ZeroAddress,
  formatEther,
  getAddress,
  parseUnits,
} from "ethers";
import { BotTxQueue, type QueueSigner } from "./botQueue.js";
import { loadBotKeystores, loadKeystores, type LoadedBot } from "./keystore.js";
import {
  createBscProvider,
  pickRpcUrl,
  resolveRpcUrls,
  retryRead,
} from "./rpc.js";
import { ZamaFheSdkAdapter } from "./fheAdapter.js";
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

const CHAIN_ID = 97n;
const USDC_MOCK = "0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc";
const PHASES = ["Uninit", "Bonding", "Active", "Complete", "Aborted"] as const;

const MIN_DEPLOYER_WEI = 15_000_000_000_000_000n; // 0.015 tBNB
const MIN_BOT1_WEI = 25_000_000_000_000_000n; // 0.025 tBNB (fund + batch relay + settle + distribute)
const MIN_BOT_WEI = 8_000_000_000_000_000n; // 0.008 tBNB (fund + bond only; relayed bid costs 0)

const SMOKE_GAS = {
  createHardenedCircle: 5_500_000n,
  mint: 200_000n,
  approve: 100_000n,
  wrap: 800_000n,
  confidentialTransferAndCall: 1_500_000n,
  postBondFromDeposit: 800_000n,
  submitFromDeposit: GAS_LIMITS.submitFromDeposit,
} as const;

const USDC_MOCK_ABI = [
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
] as const;

const CUSDC_MOCK_ABI = [
  "function underlying() view returns (address)",
  "function wrap(address to, uint256 amount) returns (bytes32)",
  "function confidentialTransferAndCall(address to, bytes32 encryptedAmount, bytes inputProof, bytes data) returns (bytes32)",
] as const;

const V3_FACTORY_ABI = [
  "function isCanonicalToken(address token) view returns (bool)",
  "function isCanonicalCircle(address ajo) view returns (bool)",
  "function createHardenedCircle(address[] members, uint64 contributionTarget, uint64 bondTarget, address token, uint64 roundDuration, uint64 bondDuration, bool requireCanonical, (uint16 maxDiscountBps, uint8 reserveShift, uint8 holdbackShift, uint8 earlyRoundGateCount, address passport, address zkVerifier, address authorizedRelayer, address reserveRecipient) hardening) returns (uint256 id, address ajo)",
  "event CircleCreated(uint256 indexed id, address indexed ajo, address indexed token, address[] members)",
] as const;

const AJO_SMOKE_ABI = [
  ...AJO_SHIELD_V3_ACTIONS_ABI,
  "function token() view returns (address)",
  "function bondsPosted() view returns (uint256)",
  "function submissionsThisRound() view returns (uint256)",
  "function roundSettled(uint256 round) view returns (bool)",
  "function postBondFromDeposit()",
  "function submitFromDeposit(bytes32 bidHandle, bytes bidProof)",
  "function settleRound()",
] as const;

export interface V3SmokeConfig {
  factoryAddress: string;
  relayerAddress: string;
  tokenAddress: string;
  existingCircle?: string;
  maxFeePerGasWei: bigint;
  maxPriorityFeePerGasWei: bigint;
  contributionTarget: bigint;
  bondTarget: bigint;
  depositAmount: bigint;
  roundDurationSec: bigint;
  bondDurationSec: bigint;
  botBids: readonly [bigint, bigint, bigint];
  judgeBid: bigint;
  runAllRounds: boolean;
}

export function loadV3SmokeConfig(env: NodeJS.ProcessEnv = process.env): V3SmokeConfig {
  const contributionTarget = BigInt(env.AJO_CONTRIBUTION ?? "100");
  const bondTarget = BigInt(env.AJO_BOND ?? "50");
  const priorityGwei = env.AJO_GAS_PRICE_GWEI ?? "1";
  const maxFeeGwei = env.AJO_MAX_FEE_GWEI ?? "2";
  return {
    factoryAddress: getAddress(env.AJO_V3_FACTORY ?? V3_CHAIN97_ADDRESSES.factory),
    relayerAddress: getAddress(env.AJO_V3_RELAYER ?? V3_CHAIN97_ADDRESSES.relayer),
    tokenAddress: getAddress(env.AJO_V3_TOKEN ?? V3_CHAIN97_ADDRESSES.cUSDCMock),
    existingCircle: env.AJO_V3_CIRCLE ? getAddress(env.AJO_V3_CIRCLE) : undefined,
    maxFeePerGasWei: parseUnits(maxFeeGwei, "gwei"),
    maxPriorityFeePerGasWei: parseUnits(priorityGwei, "gwei"),
    contributionTarget,
    bondTarget,
    depositAmount: bondTarget + contributionTarget * 4n,
    roundDurationSec: BigInt(env.AJO_ROUND_DURATION_SEC ?? "86400"),
    bondDurationSec: BigInt(env.AJO_BOND_DURATION_SEC ?? "86400"),
    botBids: [
      BigInt(env.AJO_BOT1_BID ?? "10"),
      BigInt(env.AJO_BOT2_BID ?? "0"),
      BigInt(env.AJO_BOT3_BID ?? "30"),
    ],
    judgeBid: BigInt(env.AJO_JUDGE_BID ?? "40"),
    runAllRounds: env.AJO_RUN_ALL_ROUNDS === "1",
  };
}

function makeEthersConnector(relayerAbi: readonly string[]): ContractConnector {
  return {
    connectAjo(address: string, signer: QueueSigner): AjoShieldContract {
      return new Contract(
        address,
        AJO_SMOKE_ABI,
        signer as unknown as LoadedBot["signer"],
      ) as unknown as AjoShieldContract;
    },
    connectToken() {
      throw new Error("Canonical cUSDCMock funding is handled directly by liveV3HardenedSmoke");
    },
    async deployAjo() {
      throw new Error("Use v3 AjoShieldFactory.createHardenedCircle");
    },
    connectRelayer(address: string, signer: QueueSigner): AjoShieldRelayerContract {
      return new Contract(
        address,
        relayerAbi,
        signer as unknown as LoadedBot["signer"],
      ) as unknown as AjoShieldRelayerContract;
    },
  };
}

async function main() {
  const cfg = loadV3SmokeConfig();
  const rpcUrl = await pickRpcUrl(resolveRpcUrls());
  const provider = createBscProvider(rpcUrl);

  // 1. Read-only Chain 97 v3 pre-flight before prompting for keystore passwords
  const factoryRead = new Contract(cfg.factoryAddress, V3_FACTORY_ABI, provider);
  const relayerRead = new Contract(cfg.relayerAddress, AJO_SHIELD_RELAYER_ABI, provider);
  const tokenRead = new Contract(cfg.tokenAddress, CUSDC_MOCK_ABI, provider);

  const [isCanonical, underlying, onChainDomain] = await Promise.all([
    retryRead("factory.isCanonicalToken", () => factoryRead.isCanonicalToken(cfg.tokenAddress) as Promise<boolean>),
    retryRead("cUSDCMock.underlying", () => tokenRead.underlying() as Promise<string>),
    retryRead("relayer.domainSeparator", () => relayerRead.domainSeparator() as Promise<string>),
  ]);
  if (!isCanonical) {
    throw new Error(`Token ${cfg.tokenAddress} is not canonical on v3 factory ${cfg.factoryAddress}`);
  }
  if (underlying.toLowerCase() !== USDC_MOCK.toLowerCase()) {
    throw new Error(`cUSDCMock underlying ${underlying} != USDCMock ${USDC_MOCK}`);
  }
  const expectedDomain = computeRelayerDomainSeparator(CHAIN_ID, cfg.relayerAddress);
  if (onChainDomain.toLowerCase() !== expectedDomain.toLowerCase()) {
    throw new Error(`Relayer domainSeparator mismatch: on-chain=${onChainDomain} computed=${expectedDomain}`);
  }
  console.log(
    `[preflight] rpc=${rpcUrl} canonical=true domainSeparator=${onChainDomain}`,
  );

  // 2. Unlock Foundry V3 keystores via masked TTY prompt (ajoshield_deployer, bot1, bot2, bot3)
  const [judge] = await loadKeystores(provider, ["ajoshield_deployer"]);
  const bots = await loadBotKeystores(provider, ["bot1", "bot2", "bot3"], {
    keystoreDir: process.env.BOT_KEYSTORE_DIR || undefined,
    sharedPassword: process.env.BOT_SHARED_PASSWORD === "1",
  });
  const everyone: LoadedBot[] = [judge, ...bots];

  for (const m of everyone) {
    const bal = await retryRead(`getBalance ${m.name}`, () => provider.getBalance(m.address));
    const floor =
      m.name === "ajoshield_deployer"
        ? MIN_DEPLOYER_WEI
        : m.name === "bot1"
          ? MIN_BOT1_WEI
          : MIN_BOT_WEI;
    console.log(
      `[balance] ${m.name} ${m.address} ${formatEther(bal)} tBNB (floor ${formatEther(floor)})`,
    );
    if (bal < floor) {
      throw new Error(
        `${m.name} (${m.address}) has ${formatEther(bal)} tBNB, below ${formatEther(floor)} floor; nothing sent`,
      );
    }
  }

  // 3. Init and warm up Zama FHE SDK before creating or interacting with the circle
  const fhe = new ZamaFheSdkAdapter({ chainId: 97, rpcUrl });
  await fhe.init();
  console.log("[warmup] verifying Zama KMS keys (~30-90s cold)...");
  const coldMs = await fhe.warmup({ contractAddress: cfg.tokenAddress, userAddress: judge.address });
  console.log(`[timing] cold encrypt incl KMS verify: ${coldMs} ms`);

  const judgeQueue = BotTxQueue.fromLoadedBot(judge);
  const botQueues = [
    BotTxQueue.fromLoadedBot(bots[0]),
    BotTxQueue.fromLoadedBot(bots[1]),
    BotTxQueue.fromLoadedBot(bots[2]),
  ] as const;
  const queues = new Map<string, BotTxQueue>([
    [judge.name, judgeQueue],
    [bots[0].name, botQueues[0]],
    [bots[1].name, botQueues[1]],
    [bots[2].name, botQueues[2]],
  ]);

  const ov = (nonce: number, gasLimit: bigint) => ({
    nonce,
    maxFeePerGas: cfg.maxFeePerGasWei,
    maxPriorityFeePerGas: cfg.maxPriorityFeePerGasWei,
    gasLimit,
  });

  const send = async (
    member: LoadedBot,
    label: string,
    gasLimit: bigint,
    build: (
      signer: LoadedBot["signer"],
      nonce: number,
    ) => Promise<{
      hash: string;
      wait: (c?: number) => Promise<{
        status: number | null;
        logs?: readonly { address: string; topics: readonly string[]; data: string }[];
      } | null>;
    }>,
  ): Promise<string> => {
    let txHash = "";
    await queues.get(member.name)!.enqueue(label, async (signer, nonce) => {
      const tx = await build(signer as LoadedBot["signer"], nonce);
      txHash = tx.hash;
      return tx;
    });
    console.log(`[tx] ${member.name} ${label} ${txHash}`);
    return txHash;
  };

  // 4. Create a fresh hardened circle + fund/bond all 4 members, OR resume AJO_V3_CIRCLE
  let ajoAddress = cfg.existingCircle;
  if (!ajoAddress) {
    const members = everyone.map((m) => m.address);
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

    const createHash = await send(
      judge,
      "factory createHardenedCircle",
      SMOKE_GAS.createHardenedCircle,
      async (signer, nonce) =>
        new Contract(cfg.factoryAddress, V3_FACTORY_ABI, signer).createHardenedCircle(
          members,
          cfg.contributionTarget,
          cfg.bondTarget,
          cfg.tokenAddress,
          cfg.roundDurationSec,
          cfg.bondDurationSec,
          true,
          hardening,
          ov(nonce, SMOKE_GAS.createHardenedCircle),
        ),
    );
    const fullReceipt = await retryRead("getTransactionReceipt createHardenedCircle", () =>
      provider.getTransactionReceipt(createHash),
    );
    if (!fullReceipt) throw new Error(`Receipt missing for ${createHash}`);
    const parsed = fullReceipt.logs
      .filter((l) => l.address.toLowerCase() === cfg.factoryAddress.toLowerCase())
      .map((l) => {
        try {
          return factoryRead.interface.parseLog({ topics: [...l.topics], data: l.data });
        } catch {
          return null;
        }
      })
      .find((e) => e?.name === "CircleCreated");
    if (!parsed) throw new Error(`CircleCreated event not found in ${createHash}`);
    const createdAjo = getAddress(String(parsed.args.ajo));
    ajoAddress = createdAjo;

    const canonicalCircle = await retryRead("factory.isCanonicalCircle", () =>
      factoryRead.isCanonicalCircle(createdAjo) as Promise<boolean>,
    );
    console.log(
      `[circle] ajo=${ajoAddress} isCanonicalCircle=${canonicalCircle} relayer=${cfg.relayerAddress}`,
    );
    if (!canonicalCircle) throw new Error("Hardened circle not registered as canonical");

    // Fund + deposit + bond all 4 members in parallel (each BotTxQueue keeps its nonces ordered)
    const fundAndBond = async (member: LoadedBot): Promise<void> => {
      await send(member, "USDCMock mint", SMOKE_GAS.mint, async (signer, nonce) =>
        new Contract(USDC_MOCK, USDC_MOCK_ABI, signer).mint(
          member.address,
          cfg.depositAmount,
          ov(nonce, SMOKE_GAS.mint),
        ),
      );
      await send(member, "USDCMock approve", SMOKE_GAS.approve, async (signer, nonce) =>
        new Contract(USDC_MOCK, USDC_MOCK_ABI, signer).approve(
          cfg.tokenAddress,
          cfg.depositAmount,
          ov(nonce, SMOKE_GAS.approve),
        ),
      );
      await send(member, "cUSDCMock wrap", SMOKE_GAS.wrap, async (signer, nonce) =>
        new Contract(cfg.tokenAddress, CUSDC_MOCK_ABI, signer).wrap(
          member.address,
          cfg.depositAmount,
          ov(nonce, SMOKE_GAS.wrap),
        ),
      );
      const encDeposit = await fhe.encryptUint64({
        contractAddress: cfg.tokenAddress,
        userAddress: member.address,
        value: cfg.depositAmount,
      });
      await send(
        member,
        "cUSDCMock deposit",
        SMOKE_GAS.confidentialTransferAndCall,
        async (signer, nonce) =>
          new Contract(cfg.tokenAddress, CUSDC_MOCK_ABI, signer).confidentialTransferAndCall(
            createdAjo,
            encDeposit.handle,
            encDeposit.inputProof,
            "0x",
            ov(nonce, SMOKE_GAS.confidentialTransferAndCall),
          ),
      );
      await send(member, "postBondFromDeposit", SMOKE_GAS.postBondFromDeposit, async (signer, nonce) =>
        new Contract(createdAjo, AJO_SMOKE_ABI, signer).postBondFromDeposit(
          ov(nonce, SMOKE_GAS.postBondFromDeposit),
        ),
      );
    };
    await Promise.all(everyone.map(fundAndBond));
  }

  // 5. Execute current round (or loop through all remaining rounds when AJO_RUN_ALL_ROUNDS=1)
  const ajoRead = new Contract(ajoAddress, AJO_SMOKE_ABI, provider);
  const runner = new AjoBotRunner({
    bots: botQueues,
    tokenAddress: cfg.tokenAddress,
    fhe,
    connector: makeEthersConnector(AJO_SHIELD_RELAYER_ABI),
    relayerAddress: cfg.relayerAddress,
    chainId: CHAIN_ID,
    gas: {
      maxFeePerGas: cfg.maxFeePerGasWei,
      maxPriorityFeePerGas: cfg.maxPriorityFeePerGasWei,
    },
  });

  const MAX_ROUNDS_GUARD = 8;
  for (let iter = 0; iter < MAX_ROUNDS_GUARD; iter++) {
    const phaseBefore = Number(await retryRead("ajo.phase", () => ajoRead.phase()));
    const roundBefore = BigInt(await retryRead("ajo.currentRound", () => ajoRead.currentRound()));
    console.log(
      `[on-chain] ajo=${ajoAddress} phase=${PHASES[phaseBefore] ?? phaseBefore} (${phaseBefore}) currentRound=${roundBefore}`,
    );

    if (phaseBefore === 3) {
      const sweepRes = await runner.sweepReserve(ajoAddress);
      console.log(`[ok] sweepReserve tx=${sweepRes.txHash}`);
      break;
    }
    if (phaseBefore !== 2) {
      throw new Error(`Expected Phase.Active (2), got ${PHASES[phaseBefore] ?? phaseBefore} (${phaseBefore})`);
    }

    // 5a. Judge direct sealed bid
    const encJudgeBid = await fhe.encryptUint64({
      contractAddress: ajoAddress,
      userAddress: judge.address,
      value: cfg.judgeBid,
    });
    await send(judge, `submitFromDeposit (round ${roundBefore})`, SMOKE_GAS.submitFromDeposit, async (signer, nonce) =>
      new Contract(ajoAddress, AJO_SMOKE_ABI, signer).submitFromDeposit(
        encJudgeBid.handle,
        encJudgeBid.inputProof,
        ov(nonce, SMOKE_GAS.submitFromDeposit),
      ),
    );

    // 5b. Atomic 3-bot EIP-712 relayed batch (bot2 & bot3 pay 0 gas / 0 nonce; bot1 submits)
    const batchRes = await runner.botSubmitRoundRelayed(ajoAddress, cfg.botBids, {
      relayerAddress: cfg.relayerAddress,
      chainId: CHAIN_ID,
    });
    console.log(
      `[ok] botSubmitRoundRelayed tx=${batchRes.txHash} round=${batchRes.round} count=${batchRes.count}`,
    );

    // 5c. Settle round (homomorphic maxDiscountBps + reserveShift + holdbackShift)
    const settleRes = await runner.settleRound(ajoAddress);
    console.log(`[ok] settleRound tx=${settleRes.txHash} round=${roundBefore}`);

    // 5d. Uniform silent-zero ERC-7984 batch distribution
    const distRes = await runner.distributeRoundBatch(ajoAddress);
    console.log(`[ok] distributeRoundBatch tx=${distRes.txHash} round=${roundBefore}`);

    // 5e. Check phase transition; sweepReserve automatically on Phase.Complete (3)
    const [phaseAfter, roundAfter, settled] = await Promise.all([
      retryRead("ajo.phase after", () => ajoRead.phase()).then(Number),
      retryRead("ajo.currentRound after", () => ajoRead.currentRound()).then(BigInt),
      retryRead("ajo.roundSettled", () => ajoRead.roundSettled(roundBefore) as Promise<boolean>),
    ]);
    console.log(
      `[summary] ajo=${ajoAddress} round=${roundBefore} settled=${settled} nextRound=${roundAfter} phase=${PHASES[phaseAfter] ?? phaseAfter}`,
    );

    if (phaseAfter === 3) {
      const sweepRes = await runner.sweepReserve(ajoAddress);
      console.log(`[ok] sweepReserve tx=${sweepRes.txHash}`);
      break;
    }
    if (!cfg.runAllRounds) {
      console.log(
        `[next] To continue Rounds ${roundAfter}..3 and exercise sweepReserve(), re-run with AJO_V3_CIRCLE=${ajoAddress} AJO_RUN_ALL_ROUNDS=1`,
      );
      break;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[fatal]", err);
    process.exit(1);
  });
}
