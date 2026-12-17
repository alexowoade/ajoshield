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
 * v2: after settle, the public potFull decryption is anchored on-chain
 * via verifyPotFull (skipped with a status note on a v1 deployment);
 * cleanStanding decrypt + grantStandingProof (permanent, one bit);
 * deadlines surfaced from the session API / chain.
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
const GAS_LIMITS = { verifyPotFull: 1_500_000n, grantStandingProof: 600_000n, expireBonding: 800_000n };
/**
 * Canonical Zama BSC testnet (chain 97) addresses, read-only verified
 * 17 Dec 2026. WARNING: the lookalike cUSDCMock address circulating
 * in pasted plans is SEPOLIA, has zero code on BSC 97, and must
 * never be used here (see spec for the exact rejected address).
 */
export const BSC97_CANONICAL = {
  registry: "0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43",
  cUSDCMock: "0xbD875FBC6048461f703691793049Da082CeF9e78",
  USDCMock: "0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc",
} as const;
/**
 * Optional token mode. "ajoTestToken" (default) is the proven faucet
 * path. "cUSDCMock" names the canonical token above but is UNPROVEN
 * live: no wrap/deposit/withdraw flow is wired or claimed here, and
 * the bot API decides the session token, so selecting this mode only
 * asserts the session really uses the canonical address and otherwise
 * fails closed instead of faucetMint-ing a token with no faucet.
 */
export type TokenMode = "ajoTestToken" | "cUSDCMock";
/** Strict clear-bool parse: Boolean("false") is true, never use it. */
export function parseClearBool(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (raw === 1n || raw === 1 || raw === "1" || raw === "true") return true;
  if (raw === 0n || raw === 0 || raw === "0" || raw === "false") return false;
  throw new Error(`clear value is not a bool: ${String(raw)}`);
}
function clearValueFor(values: Record<string, unknown>, handle: string): unknown {
  if (values[handle] !== undefined) return values[handle];
  const lower = handle.toLowerCase();
  for (const k of Object.keys(values)) if (k.toLowerCase() === lower) return values[k];
  return undefined;
}
function assertHexBytes(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(raw))
    throw new Error(`${label} must be non-empty even-length hex bytes`);
  return raw;
}
const AJO_ABI = [
  "function postBondFromDeposit() external",
  "function submitFromDeposit(bytes32 encryptedBid, bytes calldata bidProof) external",
  "function potFullProof(uint256 round) external view returns (bytes32)",
  "function claimableOf(address m) external view returns (bytes32)",
  "function currentRound() external view returns (uint256)",
  "function phase() external view returns (uint8)",
  // v2 (calls revert on a v1 deployment; every use is feature-checked
  // by try/read first and degrades with a status note, never a claim)
  "function verifyPotFull(uint256 round, bytes calldata abiEncodedClearValues, bytes calldata decryptionProof) external",
  "function potFullVerified(uint256 round) external view returns (bool)",
  "function potFullOutcome(uint256 round) external view returns (bool)",
  "function cleanStandingOf(address m) external view returns (bytes32)",
  "function grantStandingProof(address verifier) external",
  "function expireBonding() external",
  "function bondDeadline() external view returns (uint256)",
  "function roundDeadline() external view returns (uint256)",
  "function roundDuration() external view returns (uint64)",
  "function bondDuration() external view returns (uint64)",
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
  roundDuration: bigint | null = null; bondDuration: bigint | null = null;
  bondDeadline: bigint | null = null; roundDeadline: bigint | null = null;
  private tokenMode: TokenMode;
  constructor(opts: { apiBase: string; onStatus?: (m: string) => void; tokenMode?: TokenMode }) {
    this.apiBase = opts.apiBase.replace(/\/+$/, "");
    this.onStatus = opts.onStatus ?? (() => {});
    this.tokenMode = opts.tokenMode ?? "ajoTestToken";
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
    if (this.tokenMode === "cUSDCMock" &&
        this.tokenAddress.toLowerCase() !== BSC97_CANONICAL.cUSDCMock.toLowerCase())
      throw new Error(
        `cUSDCMock mode selected but bot API session token is ${this.tokenAddress}, not canonical BSC97 ${BSC97_CANONICAL.cUSDCMock}; canonical mode is unproven and not wired on the server`,
      );
    this.botAddresses = s.botAddresses; this.depositPerBot = BigInt(s.depositPerBot || "450");
    this.currentRound = 0;
    const big = (x: unknown) => (typeof x === "string" && /^\d+$/.test(x) ? BigInt(x) : null);
    this.roundDuration = big(s.roundDuration); this.bondDuration = big(s.bondDuration);
    this.bondDeadline = big(s.bondDeadline); this.roundDeadline = big(s.roundDeadline);
    return { members: [address, ...this.botAddresses], ajoAddress: this.ajoAddress, sample: false,
      roundDuration: this.roundDuration, bondDuration: this.bondDuration,
      bondDeadline: this.bondDeadline, roundDeadline: this.roundDeadline };
  }
  async faucetBond() {
    if (this.tokenMode === "cUSDCMock")
      throw new Error("cUSDCMock faucet/wrap flow is unproven and not wired; use the AjoTestToken faucet path");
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
    const { sdk, provider, signer } = await this.ensure();
    const round = this.currentRound;
    const settled = await this.api(`/api/sessions/${this.ajoAddress}/settle`);
    const ajo = new Contract(this.ajoAddress, AJO_ABI, provider);
    const potHandle = (await ajo.potFullProof(round)) as string;
    const pub = await sdk.decryption.decryptPublicValues([potHandle as never]);
    const potFull = parseClearBool(clearValueFor(pub.clearValues as Record<string, unknown>, potHandle));
    // Settle already landed on-chain: advance the round BEFORE the
    // optional verify tx, so a verify failure can never desync us.
    this.currentRound = Number(await ajo.currentRound());
    if (typeof settled?.roundDeadline === "string" && /^\d+$/.test(settled.roundDeadline))
      this.roundDeadline = BigInt(settled.roundDeadline);
    // v2: anchor the decryption on-chain. Idempotent (already-verified
    // sends no tx); a v1 deployment reverts the read and we say so.
    let potFullVerified: boolean | null = null;
    let verifyTxHash: string | null = null;
    let verifyError: string | null = null;
    try {
      potFullVerified = (await ajo.potFullVerified(round)) as boolean;
      if (!potFullVerified) {
        const ajoWrite = new Contract(this.ajoAddress, AJO_ABI, signer);
        const tx = await ajoWrite.verifyPotFull(
          round,
          assertHexBytes(pub.abiEncodedClearValues, "abiEncodedClearValues"),
          assertHexBytes(pub.decryptionProof, "decryptionProof"),
          { ...GAS, gasLimit: GAS_LIMITS.verifyPotFull },
        );
        const receipt = await tx.wait();
        if (!receipt || receipt.status !== 1) throw new Error(`verifyPotFull reverted (tx ${tx.hash})`);
        verifyTxHash = tx.hash;
        const outcome = (await ajo.potFullOutcome(round)) as boolean;
        if (outcome !== potFull)
          throw new Error(`verifyPotFull outcome ${outcome} != public decrypt ${potFull}`);
        potFullVerified = true;
        this.onStatus(`LIVE: potFull verified on-chain (tx ${tx.hash})`);
      }
    } catch (err) {
      verifyError = err instanceof Error ? err.message : String(err);
      potFullVerified = potFullVerified === true ? true : null;
      this.onStatus(`LIVE: potFull=${potFull} decrypted; on-chain verify unavailable/failed: ${verifyError}`);
    }
    return { roundSettled: true, potFull, potHandle,
      proofBytes: (pub.decryptionProof.length - 2) / 2,
      settleTxHash: settled?.settleTxHash ?? null,
      potFullVerified, verifyTxHash, verifyError, sample: false };
  }
  /** On-chain deadlines/durations; nulls on a v1 deployment. */
  async deadlines() {
    const { provider } = await this.ensure();
    const ajo = new Contract(this.ajoAddress, AJO_ABI, provider);
    try {
      this.bondDeadline = (await ajo.bondDeadline()) as bigint;
      this.roundDeadline = (await ajo.roundDeadline()) as bigint;
      this.roundDuration = (await ajo.roundDuration()) as bigint;
      this.bondDuration = (await ajo.bondDuration()) as bigint;
    } catch { /* v1 ABI: keep session-API values (possibly null) */ }
    return { bondDeadline: this.bondDeadline, roundDeadline: this.roundDeadline,
      roundDuration: this.roundDuration, bondDuration: this.bondDuration, sample: false };
  }
  /** v2: anyone may expire a stalled bonding phase after bondDeadline. */
  async expireBonding() {
    const { signer } = await this.ensure();
    const ajo = new Contract(this.ajoAddress, AJO_ABI, signer);
    const tx = await ajo.expireBonding({ ...GAS, gasLimit: GAS_LIMITS.expireBonding });
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`expireBonding reverted (tx ${tx.hash})`);
    return { expired: true, txHash: tx.hash, sample: false };
  }
  /**
   * v2 cleanStanding self-decrypt: one bit (zero-default history or
   * not), only after the cycle Completes. Bids, shortfalls, payout
   * round and dividend stay sealed.
   */
  async decryptCleanStanding() {
    const { sdk, provider, address } = await this.ensure();
    const ajo = new Contract(this.ajoAddress, AJO_ABI, provider);
    const phase = Number(await ajo.phase());
    if (phase !== 3)
      throw new Error(`cleanStanding is only decryptable after the cycle completes (phase=${phase})`);
    const handle = (await ajo.cleanStandingOf(address)) as string;
    if (/^0x0{64}$/.test(handle)) throw new Error("cleanStanding handle is zero (not computed)");
    const values = await sdk.decryption.decryptValues([{ encryptedValue: handle as never, contractAddress: this.ajoAddress as never }]);
    return { cleanStanding: parseClearBool(clearValueFor(values as Record<string, unknown>, handle)), handle, sample: false };
  }
  /**
   * v2: grant a verifier PERMANENT read of your cleanStanding boolean.
   * Irrevocable in this ACL model; reveals exactly one bit, forever.
   */
  async grantStandingProof(verifier: string) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(verifier) || /^0x0{40}$/.test(verifier))
      throw new Error("verifier must be a non-zero address");
    const { provider, signer } = await this.ensure();
    const ajoRead = new Contract(this.ajoAddress, AJO_ABI, provider);
    const phase = Number(await ajoRead.phase());
    if (phase !== 3)
      throw new Error(`standing proof can only be granted after the cycle completes (phase=${phase})`);
    this.onStatus("LIVE: granting PERMANENT cleanStanding read (one bit, irrevocable)…");
    const ajo = new Contract(this.ajoAddress, AJO_ABI, signer);
    const tx = await ajo.grantStandingProof(verifier, { ...GAS, gasLimit: GAS_LIMITS.grantStandingProof });
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`grantStandingProof reverted (tx ${tx.hash})`);
    return { granted: true, verifier, txHash: tx.hash, permanent: true, sample: false };
  }
  async decryptOwn() {
    const { sdk, provider, address } = await this.ensure();
    const ajo = new Contract(this.ajoAddress, AJO_ABI, provider);
    const handle = (await ajo.claimableOf(address)) as string;
    const values = await sdk.decryption.decryptValues([{ encryptedValue: handle as never, contractAddress: this.ajoAddress as never }]);
    const raw = clearValueFor(values as Record<string, unknown>, handle);
    if (raw === undefined) throw new Error("user decryption returned no clear value");
    const claimable = BigInt(raw as never);
    if (claimable > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`claimable ${claimable} exceeds safe display range`);
    return { claimable: Number(claimable), handle, sample: false };
  }
  async tryPeerDecrypt(peerIndex: number) {
    const { sdk, provider } = await this.ensure();
    const peer = this.botAddresses[peerIndex];
    // Slot 13 = _roundBid mapping. v2 state is append-only after the
    // v1 layout (contract comment freezes it), so the slot is stable.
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
export async function createLiveClient(apiBase: string, opts?: { tokenMode?: TokenMode }) {
  const c = new LiveBscAjoClient({ apiBase, tokenMode: opts?.tokenMode });
  return c;
}
window.AjoLiveClient = { LiveBscAjoClient, createLiveClient, FIRST_ENCRYPT_MESSAGE, BSC97_CANONICAL };
