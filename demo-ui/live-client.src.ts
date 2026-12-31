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
import { AbiCoder, BrowserProvider, Contract, Interface, keccak256 } from "ethers";
import { ZamaSDK, indexedDBStorage } from "@zama-fhe/sdk";
import { bscTestnet } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { web } from "@zama-fhe/sdk/web";
import { settleIntendedRound } from "./settle-guard";

declare global { interface Window { ethereum?: unknown; __ajoEthereum?: unknown;
  __ajoEthereumLabel?: string; __ajoProviderIds?: WeakMap<object, number>;
  __ajoProviderSeq?: number; AjoLiveClient?: unknown; } }
type Eip1193 = { request: (a: { method: string; params?: unknown }) => Promise<unknown>;
  isMetaMask?: boolean; providers?: Eip1193[]; [flag: string]: unknown };
/**
 * Pick the real MetaMask provider (strict, fix v2 18 Dec). Several
 * other wallets set isMetaMask=true for compatibility, so a single
 * find() with `rdns OR name OR isMetaMask` returns whichever wallet
 * announced first, not MetaMask: requests then pend forever in a
 * wallet that never pops up. Order: provider app.js connected with,
 * rdns io.metamask, exact name MetaMask, isMetaMask with no
 * other-wallet flag, same on providers[], then window.ethereum.
 */
const OTHER_WALLET_FLAGS = ["isTrust", "isTrustWallet", "isPhantom", "isOkxWallet", "isOKExWallet",
  "isBraveWallet", "isCoinbaseWallet", "isRabby", "isTokenPocket", "isBitKeep", "isMathWallet"];
const looksOtherWallet = (p?: Eip1193 | null) => !!p && OTHER_WALLET_FLAGS.some((f) => p[f]);
const isRealMetaMask = (p?: Eip1193 | null) => !!p && !!p.isMetaMask && !looksOtherWallet(p);
/** Stable per-object id, shared with app.js via window WeakMap, so
 * page logs prove app and bundle hold the SAME provider object. */
function providerLabel(p?: Eip1193 | null): string {
  if (!p) return "no provider";
  if (!window.__ajoProviderIds) { window.__ajoProviderIds = new WeakMap(); window.__ajoProviderSeq = 0; }
  if (!window.__ajoProviderIds.has(p)) window.__ajoProviderIds.set(p, ++(window.__ajoProviderSeq as number));
  const flags = OTHER_WALLET_FLAGS.concat(["isMetaMask"]).filter((f) => p[f]).join("+") || "no-flags";
  const shared = window.__ajoEthereum === p && window.__ajoEthereumLabel
    ? `, app-selected ${window.__ajoEthereumLabel}` : "";
  return `provider #${window.__ajoProviderIds.get(p)} (${flags}${shared})`;
}
async function pickEthereum(): Promise<Eip1193 | null> {
  const shared = window.__ajoEthereum as Eip1193 | undefined;
  if (shared?.request) return shared;
  const announced: Array<{ info?: { rdns?: string; name?: string }; provider: Eip1193 }> = [];
  const onAnnounce = (e: Event) => {
    const d = (e as CustomEvent).detail;
    if (d?.provider && !announced.some((w) => w.provider === d.provider)) announced.push(d);
  };
  window.addEventListener("eip6963:announceProvider", onAnnounce);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((r) => setTimeout(r, 500));
  window.removeEventListener("eip6963:announceProvider", onAnnounce);
  const byRdns = announced.find((w) => w.info?.rdns === "io.metamask");
  const byName = announced.find((w) => /^metamask$/i.test((w.info?.name ?? "").trim()) && !looksOtherWallet(w.provider));
  const byFlag = announced.find((w) => isRealMetaMask(w.provider));
  const eth = window.ethereum as Eip1193 | undefined;
  const picked = byRdns?.provider ?? byName?.provider ?? byFlag?.provider ??
    (eth?.providers?.length ? eth.providers.find(isRealMetaMask) ?? null : eth?.request ? eth : null);
  // Bind our pick back so app.js Connect reuses THIS object instead
  // of authorizing a different wallet than the bundle signs with.
  if (picked) window.__ajoEthereum = picked;
  return picked;
}
/** Deep error code: ethers wraps provider errors (4100 hides inside). */
function deepCode(err: unknown): number | undefined {
  const e = err as { code?: number; error?: { code?: number }; info?: { error?: { code?: number } } };
  return e?.code ?? e?.error?.code ?? e?.info?.error?.code;
}
function walletError(err: unknown): Error {
  const code = deepCode(err);
  if (code === 4100) return new Error("Wallet account not authorized for this site (4100): unlock MetaMask, select the circle member account, click Connect wallet, approve, then click the step again. No transaction was sent and the circle is preserved; do not reload");
  if (code === 4001) return new Error("Wallet request rejected in MetaMask; approve it and click again");
  if (code === -32002) return new Error("A wallet request is already pending: click the MetaMask toolbar icon, approve it there, then click again");
  if (code === -32603) return new Error("Wallet internal error (eth_accounts -32603): unlock MetaMask, disable other wallet extensions or set MetaMask as default, reload, and click Connect wallet first");
  return err instanceof Error ? err : new Error(String(err));
}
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
  factoryV21: "0x8A9D00936E2a55923A3E1C1d9b77f44382B4d4BC",
  passportV21: "0x3Bc08e928fF8657b31161C1DC62B7da68677CC6f",
  acl: "0xcA2E8f1F656CD25C01F05d0b243Ab1ecd4a8ffb6",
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
  "function roundSettled(uint256 round) external view returns (bool)",
  "function submittedThisRound(address m) external view returns (bool)",
  "function submissionsThisRound() external view returns (uint256)",
  "function phase() external view returns (uint8)",
  // v2 (calls revert on a v1 deployment; every use is feature-checked
  // by try/read first and degrades with a status note, never a claim)
  "function verifyPotFull(uint256 round, bytes calldata abiEncodedClearValues, bytes calldata decryptionProof) external",
  "function potFullVerified(uint256 round) external view returns (bool)",
  "function potFullOutcome(uint256 round) external view returns (bool)",
  "function cleanStandingOf(address m) external view returns (bytes32)",
  "function grantStandingProof(address verifier) external",
  "function publishStandingToPassport(address passport) external",
  "function expireBonding() external",
  "function bondDeadline() external view returns (uint256)",
  "function roundDeadline() external view returns (uint256)",
  "function roundDuration() external view returns (uint64)",
  "function bondDuration() external view returns (uint64)",
] as const;
const FACTORY_READ_ABI = [
  "function isCircle(address ajo) external view returns (bool)",
  "function isCanonicalCircle(address ajo) external view returns (bool)",
  "function isCanonicalToken(address token_) external view returns (bool)",
];
const PASSPORT_ABI = [
  "function hasRecorded(address circle, address member) external view returns (bool)",
  "function standingOf(address circle, address member) external view returns (bytes32)",
  "function delegationExpiry(address member, address verifier) external view returns (uint64)",
];
const ACL_ABI = [
  "function delegateForUserDecryption(address delegate, address contractAddress, uint64 expirationDate) external",
  "function revokeDelegationForUserDecryption(address delegate, address contractAddress) external",
];
const CANONICAL_WRAP_ABI = [
  "function mint(address to, uint256 amount) external",
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function wrap(address to, uint256 amount) external",
];
const TOKEN_ABI = [
  "function faucetMint(address to, uint64 amount) external",
  "function confidentialTransferAndCall(address to, bytes32 encryptedAmount, bytes calldata inputProof, bytes calldata data) external returns (bytes32)",
] as const;

export class LiveBscAjoClient {
  private apiBase: string; private onStatus: (m: string) => void;
  private provider: BrowserProvider | null = null;
  private eth: Eip1193 | null = null;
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
  private async requestAccounts(eth: Eip1193): Promise<string[]> {
    // eth_requestAccounts is the call that prompts/unlocks/authorizes.
    // 30s timeout: a request pending in a wallet that never pops up
    // must fail loudly, not hang the step forever.
    const accounts = (await Promise.race([
      eth.request({ method: "eth_requestAccounts" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error(
        "No wallet response in 30s: request pending in a wallet that did not pop up. Click the MetaMask toolbar icon and approve/reject any pending request; if none, disable other wallet extensions, restart Chrome, unlock MetaMask, click Connect wallet first.")), 30000)),
    ])) as string[];
    if (!accounts?.[0]) throw new Error("Wallet returned no account; unlock MetaMask and retry");
    return accounts;
  }
  private async ensureChain(eth: Eip1193) {
    let chainId = (await Promise.race([eth.request({ method: "eth_chainId" }), new Promise((_,r)=>setTimeout(()=>r(new Error("eth_chainId timeout 10s: wallet not responding, unlock MetaMask and retry")),10000))])) as string;
    if (chainId === "0x61") return;
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] });
    } catch (switchErr) {
      if (deepCode(switchErr) !== 4902) throw switchErr;
      await eth.request({ method: "wallet_addEthereumChain", params: [{
        chainId: "0x61", chainName: "BNB Smart Chain Testnet",
        rpcUrls: ["https://data-seed-prebsc-1-s1.binance.org:8545"],
        nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
        blockExplorerUrls: ["https://testnet.bscscan.com"],
      }] });
    }
    chainId = (await Promise.race([eth.request({ method: "eth_chainId" }), new Promise((_,r)=>setTimeout(()=>r(new Error("eth_chainId timeout 10s after switch")),10000))])) as string;
    if (chainId !== "0x61") throw new Error(`Wallet is on chain ${chainId}, not BSC Testnet 97 (0x61); switch network in MetaMask and retry`);
  }
  /**
   * Re-validate authorization on EVERY step (fix 18 Dec, Step 2 4100).
   * The cached path used to return the pinned signer with no check:
   * if MetaMask was locked, the selected account changed, or site
   * permission was revoked after Step 1, eth_sendTransaction from
   * the circle member failed 4100 silently, no popup, "not
   * interacting". Now: eth_accounts fast check; if the member is
   * not authorized, eth_requestAccounts prompts, then the account
   * picker (wallet_requestPermissions) if a different account is
   * authorized. The signer NEVER silently changes: the circle
   * member is fixed on chain, so a mismatch is a clear error
   * telling the judge to switch back, circle preserved.
   */
  private async ensure(forceReauth = false) {
    const member = this.signerAddress;
    const hasMember = (a: string[]) => !!member && a.some((x) => x.toLowerCase() === member.toLowerCase());
    // Provider mismatch heal (18 Dec, faucet pending, no MetaMask
    // activity): app.js binds the provider it authorized to
    // window.__ajoEthereum. If that object is not the one this
    // client cached on an earlier step, the cached signer/SDK sign
    // through a wallet the judge never approved in the app, so
    // sends pend there invisibly. Drop the cache (member/session
    // preserved) and rebuild on the app-selected provider.
    const shared = window.__ajoEthereum as Eip1193 | undefined;
    if (shared?.request && this.eth && shared !== this.eth) {
      this.onStatus(`LIVE: wallet provider changed (${providerLabel(this.eth)} -> ${providerLabel(shared)}); rebuilding signer on the app-connected provider. Circle preserved.`);
      this.eth = null; this.provider = null; this.sdk = null;
    }
    if (!forceReauth && this.sdk && this.provider && this.eth && member) {
      try {
        const accounts = (await Promise.race([
          this.eth.request({ method: "eth_accounts" }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("eth_accounts timeout")), 5000)),
        ])) as string[];
        if (hasMember(accounts)) {
          await this.ensureChain(this.eth);
          return { sdk: this.sdk, provider: this.provider, signer: await Promise.race([this.provider.getSigner(member), new Promise((_,r)=>setTimeout(()=>r(new Error("getSigner timeout 10s")),10000))]) as never, address: member };
        }
      } catch { /* locked / revoked / hung: fall through to re-auth */ }
    }
    const eth = (shared?.request ? shared : null) ?? this.eth ?? (await pickEthereum());
    if (!eth) throw new Error("No injected wallet (MetaMask) found; install/unlock MetaMask, reload, and click Connect wallet");
    window.__ajoEthereum = eth;
    let address: string;
    try {
      this.onStatus(member
        ? `LIVE: re-authorizing wallet via ${providerLabel(eth)} — approve in MetaMask (toolbar icon if no popup), member account must stay selected…`
        : `LIVE: requesting wallet connection via ${providerLabel(eth)} — approve in MetaMask (toolbar icon if no popup)…`);
      let accounts = await this.requestAccounts(eth);
      if (member && !hasMember(accounts)) {
        // Different account authorized: open the picker so the judge
        // can select/connect the circle member account.
        try {
          await eth.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
          accounts = (await eth.request({ method: "eth_accounts" })) as string[];
        } catch { /* picker rejected/unsupported: error below names both accounts */ }
      }
      if (member && !hasMember(accounts))
        throw new Error(`MetaMask authorized ${accounts[0] ?? "no account"} but the circle member is ${member}. Switch MetaMask to the member account, click Connect wallet, then click the step again. Circle ${this.ajoAddress || "(not created yet)"} is preserved; do not reload and do not create a new circle`);
      address = member || accounts[0];
      await this.ensureChain(eth);
    } catch (err) { throw walletError(err); }
    if (this.sdk && this.provider && this.eth === eth) {
      return { sdk: this.sdk, provider: this.provider, signer: await Promise.race([this.provider.getSigner(address), new Promise((_,r)=>setTimeout(()=>r(new Error("getSigner timeout 10s")),10000))]) as never, address };
    }
    const provider = new BrowserProvider(eth as never);
    const signer = await Promise.race([provider.getSigner(address), new Promise((_,r)=>setTimeout(()=>r(new Error("getSigner timeout 10s")),10000))]) as never;
    const sdk = new ZamaSDK(createConfig({
      chains: [bscTestnet], ethereum: eth as never,
      storage: indexedDBStorage, relayers: { [bscTestnet.id]: web() },
    }));
    this.eth = eth; this.provider = provider; this.signerAddress = address; this.sdk = sdk;
    return { sdk, provider, signer, address };
  }
  /**
   * Direct eth_sendTransaction on the app-selected provider
   * (18 Dec, faucet pending with nothing in MetaMask Activity).
   * The ethers signer path first makes pre-send RPC calls through
   * the wallet (nonce, network, fee data): if the wallet's BSC
   * testnet RPC hangs, the confirmation popup is never reached
   * and the step pends invisibly. Here MetaMask fills the nonce
   * and shows the popup immediately; gas/fees are explicit.
   * One 4100 recovery: 4100 means nothing was sent, so
   * re-authorizing and retrying once cannot double-submit.
   * 120s cap: a request pending in a non-popping wallet must fail
   * loudly with the provider label, not hang the step forever.
   * If a prompt surfaces after that error, reject it before
   * retrying so the step cannot double-submit.
   */
  private async sendTx(to: string, data: string, gasLimit: bigint) {
    const attempt = async (): Promise<string> => {
      const { address } = await this.ensure();
      const eth = this.eth as Eip1193;
      this.onStatus(`LIVE: sending via ${providerLabel(eth)} from ${address} — approve in MetaMask (toolbar icon if no popup)…`);
      const hash = await Promise.race([
        eth.request({ method: "eth_sendTransaction", params: [{
          from: address, to, data,
          gas: "0x" + gasLimit.toString(16),
          maxFeePerGas: "0x" + GAS.maxFeePerGas.toString(16),
          maxPriorityFeePerGas: "0x" + GAS.maxPriorityFeePerGas.toString(16),
        }] }),
        new Promise((_, reject) => setTimeout(() => reject(new Error(
          `No wallet response in 120s via ${providerLabel(eth)}: the request is pending in a wallet that did not pop up (nothing in MetaMask Activity means this provider is not the MetaMask you opened, or a prompt is hidden). Click the MetaMask toolbar icon; reject any pending request there BEFORE retrying. If none shows, disable other wallet extensions, restart Chrome, unlock MetaMask, click Connect wallet, then retry the step. Circle preserved; do not create a new circle.`)), 120000)),
      ]) as string;
      if (!/^0x[a-fA-F0-9]{64}$/.test(hash ?? "")) throw new Error(`Wallet returned no tx hash (got ${String(hash)})`);
      return hash;
    };
    let hash: string;
    try { hash = await attempt(); }
    catch (err) {
      if (deepCode(err) !== 4100) throw walletError(err);
      this.onStatus("LIVE: wallet said account not authorized (4100, nothing sent). Re-authorizing — approve in MetaMask…");
      await this.ensure(true);
      try { hash = await attempt(); }
      catch (err2) { throw walletError(err2); }
    }
    const eth = this.eth as Eip1193;
    return { hash, wait: async () => {
      const deadline = Date.now() + 180000;
      for (;;) {
        // Per-poll timeout: a hung wallet RPC must not hang the step
        // past the deadline check (18 Dec Step 3: tx mined, client
        // timed out, retry reverted AlreadySubmitted 0x9fbfc589).
        const receipt = await Promise.race([
          eth.request({ method: "eth_getTransactionReceipt", params: [hash] }),
          new Promise((resolve) => setTimeout(() => resolve(null), 10000)),
        ]) as { status?: string; transactionHash?: string } | null;
        if (receipt) {
          if (receipt.status !== "0x1") throw new Error(`Transaction reverted on chain (tx ${hash}); check testnet.bscscan.com`);
          return { status: 1, hash };
        }
        if (Date.now() > deadline)
          throw new Error(`Tx ${hash} not mined in 180s; check it on testnet.bscscan.com before retrying the step (it may still land)`);
        await new Promise((r) => setTimeout(r, 500));
      }
    } };
  }
  /** Session snapshot for tab-scoped persistence (app.js sessionStorage). */
  snapshotSession() {
    return { ajoAddress: this.ajoAddress, tokenAddress: this.tokenAddress,
      botAddresses: this.botAddresses, sessionToken: this.sessionToken,
      signerAddress: this.signerAddress, currentRound: this.currentRound,
      depositPerBot: this.depositPerBot.toString(),
      roundDuration: this.roundDuration?.toString() ?? null,
      bondDuration: this.bondDuration?.toString() ?? null,
      bondDeadline: this.bondDeadline?.toString() ?? null,
      roundDeadline: this.roundDeadline?.toString() ?? null };
  }
  /** Restore a saved session after reload; bot API must not have restarted. */
  restoreSession(saved: Record<string, unknown>): boolean {
    const addr = (x: unknown) => typeof x === "string" && /^0x[a-fA-F0-9]{40}$/.test(x) ? x : "";
    const ajo = addr(saved.ajoAddress), signer = addr(saved.signerAddress);
    if (!ajo || !signer || typeof saved.sessionToken !== "string" || !saved.sessionToken) return false;
    this.ajoAddress = ajo; this.signerAddress = signer;
    this.tokenAddress = addr(saved.tokenAddress) || this.tokenAddress;
    this.botAddresses = Array.isArray(saved.botAddresses) ? saved.botAddresses.filter((a) => addr(a)) as string[] : [];
    this.sessionToken = saved.sessionToken;
    this.currentRound = Number.isInteger(saved.currentRound) ? saved.currentRound as number : 0;
    const big = (x: unknown) => (typeof x === "string" && /^\d+$/.test(x) ? BigInt(x) : null);
    this.depositPerBot = big(saved.depositPerBot) ?? 450n;
    this.roundDuration = big(saved.roundDuration); this.bondDuration = big(saved.bondDuration);
    this.bondDeadline = big(saved.bondDeadline); this.roundDeadline = big(saved.roundDeadline);
    return true;
  }
  private async api(path: string, body?: unknown) {
    const r = await fetch(this.apiBase + path, { method: "POST",
      headers: { "Content-Type": "application/json", ...(this.sessionToken ? { "x-session-token": this.sessionToken } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? `Bot API error (${r.status})`);
    if (r.status !== 202 || !j.jobId) return j;
    // Long FHE work runs as a server job; poll so Cloudflare proxy
    // never holds one request open long enough to 524.
    const token = j.sessionToken || this.sessionToken;
    const deadline = Date.now() + 600_000;
    while (Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 500));
      const pr = await fetch(`${this.apiBase}/api/jobs/${j.jobId}`, {
        headers: { "x-session-token": token } });
      const pj = await pr.json().catch(() => ({}));
      if (pr.status === 202 || pr.status === 502 || pr.status === 503 || pr.status === 504) continue;
      if (!pr.ok) throw new Error(pj.error ?? `Bot API error (${pr.status})`);
      return pj.result;
    }
    throw new Error("Bot API job timed out after 10 minutes; do not create a new circle, check chain first");
  }
  encWarm: Promise<unknown>|null=null;
  async createCircle() {
    const { address } = await this.ensure();
    const w=await this.ensure(); this.encWarm=w.sdk.encrypt({values:[{value:this.depositPerBot,type:"euint64"}],contractAddress:this.tokenAddress as never,userAddress:w.address as never}).catch(()=>null);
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
    const { sdk, address } = await this.ensure();
    this.onStatus("LIVE (1/2): " + FIRST_ENCRYPT_MESSAGE);
    const enc = (await this.encWarm.catch(()=>null)) as never ?? await sdk.encrypt({ values: [{ value: this.depositPerBot, type: "euint64" }], contractAddress: this.tokenAddress as never, userAddress: address as never }); this.encWarm=null;
    const calls=[
      {to:this.tokenAddress,data:new Interface(TOKEN_ABI).encodeFunctionData("faucetMint",[address,this.depositPerBot])},
      {to:this.tokenAddress,data:new Interface(TOKEN_ABI).encodeFunctionData("confidentialTransferAndCall",[this.ajoAddress,enc.encryptedValues[0],enc.inputProof,"0x"])},
      {to:this.ajoAddress,data:new Interface(AJO_ABI).encodeFunctionData("postBondFromDeposit",[])},
    ];
    const eth=this.eth as Eip1193;
    try{
      this.onStatus("LIVE (2/2): approve once in MetaMask - faucet, deposit and bond batch together...");
      const sent=await Promise.race([eth.request({method:"wallet_sendCalls",params:[{version:"2.0.0",chainId:"0x61",from:address,atomicRequired:false,calls}]}),new Promise((_,r)=>setTimeout(()=>r(new Error("batch timeout")),120000))]) as string|{id:string}; const id=typeof sent==="string"?sent:sent.id;
      const deadline=Date.now()+180000;
      for(;;){
        const st=await eth.request({method:"wallet_getCallsStatus",params:[id]}) as {status?:number;receipts?:{status?:string}[]};
        if(st?.status===200){ if(st.receipts?.some(r=>r.status!=="0x1")) throw new Error("Batch transaction reverted on chain"); break; }
        if(Date.now()>deadline) throw new Error("Batch not mined in 180s; check MetaMask activity before retrying");
        await new Promise(r=>setTimeout(r,500));
      }
    }catch(e){
      const code=(e as {code?:number})?.code;
      if(code!==-32601&&code!==4200&&code!==4001&&code!==-32602) throw e;
      this.onStatus("LIVE: wallet batch unsupported, approving faucet, deposit and bond one by one...");
      for(const c of calls) await (await this.sendTx(c.to,c.data,1_200_000n)).wait();
    }
    return { bonded: [address, ...this.botAddresses], sample: false };
  }
  /** On-chain bid state for the judge; null if the read fails/hangs. */
  private async readBidState(provider: BrowserProvider, address: string) {
    try {
      const ajo = new Contract(this.ajoAddress, AJO_ABI, provider);
      return await Promise.race([
        (async () => ({
          round: Number(await ajo.currentRound()),
          submitted: Boolean(await ajo.submittedThisRound(address)),
          submissions: Number(await ajo.submissionsThisRound()),
        }))(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 15000)),
      ]);
    } catch { return null; }
  }
  /**
   * Idempotent Step 3 (18 Dec live Round 0, circle 0x5c8a...6b72):
   * the first submitFromDeposit MINED (nonce 3, status 1) but the
   * client timed out waiting, marked nothing done, and retries
   * reverted AlreadySubmitted() 0x9fbfc589 (nonces 4 and 5) while
   * bot-bids was never triggered (submissions stayed 1/4). So:
   * check submittedThisRound BEFORE sending, and re-check after
   * any timeout/revert; if the bid is already sealed on chain,
   * skip the wallet tx entirely and just trigger bot-bids (the
   * server endpoint is idempotent per round). Clicking Step 3
   * again is then always safe and never burns gas on a duplicate.
   */
  async submitEntry(bid: number) {
    const { sdk, provider, address } = await this.ensure();
    const recover = async (handle: string) => {
      this.onStatus(`LIVE: your sealed bid is already on chain for round ${this.currentRound} (recovered, no duplicate tx). Triggering bot counter-bids…`);
      await this.api(`/api/sessions/${this.ajoAddress}/bot-bids`, { round: this.currentRound });
      return { handle, entries: 4, sampleAutoCover: false, sample: false, recovered: true };
    };
    const pre = await this.readBidState(provider, address);
    if (pre?.submitted) {
      this.currentRound = pre.round;
      return recover("already-sealed-on-chain");
    }
    if (pre && pre.round !== this.currentRound)
      throw new Error(`On-chain round is ${pre.round}, page thinks ${this.currentRound}; hard-refresh to resync from the saved session, do not create a new circle`);
    const enc = await sdk.encrypt({ values: [{ value: BigInt(bid), type: "euint64" }], contractAddress: this.ajoAddress as never, userAddress: address as never });
    try {
      await (await this.sendTx(this.ajoAddress,
        new Interface(AJO_ABI).encodeFunctionData("submitFromDeposit", [enc.encryptedValues[0], enc.inputProof]), 1_200_000n)).wait();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Timeout/revert may mean the tx landed anyway (or an earlier
      // attempt did). Poll on-chain truth before surfacing failure.
      if (/timeout|reverted|not mined|no wallet response/i.test(msg)) {
        for (let i = 0; i < 5; i++) {
          const st = await this.readBidState(provider, address);
          if (st?.submitted) { this.currentRound = st.round; return recover(enc.encryptedValues[0]); }
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      throw err;
    }
    await this.api(`/api/sessions/${this.ajoAddress}/bot-bids`, { round: this.currentRound });
    return { handle: enc.encryptedValues[0], entries: 4, sampleAutoCover: false, sample: false, recovered: false };
  }
  /**
   * Idempotent Step 4: pin the round this page means to settle and
   * check public roundSettled(round) first (settle-guard.ts). A
   * duplicate click / reload after the tx landed skips /settle and
   * goes straight to the potFull proof and payout; it can never
   * settle the next round. Only potFull is decrypted, never a bid
   * or the winner.
   */
  async settleRound() {
    const { sdk, provider } = await this.ensure();
    const round = this.currentRound;
    const ajo = new Contract(this.ajoAddress, AJO_ABI, provider);
    const read = async <T>(fn: () => Promise<T>): Promise<T | null> => {
      try {
        return await Promise.race([fn(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 15000))]);
      } catch { return null; }
    };
    const settled = await settleIntendedRound(round, {
      readRoundSettled: (r) => read(async () => Boolean(await ajo.roundSettled(r))),
      readCurrentRound: () => read(async () => Number(await ajo.currentRound())),
      callSettle: (r) => this.api(`/api/sessions/${this.ajoAddress}/settle`, { round: r }),
      onStatus: (m) => this.onStatus(m),
    });
    const potHandle = (await ajo.potFullProof(round)) as string;
    const pub = await sdk.decryption.decryptPublicValues([potHandle as never]);
    const potFull = parseClearBool(clearValueFor(pub.clearValues as Record<string, unknown>, potHandle));
    // Settle already landed on-chain: advance the round BEFORE the
    // optional verify tx, so a verify failure can never desync us.
    this.currentRound = Number(await ajo.currentRound());
    if (typeof settled.roundDeadline === "string" && /^\d+$/.test(settled.roundDeadline))
      this.roundDeadline = BigInt(settled.roundDeadline);
    // v2: anchor the decryption on-chain. Idempotent (already-verified
    // sends no tx); a v1 deployment reverts the read and we say so.
    let potFullVerified: boolean | null = null;
    let verifyTxHash: string | null = null;
    let verifyError: string | null = null;
    try {
      potFullVerified = (await ajo.potFullVerified(round)) as boolean;
      if (!potFullVerified) {
        const tx = await this.sendTx(this.ajoAddress,
          new Interface(AJO_ABI).encodeFunctionData("verifyPotFull", [
            round,
            assertHexBytes(pub.abiEncodedClearValues, "abiEncodedClearValues"),
            assertHexBytes(pub.decryptionProof, "decryptionProof"),
          ]), GAS_LIMITS.verifyPotFull);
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
    return { roundSettled: true, potFull, potHandle, round,
      alreadySettled: settled.alreadySettled, settleRecovered: settled.recovered,
      proofBytes: (pub.decryptionProof.length - 2) / 2,
      settleTxHash: settled.settleTxHash,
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
    await this.ensure();
    const tx = await this.sendTx(this.ajoAddress,
      new Interface(AJO_ABI).encodeFunctionData("expireBonding", []), GAS_LIMITS.expireBonding);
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
    const { provider } = await this.ensure();
    const ajoRead = new Contract(this.ajoAddress, AJO_ABI, provider);
    const phase = Number(await ajoRead.phase());
    if (phase !== 3)
      throw new Error(`standing proof can only be granted after the cycle completes (phase=${phase})`);
    this.onStatus("LIVE: granting PERMANENT cleanStanding read (one bit, irrevocable)…");
    const tx = await this.sendTx(this.ajoAddress,
      new Interface(AJO_ABI).encodeFunctionData("grantStandingProof", [verifier]), GAS_LIMITS.grantStandingProof);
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
  async runXrayAttack(kind: "peer-bid" | "own-bid" | "peer-claimable" | "verify-pot") {
    if (kind === "peer-bid") return { kind, ...(await this.tryPeerDecrypt(0)) };
    const { sdk, provider, address } = await this.ensure();
    const ajo = new Contract(this.ajoAddress, AJO_ABI, provider);
    if (kind === "own-bid" || kind === "peer-claimable") {
      const handle = kind === "own-bid"
        ? await provider.getStorage(this.ajoAddress, keccak256(AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [address, 13n])))
        : ((await ajo.claimableOf(this.botAddresses[0])) as string);
      try {
        await sdk.decryption.decryptValues([{ encryptedValue: handle as never, contractAddress: this.ajoAddress as never }]);
        return { kind, handle, error: `UNEXPECTED: ${kind} decrypted` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const acl = !/timeout|network|fetch/i.test(msg) && /notentitled|acl|permission|unauthor|forbidden|not allowed/i.test(msg);
        const label = kind === "own-bid" ? "coercion-resistant zero-ACL bid" : "sealed peer payout";
        return { kind, handle, error: acl ? `ACL DENIED (${label}): ${msg}` : `Inconclusive: ${msg}` };
      }
    }
    const [verified, outcome, handle] = await Promise.all([
      ajo.potFullVerified(0) as Promise<boolean>,
      ajo.potFullOutcome(0) as Promise<boolean>,
      ajo.potFullProof(0) as Promise<string>,
    ]);
    let isCanonical = false;
    try { isCanonical = Boolean(await new Contract(BSC97_CANONICAL.factoryV21, FACTORY_READ_ABI, provider).isCanonicalCircle(this.ajoAddress)); } catch {}
    return { kind, handle, verified, outcome, isCanonical, error: `ON-CHAIN VERIFIED: potFullVerified[0]=${verified}, outcome=${outcome}, isCanonicalCircle=${isCanonical}` };
  }
  async publishAndDelegatePassport(verifier: string, ttlHours = 24) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(verifier) || /^0x0{40}$/.test(verifier)) throw new Error("verifier must be a non-zero address");
    const { provider, address } = await this.ensure();
    const passportAddr = BSC97_CANONICAL.passportV21;
    const recorded = Boolean(await new Contract(passportAddr, PASSPORT_ABI, provider).hasRecorded(this.ajoAddress, address));
    let publishTx = "";
    if (!recorded) {
      const phase = Number(await new Contract(this.ajoAddress, AJO_ABI, provider).phase());
      if (phase !== 3) throw new Error(`Cycle must reach Phase.Complete (3) before publishing cleanStanding (currently ${phase})`);
      const ptx = await this.sendTx(this.ajoAddress, new Interface(AJO_ABI).encodeFunctionData("publishStandingToPassport", [passportAddr]), 450_000n);
      await ptx.wait(); publishTx = ptx.hash;
    }
    const expiry = BigInt(Math.floor(Date.now() / 1000) + Math.max(1, ttlHours) * 3600);
    const dtx = await this.sendTx(BSC97_CANONICAL.acl, new Interface(ACL_ABI).encodeFunctionData("delegateForUserDecryption", [verifier, passportAddr, expiry]), 300_000n);
    await dtx.wait();
    return { passport: passportAddr, verifier, expiry: Number(expiry), publishTx, delegateTx: dtx.hash };
  }
  async revokePassportDelegation(verifier: string) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(verifier) || /^0x0{40}$/.test(verifier)) throw new Error("verifier must be a non-zero address");
    await this.ensure();
    const rtx = await this.sendTx(BSC97_CANONICAL.acl, new Interface(ACL_ABI).encodeFunctionData("revokeDelegationForUserDecryption", [verifier, BSC97_CANONICAL.passportV21]), 250_000n);
    await rtx.wait();
    return { revoked: true, verifier, txHash: rtx.hash };
  }
  async shieldCanonicalUsdc(amount: number) {
    const qty = BigInt(Math.max(1, Math.floor(amount)));
    const { address } = await this.ensure();
    const iface = new Interface(CANONICAL_WRAP_ABI);
    const mintTx = await this.sendTx(BSC97_CANONICAL.USDCMock, iface.encodeFunctionData("mint", [address, qty]), 200_000n); await mintTx.wait();
    const appTx = await this.sendTx(BSC97_CANONICAL.USDCMock, iface.encodeFunctionData("approve", [BSC97_CANONICAL.cUSDCMock, qty]), 150_000n); await appTx.wait();
    const wrapTx = await this.sendTx(BSC97_CANONICAL.cUSDCMock, iface.encodeFunctionData("wrap", [address, qty]), 650_000n); await wrapTx.wait();
    return { amount: Number(qty), mintTx: mintTx.hash, approveTx: appTx.hash, wrapTx: wrapTx.hash };
  }
}
export async function createLiveClient(apiBase: string, opts?: { tokenMode?: TokenMode }) {
  const c = new LiveBscAjoClient({ apiBase, tokenMode: opts?.tokenMode });
  return c;
}
window.AjoLiveClient = { LiveBscAjoClient, createLiveClient, FIRST_ENCRYPT_MESSAGE, BSC97_CANONICAL };
