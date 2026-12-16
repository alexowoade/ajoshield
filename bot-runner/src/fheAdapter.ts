/**
 * FHE encryption adapter slot.
 *
 * Every @fhevm/sdk detail is isolated behind this interface so the
 * runner never depends on an unverified SDK surface. The real adapter
 * is a deliberate stub until the 22 Dec 2026 Zama workshop confirms the
 * exact @fhevm/sdk 0.14.9 import, BSC testnet (chain 97) preset, and
 * relayer config. Wiring it is then a one-file change.
 *
 * MockFheAdapter exists for unit tests ONLY. Its "handles" are plain
 * hashes of the inputs, not ciphertexts: values are NOT encrypted and
 * the real InputVerifier on BSC testnet would reject them. Never use
 * it against a live chain.
 */
import { getAddress, isAddress, keccak256, toUtf8Bytes } from "ethers";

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
  /** Fill from the 22 Dec workshop if not baked into the SDK preset. */
  relayerUrl?: string;
}

const STUB_MESSAGE =
  "ZamaFheSdkAdapter is a stub until the 22 Dec 2026 Zama workshop verifies " +
  "the @fhevm/sdk 0.14.9 import surface and BSC testnet preset. " +
  "Do not seed a live chain with mock encryption.";

/**
 * Adapter slot for @fhevm/sdk 0.14.9 on BSC testnet. All methods throw
 * until the workshop-verified SDK calls replace the TODO bodies.
 */
export class ZamaFheSdkAdapter implements FheEncryptAdapter {
  private readonly config: BscTestnetFheConfig;
  private initialized = false;

  constructor(config: BscTestnetFheConfig) {
    this.config = config;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    // TODO(22 Dec workshop): import the verified @fhevm/sdk 0.14.9 client
    // constructor and initialize once for BSC testnet
    // (chainId: this.config.chainId, rpcUrl: this.config.rpcUrl,
    // relayerUrl: this.config.relayerUrl). Cache the instance here.
    void this.config;
    throw new Error(STUB_MESSAGE);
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
    assertAddress(params.contractAddress, "contractAddress");
    assertAddress(params.userAddress, "userAddress");
    for (const v of params.values) assertUint64(v, "value");
    if (!this.initialized) {
      await this.init(); // throws until wired
    }
    // TODO(22 Dec workshop): create the encrypted input bound to
    // (contractAddress, userAddress), add64 each value, encrypt, and
    // return hex handles + inputProof.
    throw new Error(STUB_MESSAGE);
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

  async init(): Promise<void> {
    this.initCalls++;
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
    const handles = params.values.map(
      (v) =>
        keccak256(
          toUtf8Bytes(`mock-handle:${contractAddress}:${userAddress}:${v}`),
        ) as HexBytes,
    );
    const inputProof = keccak256(
      toUtf8Bytes(`mock-proof:${contractAddress}:${userAddress}:${params.values.join(",")}`),
    ) as HexBytes;
    return { handles, inputProof };
  }
}
