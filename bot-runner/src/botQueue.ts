/**
 * Per-bot serialized transaction queue.
 *
 * The three bots act in parallel across a circle, but each individual
 * bot strictly serializes its own transactions. If two judges open
 * sessions at once, bot1's transactions queue behind each other instead
 * of colliding on nonces. Nonces are tracked locally from the chain's
 * "pending" count and resynced from chain after any failure, so a
 * revert or RPC error never wedges the queue.
 *
 * A rate-cap hook bounds how much work one bot will accept, so a flood
 * of judge sessions cannot drain the bots' tBNB.
 */
import type { TypedDataDomain, TypedDataField } from "ethers";
import type { LoadedBot } from "./keystore.js";

/** Minimal transaction shape the queue needs (ethers TransactionResponse fits). */
export interface QueuedTxReceipt {
  status: number | null;
  /** Present on real ethers receipts; used to parse factory events. */
  logs?: readonly { address: string; topics: readonly string[]; data: string }[];
}
export interface QueuedTx {
  hash: string;
  wait(confirmations?: number): Promise<QueuedTxReceipt | null>;
}

/** Minimal signer shape the queue needs (ethers Wallet fits). */
export interface QueueSigner {
  address: string;
  provider: {
    getTransactionCount(address: string, blockTag: "pending"): Promise<number>;
  } | null;
  signTypedData?(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string>;
}

export type QueuedTxFn<S extends QueueSigner = QueueSigner> = (
  signer: S,
  nonce: number,
) => Promise<QueuedTx>;

export interface BotTxQueueOptions {
  /** Reject enqueue once this many tasks are waiting/running. Default 64. */
  maxQueueDepth?: number;
  /** Sliding-window cap on accepted tasks. Default: no cap. */
  rateLimit?: { maxPerWindow: number; windowMs: number };
  /** Injectable clock for tests. */
  now?: () => number;
}

export class BotTxQueue<S extends QueueSigner = QueueSigner> {
  public readonly name: string;
  public readonly address: string;
  private readonly signer: S;
  private readonly maxQueueDepth: number;
  private readonly rateLimit?: { maxPerWindow: number; windowMs: number };
  private readonly now: () => number;

  private tail: Promise<void> = Promise.resolve();
  private nextNonce: number | null = null;
  private depth = 0;
  private acceptedAt: number[] = [];

  constructor(bot: { name: string; address: string; signer: S }, options: BotTxQueueOptions = {}) {
    this.name = bot.name;
    this.address = bot.address;
    this.signer = bot.signer;
    this.maxQueueDepth = options.maxQueueDepth ?? 64;
    this.rateLimit = options.rateLimit;
    this.now = options.now ?? Date.now;
  }

  static fromLoadedBot(bot: LoadedBot, options: BotTxQueueOptions = {}): BotTxQueue {
    return new BotTxQueue(
      { name: bot.name, address: bot.address, signer: bot.signer as unknown as QueueSigner },
      options,
    );
  }

  /** Tasks currently waiting or running for this bot. */
  get queueDepth(): number {
    return this.depth;
  }

  /**
   * Queue a transaction for this bot. The send function receives the
   * signer and the explicit nonce to use; the queue waits for
   * confirmation before running the next task for this bot.
   */
  enqueue(
    label: string,
    sendFn: QueuedTxFn<S>,
    confirmations = 1,
  ): Promise<QueuedTxReceipt> {
    if (this.depth >= this.maxQueueDepth) {
      return Promise.reject(
        new Error(`[${this.name}] queue full (${this.maxQueueDepth}); refusing "${label}"`),
      );
    }
    if (this.rateLimit) {
      const cutoff = this.now() - this.rateLimit.windowMs;
      this.acceptedAt = this.acceptedAt.filter((t) => t > cutoff);
      if (this.acceptedAt.length >= this.rateLimit.maxPerWindow) {
        return Promise.reject(
          new Error(
            `[${this.name}] rate cap hit (${this.rateLimit.maxPerWindow} per ${this.rateLimit.windowMs}ms); refusing "${label}"`,
          ),
        );
      }
      this.acceptedAt.push(this.now());
    }
    this.depth++;
    const task = this.tail.then(() => this.execute(label, sendFn, confirmations));
    // Keep the queue alive even if this task rejects.
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task.finally(() => {
      this.depth--;
    });
  }

  private async execute(
    label: string,
    sendFn: QueuedTxFn<S>,
    confirmations: number,
  ): Promise<QueuedTxReceipt> {
    const provider = this.signer.provider;
    if (!provider) {
      throw new Error(`[${this.name}] signer has no attached provider`);
    }
    if (this.nextNonce === null) {
      this.nextNonce = await provider.getTransactionCount(this.address, "pending");
    }
    const nonce = this.nextNonce;
    try {
      const tx = await sendFn(this.signer, nonce);
      this.nextNonce = nonce + 1;
      const receipt = await tx.wait(confirmations);
      if (!receipt || receipt.status !== 1) {
        throw new Error(`reverted (tx: ${tx.hash})`);
      }
      return receipt;
    } catch (err) {
      // Any failure (send, gas, revert, RPC): force a fresh pending-nonce
      // lookup on the next queued task instead of trusting local state.
      this.nextNonce = null;
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`[${this.name}] ${label} failed at nonce ${nonce}: ${message}`);
    }
  }

  /** Read-only access to the underlying signer provider (never exposes the signing key). */
  get provider(): QueueSigner["provider"] {
    return this.signer.provider;
  }

  /** Sign EIP-712 typed data off-chain without advancing the tx nonce queue. */
  async signTypedData(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string> {
    if (typeof this.signer.signTypedData !== "function") {
      throw new Error(`${this.name}: signer does not support signTypedData`);
    }
    return this.signer.signTypedData(domain, types, value);
  }
}
