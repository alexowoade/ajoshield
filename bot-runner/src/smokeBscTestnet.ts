/**
 * Live BSC testnet smoke. Default: no keystores, no secrets, no tx.
 * Proves real encrypt (KMS verification is lazy, so timing covers it)
 * bound to (AjoTestToken, deployer public address). Optional:
 *  POT_HANDLE=0x...        public-decrypt a potFullProof handle
 *  JUDGE_ADDRESS=0x...     also create a live judge session (unlocks
 *                          bot1/bot2/bot3 keystores once, bots bond;
 *                          judge must still faucet/deposit/bond in UI)
 */
import { Contract } from "ethers";
import { BotTxQueue } from "./botQueue.js";
import { ZamaFheSdkAdapter, type HexBytes } from "./fheAdapter.js";
import { loadBotKeystores } from "./keystore.js";
import { AjoBotRunner, BSC_TESTNET_CHAIN_ID, durationsFromEnv, factoryAddressFromEnv, ethersConnector, loadArtifacts } from "./runner.js";
import { createBscProvider, pickRpcUrl, resolveRpcUrls } from "./rpc.js";

const TOKEN = process.env.AJO_TOKEN_ADDRESS ?? "0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B";
const DEPLOYER = "0xf7cceC9Aa2B823398Bd650c7817Fd775B4168844";

async function main(): Promise<void> {
  const rpcUrl = await pickRpcUrl(resolveRpcUrls(), { log: console.log });
  const fhe = new ZamaFheSdkAdapter({ chainId: 97, rpcUrl });
  const t0 = Date.now(); await fhe.init();
  console.log(`[timing] SDK construct only (no KMS yet): ${Date.now()-t0} ms`);
  const tEnc = Date.now();
  const enc = await fhe.encryptUint64({ contractAddress: TOKEN, userAddress: DEPLOYER, value: 450n });
  console.log(`[timing] live encryptUint64 incl KMS verify: ${Date.now()-tEnc} ms handle=${enc.handle} proofBytes=${(enc.inputProof.length-2)/2}`);
  const tWarm = Date.now();
  const enc2 = await fhe.encryptUint64({ contractAddress: TOKEN, userAddress: DEPLOYER, value: 450n });
  console.log(`[timing] second encryptUint64 (warm, KMS cached): ${Date.now()-tWarm} ms handle=${enc2.handle}`);

  if (process.env.POT_HANDLE) {
    const t = Date.now();
    const pub = await fhe.decryptPublicBool(process.env.POT_HANDLE as HexBytes);
    console.log(`[timing] decryptPublicBool: ${Date.now()-t} ms value=${pub.value}`);
  }
  const judgeAddress = process.env.JUDGE_ADDRESS;
  if (!judgeAddress) { console.log("Set JUDGE_ADDRESS=0x... for a live session (bot keystores required)."); return; }
  const provider = createBscProvider(rpcUrl);
  if ((await provider.getNetwork()).chainId !== BSC_TESTNET_CHAIN_ID) throw new Error("not chain 97");
  const artifacts = await loadArtifacts();
  const loaded = await loadBotKeystores(provider, ["bot1","bot2","bot3"], {
    keystoreDir: process.env.BOT_KEYSTORE_DIR || undefined,
    sharedPassword: process.env.BOT_SHARED_PASSWORD === "1",
  });
  const runner = new AjoBotRunner({
    bots: [BotTxQueue.fromLoadedBot(loaded[0]), BotTxQueue.fromLoadedBot(loaded[1]), BotTxQueue.fromLoadedBot(loaded[2])],
    tokenAddress: TOKEN, fhe, connector: ethersConnector(artifacts), ajoAbi: artifacts.ajoAbi, ...durationsFromEnv(), factoryAddress: factoryAddressFromEnv(), factoryAbi: artifacts.factoryAbi,
  });
  const session = await runner.createJudgeSession({ judgeAddress });
  console.log("[live session, bots bonded, judge bond pending]", session);
  const ajo = new Contract(session.ajoAddress, artifacts.ajoAbi, provider);
  console.log(`[on-chain] phase=${await ajo.phase()} currentRound=${await ajo.currentRound()}`);
}
main().then(()=>process.exit(0)).catch((e)=>{console.error(e instanceof Error?e.message:e);process.exit(1);});
