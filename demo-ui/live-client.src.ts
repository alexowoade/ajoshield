/**
 * Browser LiveBscAjoClient (bundle: npm run build:live, esbuild IIFE ->
 * live-sdk.bundle.js, lazy-loaded by app.js only in Live mode).
 * Corrections vs pasted plan (17 Dec): session token header on
 * bot-bids/settle (server 403s without), BSC gas overrides (tip floor),
 * member order [judge, bot1..3] as on chain, round increment after
 * settle, strict ACL-denial classification, ethers createConfig takes
 * { ethereum } OR { signer } (provider+signer together is invalid).
 * NOT load-tested in a real browser yet: WASM/worker + COOP/COEP on
 * Cloudflare Pages still to verify before calling Live mode proven.
 */
import { AbiCoder, BrowserProvider, Contract, keccak256 } from "ethers";
import { ZamaSDK, indexedDBStorage } from "@zama-fhe/sdk";
import { bscTestnet } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { web } from "@zama-fhe/sdk/web";

declare global { interface Window { ethereum?: unknown; AjoLiveClient?: unknown; } }
export const FIRST_ENCRYPT_MESSAGE =
  "First encryption verifies Zama KMS keys (~30-60s); subsequent bids are fast";
const GAS = { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
const AJO_ABI = [
  "function postBondFromDeposit() external",
  "function submitFromDeposit(bytes32 encryptedBid, bytes calldata bidProof) external",
  "function potFullProof(uint256 round) external view returns (bytes32)",
  "function claimableOf(address m) external view returns (bytes32)",
  "function currentRound() external view returns (uint256)",
] as const;
const TOKEN_ABI = [
  "function faucetMint(address to, uint64 amount) external",
  "function confidentialTransferAndCall(address to, bytes32 encryptedAmount, bytes calldata inputProof, bytes calldata data) external returns (bytes32)",
] as const;

export class LiveBscAjoClient {
  private apiBase: string; private onStatus: (m: string) => void;
  private provider: BrowserProvider | null = null;
  private signerAddress = ""; private sdk: ZamaSDK | null = null;
  private sessionToken = "";
  ajoAddress = ""; tokenAddress = ""; botAddresses: string[] = [];
  depositPerBot = 450n; currentRound = 0;
  constructor(opts: { apiBase: string; onStatus?: (m: string) => void }) {
    this.apiBase = opts.apiBase.replace(/\/+$/, "");
    this.onStatus = opts.onStatus ?? (() => {});
  }
  private async ensure() {
    if (this.sdk && this.provider) return { sdk: this.sdk, provider: this.provider, signer: await this.provider.getSigner(), address: this.signerAddress };
    if (!window.ethereum) throw new Error("No injected wallet (MetaMask) found");
    const provider = new BrowserProvider(window.ethereum as never);
    const signer = await provider.getSigner();
    const address = await signer.getAddress();
    const net = await provider.getNetwork();
    if (net.chainId !== 97n) throw new Error(`Switch wallet to BSC Testnet (97); connected to ${net.chainId}`);
    const sdk = new ZamaSDK(createConfig({
      chains: [bscTestnet], ethereum: window.ethereum as never,
      storage: indexedDBStorage, relayers: { [bscTestnet.id]: web() },
    }));
    this.provider = provider; this.signerAddress = address; this.sdk = sdk;
    return { sdk, provider, signer, address };
  }
  private async api(path: string, body?: unknown) {
    const r = await fetch(this.apiBase + path, { method: "POST",
      headers: { "Content-Type": "application/json", ...(this.sessionToken ? { "x-session-token": this.sessionToken } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? `Bot API error (${r.status})`);
    return j;
  }
  async createCircle() {
    const { address } = await this.ensure();
    this.onStatus("LIVE: deploying fresh AjoShield and bonding 3 bots on BSC Testnet (~50s)…");
    const s = await this.api("/api/sessions", { judgeAddress: address });
    if (!s.sessionToken) throw new Error("Bot API returned no session token (deduplicated session? wait and retry)");
    this.sessionToken = s.sessionToken;
    this.ajoAddress = s.ajoAddress; this.tokenAddress = s.tokenAddress;
    this.botAddresses = s.botAddresses; this.depositPerBot = BigInt(s.depositPerBot || "450");
    this.currentRound = 0;
    return { members: [address, ...this.botAddresses], ajoAddress: this.ajoAddress, sample: false };
  }
  async faucetBond() {
    const { sdk, signer, address } = await this.ensure();
    const token = new Contract(this.tokenAddress, TOKEN_ABI, signer);
    const ajo = new Contract(this.ajoAddress, AJO_ABI, signer);
    this.onStatus("LIVE (1/4): faucetMint…");
    await (await token.faucetMint(address, this.depositPerBot, { ...GAS, gasLimit: 400_000n })).wait();
    this.onStatus("LIVE (2/4): " + FIRST_ENCRYPT_MESSAGE);
    const enc = await sdk.encrypt({ values: [{ value: this.depositPerBot, type: "euint64" }], contractAddress: this.tokenAddress as never, userAddress: address as never });
    this.onStatus("LIVE (3/4): confidentialTransferAndCall deposit…");
    await (await token.confidentialTransferAndCall(this.ajoAddress, enc.encryptedValues[0], enc.inputProof, "0x", { ...GAS, gasLimit: 1_200_000n })).wait();
    this.onStatus("LIVE (4/4): postBondFromDeposit…");
    await (await ajo.postBondFromDeposit({ ...GAS, gasLimit: 800_000n })).wait();
    return { bonded: [address, ...this.botAddresses], sample: false };
  }
  async submitEntry(bid: number) {
    const { sdk, signer, address } = await this.ensure();
    const ajo = new Contract(this.ajoAddress, AJO_ABI, signer);
    const enc = await sdk.encrypt({ values: [{ value: BigInt(bid), type: "euint64" }], contractAddress: this.ajoAddress as never, userAddress: address as never });
    await (await ajo.submitFromDeposit(enc.encryptedValues[0], enc.inputProof, { ...GAS, gasLimit: 1_200_000n })).wait();
    await this.api(`/api/sessions/${this.ajoAddress}/bot-bids`, { round: this.currentRound });
    return { handle: enc.encryptedValues[0], entries: 4, sampleAutoCover: false, sample: false };
  }
  async settleRound() {
    const { sdk, provider } = await this.ensure();
    const round = this.currentRound;
    await this.api(`/api/sessions/${this.ajoAddress}/settle`);
    const ajo = new Contract(this.ajoAddress, AJO_ABI, provider);
    const potHandle = (await ajo.potFullProof(round)) as string;
    const pub = await sdk.decryption.decryptPublicValues([potHandle as never]);
    this.currentRound = Number(await ajo.currentRound());
    return { roundSettled: true, potFull: Boolean(pub.clearValues[potHandle as never]),
      potHandle, proofBytes: (pub.decryptionProof.length - 2) / 2, sample: false };
  }
  async decryptOwn() {
    const { sdk, provider, address } = await this.ensure();
    const ajo = new Contract(this.ajoAddress, AJO_ABI, provider);
    const handle = (await ajo.claimableOf(address)) as string;
    const values = await sdk.decryption.decryptValues([{ encryptedValue: handle as never, contractAddress: this.ajoAddress as never }]);
    return { claimable: Number(values[handle as never] ?? 0n), handle, sample: false };
  }
  async tryPeerDecrypt(peerIndex: number) {
    const { sdk, provider } = await this.ensure();
    const peer = this.botAddresses[peerIndex];
    const slot = keccak256(AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [peer, 13n]));
    const handle = await provider.getStorage(this.ajoAddress, slot);
    try {
      await sdk.decryption.decryptValues([{ encryptedValue: handle as never, contractAddress: this.ajoAddress as never }]);
      return { handle, error: "UNEXPECTED: handle decrypted" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const acl = !/timeout|network|fetch/i.test(msg) && /notentitled|acl|permission|unauthor|forbidden|not allowed/i.test(msg);
      return { handle, error: acl ? `ACL DENIED (live KMS): ${msg}` : `Inconclusive (not ACL): ${msg}` };
    }
  }
}
export async function createLiveClient(apiBase: string) {
  const c = new LiveBscAjoClient({ apiBase });
  return c;
}
window.AjoLiveClient = { LiveBscAjoClient, createLiveClient, FIRST_ENCRYPT_MESSAGE };
