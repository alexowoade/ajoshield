/**
 * FHE encryption adapter slot.
 *
 * Every @zama-fhe/sdk detail is isolated behind this interface.
 * Verified 17 Dec 2026 against @zama-fhe/sdk 3.9.2 types: the ethers
 * createConfig requires a signer or EIP-1193 provider, so this adapter
 * uses the generic createConfig (signer optional) with an EthersProvider
 * for reads. Encryption and public decryption need no signer; user
 * decryption (decryptValues) DOES need the member's own signer for the
 * EIP-712 permit. decryptUserUint64 therefore builds a separate
 * signer-bound SDK instance per signer and is only for the operator
 * live-round proof (judge keystore on Alex's PC). The shared judge API
 * server must never call it: in production user decryption belongs in
 * the judge's browser with the judge's wallet.
 *
 * MockFheAdapter exists for unit tests ONLY. Its "handles" are plain
 * hashes of the inputs, not ciphertexts: values are NOT encrypted and
 * the real InputVerifier on BSC testnet would reject them. Never use
 * it against a live chain.
 */
import { getAddress, isAddress, keccak256, toUtf8Bytes, type Signer } from "ethers";
import { createBscProvider } from "./rpc.js";
import { ZamaSDK, createConfig, memoryStorage } from "@zama-fhe/sdk";
import { bscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { EthersProvider, EthersSigner } from "@zama-fhe/sdk/ethers";
import { node } from "@zama-fhe/sdk/node";

export type HexBytes = `0x${string}`;

export interface EncryptedUint64Input {
  /** externalEuint64 handle to pass to the contract. */
  handle: HexBytes;
  /** inputProof bound to (contractAddress, userAddress). */
  inputProof: HexBytes;
}

export interface EncryptedUint64Batch {
  handles: HexBytes[];
  /** One proof covering every handle in the batch. */
  inputProof: HexBytes;
}

export interface FheEncryptAdapter {
  /**
   * Run once at process startup: load WASM, fetch and verify KMS public
   * keys. Keep the runner alive as a long-lived Node process so judge
   * sessions do not pay cold-start key fetches per request.
   */
  init(): Promise<void>;
  /**
   * Throwaway encrypt that forces lazy KMS key fetch/verification.
   * Call at boot so the first judge does not absorb the ~30-90s cold
   * start inside an HTTP request. Returns elapsed ms.
   */
  warmup(params: { contractAddress: string; userAddress: string }): Promise<number>;
  encryptUint64(params: {
    contractAddress: string;
    userAddress: string;
    value: bigint;
  }): Promise<EncryptedUint64Input>;
  encryptUint64Batch(params: {
    contractAddress: string;
    userAddress: string;
    values: readonly bigint[];
  }): Promise<EncryptedUint64Batch>;
}

const UINT64_MAX = (1n << 64n) - 1n;

export function assertUint64(value: bigint, label: string): void {
  if (value < 0n || value > UINT64_MAX) {
    throw new Error(`${label} must fit uint64, got ${value}`);
  }
}

export function assertAddress(address: string, label: string): string {
  if (!isAddress(address)) {
    throw new Error(`${label} is not a valid address: ${address}`);
  }
  return getAddress(address);
}

export interface BscTestnetFheConfig {
  chainId: 97;
  rpcUrl: string;
  /** Optional override; preset ships hosted testnet relayer. */
  relayerUrl?: string;
}

export interface PublicBoolResult {
  value: boolean;
  decryptionProof: HexBytes;
  abiEncodedClearValues: HexBytes;
}

export function assertHandle(handle: string, label = "handle"): HexBytes {
  if (!/^0x[0-9a-fA-F]{64}$/.test(handle)) throw new Error(`${label} must be bytes32 hex`);
  if (/^0x0{64}$/.test(handle)) throw new Error(`${label} is the zero handle (uninitialized)`);
  return handle as HexBytes;
}

/** Coerce an SDK clear value to bigint, rejecting anything ambiguous. */
export function parseClearUint64(raw: unknown): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw);
  if (typeof raw === "string" && /^\d+$/.test(raw)) return BigInt(raw);
  throw new Error(`user decryption returned non-uint64 clear value: ${String(raw)}`);
}

/**
 * True only when an error is an ACL/entitlement denial (peer handle),
 * not a timeout/relayer failure. The negative peer check must not pass
 * on an inconclusive network error.
 */
export function isAclDenial(err: unknown): boolean {
  const e = err as { name?: string; code?: string; message?: string } | null;
  const text = `${e?.name ?? ""} ${e?.code ?? ""} ${e?.message ?? String(err)}`;
  if (/timeout|timed out|network|fetch|econn|socket/i.test(text)) return false;
  return /notentitled|not entitled|acl|permission|unauthor|forbidden|not allowed|access denied/i.test(
    text,
  );
}

/**
 * Real adapter: @zama-fhe/sdk 3.9.2, bscTestnet preset (chain 97,
 * hosted testnet relayer, no API key), node() transport, signerless.
 * One cached instance serves all bots; bot signing keys stay in
 * BotTxQueue. init() only constructs the SDK: KMS key verification is
 * lazy on first encrypt/decrypt, so init() alone proves nothing live.
 */
export class ZamaFheSdkAdapter implements FheEncryptAdapter {
  private readonly config: BscTestnetFheConfig;
  private sdk: ZamaSDK | null = null;
  private initPromise: Promise<void> | null = null;
  /** Signer-bound SDKs for user decryption, keyed by signer address. */
  private signerSdks = new Map<string, Promise<ZamaSDK>>();

  constructor(config: BscTestnetFheConfig) {
    if (config.chainId !== 97) throw new Error("only BSC testnet chainId 97 is supported");
    this.config = config;
  }

  private chain(): FheChain {
    return {
      ...bscTestnet,
      network: this.config.rpcUrl,
      ...(this.config.relayerUrl ? { relayerUrl: this.config.relayerUrl } : {}),
    };
  }

  async init(): Promise<void> {
    if (this.sdk) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const chain = this.chain();
      const provider = createBscProvider(this.config.rpcUrl);
      const sdkConfig = createConfig({
        chains: [chain],
        provider: new EthersProvider({ provider }),
        storage: memoryStorage,
        relayers: { [chain.id]: node() },
      });
      this.sdk = new ZamaSDK(sdkConfig);
    })();
    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  async warmup(params: { contractAddress: string; userAddress: string }): Promise<number> {
    const t = Date.now();
    await this.encryptUint64({ ...params, value: 0n });
    return Date.now() - t;
  }

  async encryptUint64(params: {
    contractAddress: string;
    userAddress: string;
    value: bigint;
  }): Promise<EncryptedUint64Input> {
    const batch = await this.encryptUint64Batch({
      contractAddress: params.contractAddress,
      userAddress: params.userAddress,
      values: [params.value],
    });
    return { handle: batch.handles[0], inputProof: batch.inputProof };
  }

  async encryptUint64Batch(params: {
    contractAddress: string;
    userAddress: string;
    values: readonly bigint[];
  }): Promise<EncryptedUint64Batch> {
    // Validate before any network touch.
    const contractAddress = assertAddress(params.contractAddress, "contractAddress") as HexBytes;
    const userAddress = assertAddress(params.userAddress, "userAddress") as HexBytes;
    if (params.values.length === 0) throw new Error("values must contain at least one uint64");
    for (const v of params.values) assertUint64(v, "value");
    await this.init();
    const { encryptedValues, inputProof } = await this.sdk!.encrypt({
      values: params.values.map((value) => ({ value, type: "euint64" as const })),
      contractAddress,
      userAddress,
    });
    if (encryptedValues.length !== params.values.length) {
      throw new Error("SDK returned wrong number of encrypted values");
    }
    return {
      handles: encryptedValues.map((h) => h as HexBytes),
      inputProof: inputProof as HexBytes,
    };
  }

  /**
   * EIP-712 user decryption of one euint64 handle (e.g. claimableOf).
   * The signer signs the decryption permit; ACL on chain decides
   * entitlement, so a peer's handle must reject. Operator proof only:
   * never call from the shared judge API server.
   */
  async decryptUserUint64(params: {
    signer: Signer;
    contractAddress: string;
    handle: HexBytes;
  }): Promise<bigint> {
    const contractAddress = assertAddress(params.contractAddress, "contractAddress") as HexBytes;
    const handle = assertHandle(params.handle);
    const signerAddress = getAddress(await params.signer.getAddress());
    let pending = this.signerSdks.get(signerAddress.toLowerCase());
    if (!pending) {
      pending = (async () => {
        const chain = this.chain();
        const ethersSigner = new EthersSigner({ signer: params.signer });
        const account = await ethersSigner.refreshWalletAccount();
        if (!account || getAddress(account.address) !== signerAddress) {
          throw new Error("EthersSigner wallet account not ready for user decryption");
        }
        const provider = createBscProvider(this.config.rpcUrl);
        return new ZamaSDK(
          createConfig({
            chains: [chain],
            signer: ethersSigner,
            provider: new EthersProvider({ provider }),
            storage: memoryStorage,
            relayers: { [chain.id]: node() },
          }),
        );
      })();
      this.signerSdks.set(signerAddress.toLowerCase(), pending);
      pending.catch(() => this.signerSdks.delete(signerAddress.toLowerCase()));
    }
    const sdk = await pending;
    const values = await sdk.decryption.decryptValues([
      { encryptedValue: handle, contractAddress },
    ]);
    const raw = values[handle] ?? values[handle.toLowerCase() as HexBytes];
    if (raw === undefined) throw new Error("user decryption returned no clear value");
    return parseClearUint64(raw);
  }

  /** Public decryption for potFullProof(round). No signer needed. */
  async decryptPublicBool(handle: HexBytes): Promise<PublicBoolResult> {
    assertHandle(handle);
    await this.init();
    const res = await this.sdk!.decryption.decryptPublicValues([handle]);
    const raw = res.clearValues[handle];
    if (raw === undefined) throw new Error("public decryption returned no clear value");
    return {
      value: Boolean(raw),
      decryptionProof: res.decryptionProof as HexBytes,
      abiEncodedClearValues: res.abiEncodedClearValues as HexBytes,
    };
  }
}

/**
 * TEST-ONLY deterministic mock. Handles are keccak hashes of the inputs
 * (NOT ciphertexts, value is recoverable by brute force over small
 * ranges). Exists so runner call-encoding can be unit-tested offline.
 */
export class MockFheAdapter implements FheEncryptAdapter {
  public initCalls = 0;
  public encryptCalls: { contractAddress: string; userAddress: string; values: bigint[] }[] = [];
  /** Test-only handle registry so mock user decryption can enforce ACL. */
  private mockHandles = new Map<string, { contractAddress: string; userAddress: string; value: bigint }>();

  async init(): Promise<void> {
    this.initCalls++;
  }

  public warmupCalls = 0;
  async warmup(params: { contractAddress: string; userAddress: string }): Promise<number> {
    this.warmupCalls++;
    await this.encryptUint64({ ...params, value: 0n });
    return 0;
  }

  async encryptUint64(params: {
    contractAddress: string;
    userAddress: string;
    value: bigint;
  }): Promise<EncryptedUint64Input> {
    const batch = await this.encryptUint64Batch({
      contractAddress: params.contractAddress,
      userAddress: params.userAddress,
      values: [params.value],
    });
    return { handle: batch.handles[0], inputProof: batch.inputProof };
  }

  async encryptUint64Batch(params: {
    contractAddress: string;
    userAddress: string;
    values: readonly bigint[];
  }): Promise<EncryptedUint64Batch> {
    const contractAddress = assertAddress(params.contractAddress, "contractAddress");
    const userAddress = assertAddress(params.userAddress, "userAddress");
    for (const v of params.values) assertUint64(v, "value");
    this.encryptCalls.push({ contractAddress, userAddress, values: [...params.values] });
    const handles = params.values.map((v) => {
      const handle = keccak256(
        toUtf8Bytes(`mock-handle:${contractAddress}:${userAddress}:${v}`),
      ) as HexBytes;
      this.mockHandles.set(handle, { contractAddress, userAddress, value: v });
      return handle;
    });
    const inputProof = keccak256(
      toUtf8Bytes(`mock-proof:${contractAddress}:${userAddress}:${params.values.join(",")}`),
    ) as HexBytes;
    return { handles, inputProof };
  }

  /** Test-only: own handle decrypts, peer handle is ACL-denied. */
  async decryptUserUint64(params: {
    signer: Signer;
    contractAddress: string;
    handle: HexBytes;
  }): Promise<bigint> {
    const contractAddress = assertAddress(params.contractAddress, "contractAddress");
    assertHandle(params.handle);
    const entry = this.mockHandles.get(params.handle);
    const signerAddress = getAddress(await params.signer.getAddress());
    if (!entry || entry.contractAddress !== contractAddress || entry.userAddress !== signerAddress) {
      throw new Error("NotEntitledError: signer lacks ACL permission for this handle");
    }
    return entry.value;
  }
}
