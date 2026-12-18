/**
 * Resume ONLY the withdraw leg of the 18 Dec 2026 canonical smoke.
 * Circle 0x0AB70a0E792F8Eda077B2515EC79FB3610cDa84c settled Round 0,
 * potFull=true verified on chain, judge claimable decrypted 361, then
 * withdraw(361) timed out at deployer nonce 55. Verified after: nonce
 * still 55 (latest=pending) and claimable handle unchanged, so the
 * withdraw never landed. This script re-checks all of that, decrypts
 * claimable first (361 = send withdraw once; 0 = already done, send
 * nothing), then re-decrypts to 0. It never creates a circle.
 */
import { Contract, formatEther } from "ethers";
import { fileURLToPath } from "node:url";
import { BotTxQueue } from "./botQueue.js";
import { ZamaFheSdkAdapter, assertHandle } from "./fheAdapter.js";
import { loadKeystores, type LoadedBot } from "./keystore.js";
import { BSC_TESTNET_CHAIN_ID, BSC_TESTNET_GAS, loadArtifacts } from "./runner.js";
import { createBscProvider, pickRpcUrl, resolveRpcUrls, retryRead } from "./rpc.js";
import { CUSDC_MOCK, CANONICAL_GAS, EXPECTED_JUDGE_CLAIMABLE } from "./liveCanonicalSmoke.js";

export const RESUME_CIRCLE = "0x0AB70a0E792F8Eda077B2515EC79FB3610cDa84c";
export const RESUME_FACTORY = "0x24098cA238b85DE74c96a05729DF6d26b76140C0";
export const RESUME_JUDGE = "0xf7cceC9Aa2B823398Bd650c7817Fd775B4168844";
const FACTORY_ABI = ["function isCircle(address) view returns (bool)"] as const;

async function main(): Promise<void> {
  const rpcUrl = await pickRpcUrl(resolveRpcUrls(), { log: console.log });
  const provider = createBscProvider(rpcUrl);
  if ((await provider.getNetwork()).chainId !== BSC_TESTNET_CHAIN_ID) throw new Error("Expected BSC testnet (97)");
  const artifacts = await loadArtifacts();
  const ajo = new Contract(RESUME_CIRCLE, artifacts.ajoAbi, provider);
  const factory = new Contract(RESUME_FACTORY, FACTORY_ABI, provider);
  const [isCircle, token, settled, verified, outcome, nonce, bal] = await Promise.all([
    retryRead("isCircle", () => factory.isCircle(RESUME_CIRCLE) as Promise<boolean>),
    retryRead("token", () => ajo.token() as Promise<string>),
    retryRead("roundSettled", () => ajo.roundSettled(0) as Promise<boolean>),
    retryRead("potFullVerified", () => ajo.potFullVerified(0) as Promise<boolean>),
    retryRead("potFullOutcome", () => ajo.potFullOutcome(0) as Promise<boolean>),
    retryRead("nonce", () => provider.getTransactionCount(RESUME_JUDGE, "pending")),
    retryRead("balance", () => provider.getBalance(RESUME_JUDGE)),
  ]);
  console.log(`[resume] circle=${RESUME_CIRCLE} isCircle=${isCircle} token=${token} settled=${settled} potFullVerified=${verified} outcome=${outcome} judgeNonce=${nonce} balance=${formatEther(bal)} tBNB`);
  if (!isCircle || token.toLowerCase() !== CUSDC_MOCK.toLowerCase() || !settled || !verified || !outcome) {
    throw new Error("circle state does not match the settled canonical Round 0; stopping, nothing sent");
  }
  const [judge] = await loadKeystores(provider, ["ajoshield_deployer"]);
  if (judge.address.toLowerCase() !== RESUME_JUDGE.toLowerCase()) throw new Error(`keystore address ${judge.address} != judge ${RESUME_JUDGE}`);
  const fhe = new ZamaFheSdkAdapter({ chainId: 97, rpcUrl });
  await fhe.init();
  const claimable = await fhe.decryptUserUint64({
    signer: judge.signer, contractAddress: RESUME_CIRCLE,
    handle: assertHandle((await ajo.claimableOf(judge.address)) as string, "claimableOf"),
  });
  console.log(`[resume] claimable before=${claimable}`);
  if (claimable === 0n) {
    console.log(`[done] CANONICAL LIVE ROUND 0 PASS factory=${RESUME_FACTORY} ajo=${RESUME_CIRCLE} token=${CUSDC_MOCK} potFull=true claimable=361 withdrawn=true (already) peer=ACL-denied winner=sealed`);
    return;
  }
  if (claimable !== EXPECTED_JUDGE_CLAIMABLE) throw new Error(`claimable ${claimable} != 361; stopping, nothing sent`);
  const enc = await fhe.encryptUint64({ contractAddress: RESUME_CIRCLE, userAddress: judge.address, value: EXPECTED_JUDGE_CLAIMABLE });
  const queue = BotTxQueue.fromLoadedBot(judge);
  let hash = "";
  await queue.enqueue("withdraw 361 resume", async (signer, n) => {
    const tx = await new Contract(RESUME_CIRCLE, artifacts.ajoAbi, signer as LoadedBot["signer"]).withdraw(
      enc.handle, enc.inputProof, { nonce: n, ...BSC_TESTNET_GAS, gasLimit: CANONICAL_GAS.withdraw });
    hash = tx.hash; console.log(`[tx] withdraw 361 resume ${hash} nonce=${n}`);
    return tx;
  });
  const after = await fhe.decryptUserUint64({
    signer: judge.signer, contractAddress: RESUME_CIRCLE,
    handle: assertHandle((await ajo.claimableOf(judge.address)) as string, "claimableOf after"),
  });
  console.log(`[withdraw] judge claimable after withdraw=${after} tx=${hash}`);
  if (after !== 0n) throw new Error(`claimable after withdraw ${after} != 0`);
  console.log(`[done] CANONICAL LIVE ROUND 0 PASS factory=${RESUME_FACTORY} ajo=${RESUME_CIRCLE} token=${CUSDC_MOCK} potFull=true claimable=361 withdrawn=true peer=ACL-denied winner=sealed`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(() => process.exit(0)).catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
