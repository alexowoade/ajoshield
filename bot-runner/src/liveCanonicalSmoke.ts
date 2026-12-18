/**
 * Canonical cUSDCMock live Round 0 smoke, BSC testnet (chain 97).
 *
 * This is the ONLY path that can prove canonical ERC-7984 wrapper
 * compatibility. It deliberately does NOT reuse AjoBotRunner: that
 * runner's token seam requires faucetMint, which cUSDCMock does not
 * have. Per member the funding path is instead:
 *   USDCMock.mint(member, 450)            (public mock mint)
 *   USDCMock.approve(cUSDCMock, 450)
 *   cUSDCMock.wrap(member, 450)           (shield, rate 1, 6 decimals)
 *   cUSDCMock.confidentialTransferAndCall(ajo, enc450, proof, 0x)
 *   ajo.postBondFromDeposit()
 * then sealed bids (judge 40, bots 10/0/30), settleRound, public
 * potFull decrypt + verifyPotFull(0) on-chain, EIP-712 user decrypt
 * of judge claimable (expect 361) and bond (50), peer claimable must
 * ACL-deny, and judge withdraw(361) back to cUSDCMock with claimable
 * re-decrypting to 0. potFull=true is the actual-amount proof: if
 * the canonical transfer silently moved zero (or the receiver-hook
 * ebool lacked transient ACL and the refund select reverted), bond
 * and contribution could not both be covered and the pot would not
 * be full.
 *
 * Factory: AJO_FACTORY_ADDRESS is REQUIRED and must be a factory
 * deployed from the allowTransient-patched AjoShield. The pre-patch
 * v2 factory 0x467453E2B7193A0eb0537477F1C7899C83E58c88 is rejected
 * by address, so this smoke can never silently run against the old
 * receiver hook. Deploy the patched factory first
 * (script/DeployFactory.s.sol, see APPLY.txt in the package).
 *
 * Amounts are RAW token units (contribution 100, bond 50, deposit
 * 450), identical to the AjoTestToken rounds; cUSDCMock has 6
 * decimals and rate 1 (both asserted on-chain before any password
 * prompt), so no decimal conversion is applied or needed.
 *
 * Secrets: keystore passwords prompted masked on TTY only
 * (ajoshield_deployer, then bots; BOT_SHARED_PASSWORD=1 is a boolean
 * flag meaning prompt once, never the password itself). Env carries
 * public values only. If it fails after "[circle]" prints, that
 * circle is spent; a rerun creates a fresh circle and re-mints mock
 * tokens (free), it does not resume. Never rerun blindly after a
 * timeout without checking the printed tx hashes / nonces on chain:
 * a timed-out tx may have landed (18 Dec Step 3 lesson).
 */
import { AbiCoder, Contract, formatEther, keccak256 } from "ethers";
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
import { runUserDecryptChecks, verifyPotFullOnChain, PHASES } from "./liveRound.js";
import {
  BSC_TESTNET_CHAIN_ID,
  BSC_TESTNET_GAS,
  loadArtifacts,
  parseFactoryCircleCreated,
} from "./runner.js";
import { createBscProvider, pickRpcUrl, resolveRpcUrls, retryRead } from "./rpc.js";

/** Canonical BSC testnet (97) addresses, read-only verified 18 Dec 2026. */
export const CUSDC_MOCK = "0xbD875FBC6048461f703691793049Da082CeF9e78";
export const USDC_MOCK = "0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc";
/** Sepolia cUSDCMock: zero code on chain 97, must never be used here. */
export const SEPOLIA_CUSDC_MOCK = "0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639";
/** Pre-allowTransient v2 factory: its circles carry the old hook. */
export const OLD_FACTORY = "0x467453E2B7193A0eb0537477F1C7899C83E58c88";

export const CONTRIBUTION = 100n;
export const BOND = 50n;
/** Bond + a full 4-round cycle, same deposit as the faucet rounds. */
export const DEPOSIT = BOND + CONTRIBUTION * 4n; // 450
export const JUDGE_BID = 40n;
export const BOT_BIDS = [10n, 0n, 30n] as const;
/** Judge wins: 400 pot - 40 bid + 1 remainder (40 = 13*3 + 1). */
export const EXPECTED_JUDGE_CLAIMABLE = 361n;
export const ROUND_DURATION_SEC = 86_400n;
export const BOND_DURATION_SEC = 86_400n;

/**
 * Balance floors (tBNB). Deployer pays factory createCircle
 * (observed 3,525,723 gas), settle (2,178,156), verifyPotFull,
 * withdraw, plus its own member flow: ~0.008 tBNB at the effective
 * 1 gwei, so 0.014 leaves headroom for the 5M createCircle gas
 * limit upfront check (5M * 2 gwei cap = 0.010). Bots pay only
 * their member flow (~2.5M gas), floor 0.008. Bot1 held 0.0169 on
 * 18 Dec after the browser round; do not put create/settle on it.
 */
export const MIN_DEPLOYER_WEI = 14_000_000_000_000_000n; // 0.014
export const MIN_BOT_WEI = 8_000_000_000_000_000n; // 0.008

/** Gas limits with headroom; unused gas is refunded. */
export const CANONICAL_GAS = {
  createCircleViaFactory: 5_000_000n, // observed 3,525,723 (old factory)
  mint: 200_000n,
  approve: 100_000n,
  wrap: 800_000n, // unmeasured canonical; FHE mint inside wrapper
  confidentialTransferAndCall: 1_500_000n, // AjoTestToken observed ~605k; canonical refund select adds ops
  postBondFromDeposit: 800_000n,
  submitFromDeposit: 1_200_000n,
  settleRound: 4_000_000n, // observed 2,178,156
  verifyPotFull: 1_500_000n,
  withdraw: 1_500_000n,
} as const;

const USDC_MOCK_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
] as const;

const CUSDC_MOCK_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function underlying() view returns (address)",
  "function rate() view returns (uint256)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
  "function wrap(address to, uint256 amount) returns (bytes32)",
  "function confidentialTransferAndCall(address to, bytes32 encryptedAmount, bytes inputProof, bytes data) returns (bytes32)",
] as const;

const FACTORY_ABI = [
  "function createCircle(address[] members, uint64 contributionTarget, uint64 bondTarget, address token, uint64 roundDuration, uint64 bondDuration) returns (uint256 id, address ajo)",
  "function circleCount() view returns (uint256)",
  "function isCircle(address) view returns (bool)",
  "event CircleCreated(uint256 indexed id, address indexed ajo, address indexed token, address[] members)",
] as const;

/**
 * Resolve and guard the factory address. Fails closed: missing env,
 * the old pre-patch factory, or a token address passed by mistake
 * all stop the run before any password prompt or transaction.
 */
export function resolveFactoryAddress(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.AJO_FACTORY_ADDRESS;
  if (!raw) {
    throw new Error(
      "AJO_FACTORY_ADDRESS is required: deploy the patched factory first " +
        "(script/DeployFactory.s.sol) and pass its address. Refusing to " +
        "default to the old factory.",
    );
  }
  const factory = assertAddress(raw, "AJO_FACTORY_ADDRESS");
  if (factory.toLowerCase() === OLD_FACTORY.toLowerCase()) {
    throw new Error(
      `AJO_FACTORY_ADDRESS ${factory} is the pre-allowTransient v2 factory; ` +
        "its circles carry the old receiver hook. Deploy a fresh patched factory.",
    );
  }
  for (const [label, addr] of [
    ["cUSDCMock", CUSDC_MOCK],
    ["USDCMock", USDC_MOCK],
    ["Sepolia cUSDCMock", SEPOLIA_CUSDC_MOCK],
  ] as const) {
    if (factory.toLowerCase() === addr.toLowerCase()) {
      throw new Error(`AJO_FACTORY_ADDRESS is the ${label} token address, not a factory.`);
    }
  }
  // If the caller also pins the token (pasted-plan style), it must be
  // the canonical BSC one; a Sepolia pin stops the run.
  const tokenRaw = env.AJO_TOKEN_ADDRESS;
  if (tokenRaw) {
    const token = assertAddress(tokenRaw, "AJO_TOKEN_ADDRESS");
    if (token.toLowerCase() !== CUSDC_MOCK.toLowerCase()) {
      throw new Error(
        `AJO_TOKEN_ADDRESS ${token} is not canonical BSC cUSDCMock ${CUSDC_MOCK} ` +
          `(Sepolia ${SEPOLIA_CUSDC_MOCK} has zero code on chain 97).`,
      );
    }
  }
  return factory;
}

async function main(): Promise<void> {
  const factoryAddress = resolveFactoryAddress();

  // Probe RPC and verify canonical contracts BEFORE password prompts:
  // a dead endpoint or wrong token must fail fast and free.
  const rpcUrl = await pickRpcUrl(resolveRpcUrls(), { log: console.log });
  const provider = createBscProvider(rpcUrl);
  if ((await provider.getNetwork()).chainId !== BSC_TESTNET_CHAIN_ID) {
    throw new Error("Expected BSC testnet (97)");
  }
  const cusdc = new Contract(CUSDC_MOCK, CUSDC_MOCK_ABI, provider);
  const usdc = new Contract(USDC_MOCK, USDC_MOCK_ABI, provider);
  const factoryRead = new Contract(factoryAddress, FACTORY_ABI, provider);
  const [cName, cSymbol, cDecimals, underlying, rate, uSymbol, uDecimals, factoryCode, circleCount] =
    await Promise.all([
      retryRead("cUSDCMock.name", () => cusdc.name() as Promise<string>),
      retryRead("cUSDCMock.symbol", () => cusdc.symbol() as Promise<string>),
      retryRead("cUSDCMock.decimals", () => cusdc.decimals() as Promise<bigint>),
      retryRead("cUSDCMock.underlying", () => cusdc.underlying() as Promise<string>),
      retryRead("cUSDCMock.rate", () => cusdc.rate() as Promise<bigint>),
      retryRead("USDCMock.symbol", () => usdc.symbol() as Promise<string>),
      retryRead("USDCMock.decimals", () => usdc.decimals() as Promise<bigint>),
      retryRead("factory code", () => provider.getCode(factoryAddress)),
      retryRead("factory.circleCount", () => factoryRead.circleCount() as Promise<bigint>),
    ]);
  if (cSymbol !== "cUSDCMock" || uSymbol !== "USDCMock") {
    throw new Error(`unexpected symbols cUSDCMock=${cSymbol} USDCMock=${uSymbol}`);
  }
  if (Number(cDecimals) !== 6 || Number(uDecimals) !== 6 || rate !== 1n) {
    throw new Error(
      `expected 6/6 decimals and rate 1, got ${cDecimals}/${uDecimals} rate=${rate}; amount math would change, stopping`,
    );
  }
  if (underlying.toLowerCase() !== USDC_MOCK.toLowerCase()) {
    throw new Error(`cUSDCMock underlying ${underlying} != USDCMock ${USDC_MOCK}`);
  }
  if (!factoryCode || factoryCode === "0x") {
    throw new Error(`no code at factory ${factoryAddress} on chain 97; deploy it first`);
  }
  console.log(
    `[canonical] ${cName} (${cSymbol}) ${CUSDC_MOCK} underlying=${USDC_MOCK} decimals=6 rate=1 ` +
      `factory=${factoryAddress} circlesBefore=${circleCount}`,
  );

  const artifacts = await loadArtifacts();

  // Judge keystore first (its own password), then bots (shared if set).
  const [judge] = await loadKeystores(provider, ["ajoshield_deployer"]);
  const bots = await loadBotKeystores(provider, ["bot1", "bot2", "bot3"], {
    keystoreDir: process.env.BOT_KEYSTORE_DIR || undefined,
    sharedPassword: process.env.BOT_SHARED_PASSWORD === "1",
  });
  const everyone: LoadedBot[] = [judge, ...bots];
  for (const m of everyone) {
    const bal = await retryRead(`getBalance ${m.name}`, () => provider.getBalance(m.address));
    const min = m.name === "ajoshield_deployer" ? MIN_DEPLOYER_WEI : MIN_BOT_WEI;
    console.log(`[balance] ${m.name} ${m.address} ${formatEther(bal)} tBNB (floor ${formatEther(min)})`);
    if (bal < min) {
      throw new Error(
        `${m.name} ${m.address} has ${formatEther(bal)} tBNB, needs >= ${formatEther(min)}; fund first, nothing sent`,
      );
    }
  }

  const fhe = new ZamaFheSdkAdapter({ chainId: 97, rpcUrl });
  await fhe.init();
  console.log("[warmup] first encrypt verifying Zama KMS keys, ~30-90s...");
  const coldMs = await fhe.warmup({ contractAddress: CUSDC_MOCK, userAddress: judge.address });
  console.log(`[timing] cold encrypt incl KMS verify: ${coldMs} ms`);

  const queues = new Map(everyone.map((m) => [m.name, BotTxQueue.fromLoadedBot(m)]));
  const ov = (nonce: number, gasLimit: bigint) => ({ nonce, ...BSC_TESTNET_GAS, gasLimit });
  const send = async (
    member: LoadedBot,
    label: string,
    gasLimit: bigint,
    build: (signer: LoadedBot["signer"], nonce: number) => Promise<{ hash: string; wait: (c?: number) => Promise<{ status: number | null; logs?: readonly { address: string; topics: readonly string[]; data: string }[] } | null> }>,
  ) => {
    let hash = "";
    const receipt = await queues.get(member.name)!.enqueue(label, async (signer, nonce) => {
      const tx = await build(signer as LoadedBot["signer"], ov(nonce, gasLimit).nonce);
      hash = tx.hash;
      return tx;
    });
    console.log(`[tx] ${member.name} ${label} ${hash}`);
    return receipt;
  };

  // 1. Fresh circle through the PATCHED factory, deployer pays.
  const members = everyone.map((m) => m.address);
  let ajoAddress = "";
  const createReceipt = await send(
    judge,
    "factory createCircle (canonical)",
    CANONICAL_GAS.createCircleViaFactory,
    async (signer, nonce) => {
      const factory = new Contract(factoryAddress, FACTORY_ABI, signer);
      return factory.createCircle(
        members,
        CONTRIBUTION,
        BOND,
        CUSDC_MOCK,
        ROUND_DURATION_SEC,
        BOND_DURATION_SEC,
        ov(nonce, CANONICAL_GAS.createCircleViaFactory),
      );
    },
  );
  ajoAddress = parseFactoryCircleCreated(FACTORY_ABI as never, factoryAddress, createReceipt);
  const isCircle = (await retryRead("factory.isCircle", () =>
    factoryRead.isCircle(ajoAddress),
  )) as boolean;
  console.log(`[circle] ajo=${ajoAddress} token=${CUSDC_MOCK} isCircle=${isCircle} members=${members.join(",")}`);
  if (!isCircle) throw new Error("factory does not register the created circle");

  const ajo = new Contract(ajoAddress, artifacts.ajoAbi, provider);
  const ajoToken = (await ajo.token()) as string;
  if (ajoToken.toLowerCase() !== CUSDC_MOCK.toLowerCase()) {
    throw new Error(`circle token ${ajoToken} != cUSDCMock ${CUSDC_MOCK}`);
  }

  // 2. Fund + bond every member through the canonical wrapper.
  //    Members run in parallel; each member's steps stay ordered.
  const fundAndBond = async (member: LoadedBot): Promise<void> => {
    await send(member, "USDCMock mint", CANONICAL_GAS.mint, async (signer, nonce) =>
      new Contract(USDC_MOCK, USDC_MOCK_ABI, signer).mint(
        member.address,
        DEPOSIT,
        ov(nonce, CANONICAL_GAS.mint),
      ),
    );
    await send(member, "USDCMock approve", CANONICAL_GAS.approve, async (signer, nonce) =>
      new Contract(USDC_MOCK, USDC_MOCK_ABI, signer).approve(
        CUSDC_MOCK,
        DEPOSIT,
        ov(nonce, CANONICAL_GAS.approve),
      ),
    );
    await send(member, "cUSDCMock wrap", CANONICAL_GAS.wrap, async (signer, nonce) =>
      new Contract(CUSDC_MOCK, CUSDC_MOCK_ABI, signer).wrap(
        member.address,
        DEPOSIT,
        ov(nonce, CANONICAL_GAS.wrap),
      ),
    );
    const encDeposit = await fhe.encryptUint64({
      contractAddress: CUSDC_MOCK,
      userAddress: member.address,
      value: DEPOSIT,
    });
    await send(
      member,
      "cUSDCMock confidentialTransferAndCall deposit",
      CANONICAL_GAS.confidentialTransferAndCall,
      async (signer, nonce) =>
        new Contract(CUSDC_MOCK, CUSDC_MOCK_ABI, signer).confidentialTransferAndCall(
          ajoAddress,
          encDeposit.handle,
          encDeposit.inputProof,
          "0x",
          ov(nonce, CANONICAL_GAS.confidentialTransferAndCall),
        ),
    );
    await send(member, "postBondFromDeposit", CANONICAL_GAS.postBondFromDeposit, async (signer, nonce) =>
      new Contract(ajoAddress, artifacts.ajoAbi, signer).postBondFromDeposit(
        ov(nonce, CANONICAL_GAS.postBondFromDeposit),
      ),
    );
  };
  await Promise.all(everyone.map(fundAndBond));
  const phaseAfterBond = Number(await ajo.phase());
  console.log(
    `[on-chain] phase=${PHASES[phaseAfterBond]} bondsPosted=${await ajo.bondsPosted()}`,
  );
  if (phaseAfterBond !== 2) {
    throw new Error(`expected Active after 4 canonical bonds, got ${PHASES[phaseAfterBond]}`);
  }

  // 3. Sealed bids from deposit.
  const bids = [JUDGE_BID, ...BOT_BIDS];
  await Promise.all(
    everyone.map(async (member, i) => {
      const encBid = await fhe.encryptUint64({
        contractAddress: ajoAddress,
        userAddress: member.address,
        value: bids[i],
      });
      await send(member, "submitFromDeposit", CANONICAL_GAS.submitFromDeposit, async (signer, nonce) =>
        new Contract(ajoAddress, artifacts.ajoAbi, signer).submitFromDeposit(
          encBid.handle,
          encBid.inputProof,
          ov(nonce, CANONICAL_GAS.submitFromDeposit),
        ),
      );
    }),
  );
  const submissions = (await ajo.submissionsThisRound()) as bigint;
  console.log(`[bids] submissionsThisRound=${submissions}`);
  if (submissions !== 4n) throw new Error(`expected 4 submissions, got ${submissions}`);

  // 4. Settle (deployer pays, not bot1), public decrypt, anchor proof.
  await send(judge, "settleRound", CANONICAL_GAS.settleRound, async (signer, nonce) =>
    new Contract(ajoAddress, artifacts.ajoAbi, signer).settleRound(
      ov(nonce, CANONICAL_GAS.settleRound),
    ),
  );
  const settled = (await ajo.roundSettled(0)) as boolean;
  const potHandle = assertHandle((await ajo.potFullProof(0)) as string, "potFullProof[0]");
  console.log(`[on-chain] roundSettled[0]=${settled} currentRound=${await ajo.currentRound()} potFullProof[0]=${potHandle}`);
  if (!settled) throw new Error("roundSettled[0] is false after settleRound");

  const tDec = Date.now();
  const pub = await fhe.decryptPublicBool(potHandle);
  console.log(
    `[timing] public decrypt potFullProof[0]: ${Date.now() - tDec} ms value=${pub.value} ` +
      `proofBytes=${(pub.decryptionProof.length - 2) / 2}`,
  );
  await verifyPotFullOnChain({
    ajo: {
      potFullVerified: async (r) => (await ajo.potFullVerified(r)) as boolean,
      potFullOutcome: async (r) => (await ajo.potFullOutcome(r)) as boolean,
      verifyPotFull: async (r, proof) => {
        let txHash = "";
        await queues.get(judge.name)!.enqueue("verifyPotFull", async (signer, nonce) => {
          const tx = await new Contract(ajoAddress, artifacts.ajoAbi, signer as never).verifyPotFull(
            r,
            proof.abiEncodedClearValues,
            proof.decryptionProof,
            ov(nonce, CANONICAL_GAS.verifyPotFull),
          );
          txHash = tx.hash;
          return tx;
        });
        console.log(`[tx] ${judge.name} verifyPotFull ${txHash}`);
        return { txHash };
      },
    },
    round: 0n,
    pub,
  });
  if (pub.value !== true) {
    throw new Error(
      "potFull decrypted false: canonical deposits did not cover bond+contribution " +
        "(silent-zero transfer or hook ACL failure); circle is spent, do not claim canonical compatibility",
    );
  }

  // 5. User decrypt own claimable/bond; peer handles must ACL-deny.
  await runUserDecryptChecks({
    fhe,
    ajo: {
      claimableOf: async (a: string) => (await ajo.claimableOf(a)) as string,
      bondOf: async (a: string) => (await ajo.bondOf(a)) as string,
      accruedDividendOf: async (a: string) => (await ajo.accruedDividendOf(a)) as string,
      peerBidHandle: async (a: string) =>
        (await provider.getStorage(
          ajoAddress,
          keccak256(AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [a, 13n])),
        )) as string,
    },
    ajoAddress,
    judge,
    peerAddress: bots[0].address,
    expectedJudgeClaimable: EXPECTED_JUDGE_CLAIMABLE,
    expectedJudgeBond: BOND,
  });

  // 6. Exit leg: withdraw the payout back into cUSDCMock, then the
  //    ledger claimable must re-decrypt to exactly 0.
  const encWithdraw = await fhe.encryptUint64({
    contractAddress: ajoAddress,
    userAddress: judge.address,
    value: EXPECTED_JUDGE_CLAIMABLE,
  });
  await send(judge, "withdraw 361", CANONICAL_GAS.withdraw, async (signer, nonce) =>
    new Contract(ajoAddress, artifacts.ajoAbi, signer).withdraw(
      encWithdraw.handle,
      encWithdraw.inputProof,
      ov(nonce, CANONICAL_GAS.withdraw),
    ),
  );
  const claimableAfter = await fhe.decryptUserUint64({
    signer: judge.signer,
    contractAddress: ajoAddress,
    handle: assertHandle((await ajo.claimableOf(judge.address)) as string, "judge claimableOf after withdraw"),
  });
  console.log(`[withdraw] judge claimable after withdraw=${claimableAfter}`);
  if (claimableAfter !== 0n) {
    throw new Error(`claimable after withdraw ${claimableAfter} != 0; canonical exit leg not proven`);
  }

  // Optional, non-fatal: judge cUSDCMock balance decrypt. ACL rules
  // for wrapper balances are the wrapper's, not AjoShield's, so a
  // denial here does not fail the AjoShield canonical proof above.
  try {
    const balHandle = assertHandle(
      (await cusdc.confidentialBalanceOf(judge.address)) as string,
      "judge cUSDCMock balance handle",
    );
    const bal = await fhe.decryptUserUint64({
      signer: judge.signer,
      contractAddress: CUSDC_MOCK,
      handle: balHandle,
    });
    console.log(`[canonical] judge cUSDCMock balance decrypt=${bal} (includes any pre-existing balance)`);
  } catch (err) {
    console.log(
      `[canonical] judge cUSDCMock balance decrypt unavailable (${isAclDenial(err) ? "ACL-denied" : err instanceof Error ? err.message : String(err)}); not required for the AjoShield proof`,
    );
  }

  console.log(
    `[done] CANONICAL LIVE ROUND 0 PASS factory=${factoryAddress} ajo=${ajoAddress} ` +
      `token=${CUSDC_MOCK} potFull=true claimable=${EXPECTED_JUDGE_CLAIMABLE} withdrawn=true peer=ACL-denied winner=sealed`,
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
