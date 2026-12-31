/**
 * Background pre-warm of each bot's judge-independent session work.
 *
 * A judge circle cannot be pre-built (createCircle fixes the member
 * list, judge included), but two parts of each bot's bond are not tied
 * to any circle and can be done before a judge arrives:
 *   1. token.faucetMint(bot, deposit): plain token balance.
 *   2. encrypt(deposit) bound to (token, bot): the deposit input
 *      proof is verified by the TOKEN in confidentialTransferAndCall,
 *      so it does not depend on which circle receives it.
 * A session then only sends deposit + postBondFromDeposit per bot.
 *
 * One slot per bot. A slot holds at most one confirmed, unclaimed mint
 * and one encryption of the same amount, and is claimed whole and
 * single-use: AjoTestToken transfers are silent-zero, so every
 * prepared deposit must be backed by its own mint, never shared.
 *
 * Proof age: the FHEVM InputVerifier signs (handles, user, contract,
 * chainId, extraData) with no timestamp, so proofs do not expire by
 * time. They become invalid if Zama rotates the coprocessor signer set.
 * Encryptions older than maxAgeMs are re-made in the background and
 * never handed out; the session retries once with a fresh encryption
 * if a prepared proof's tx reverts (see AjoBotRunner).
 *
 * Spend bound: a slot is refilled only after a session claims it, so
 * pre-warm spends at most what judge sessions (already rate-limited)
 * would have spent anyway, plus one standing mint per bot. Failed
 * mints back off exponentially and pause after maxConsecutiveFailures.
 */
import type { BotTxQueue } from "./botQueue.js";
import type { EncryptedUint64Input, FheEncryptAdapter } from "./fheAdapter.js";
import { timeStage, type StageTimingSink } from "./timing.js";

export interface PrewarmOptions {
  /** Encryptions older than this are discarded and re-made. Default 15 min. */
  maxAgeMs?: number;
  /** Background staleness check interval. Default 5 min. */
  refreshMs?: number;
  /** First retry delay after a failure; doubles up to maxRetryMs. Defaults 10s / 5 min. */
  retryMs?: number;
  maxRetryMs?: number;
  /** Stop auto-retrying a bot after this many failures in a row (a session kick resets). Default 5. */
  maxConsecutiveFailures?: number;
}

export interface PrewarmDeps {
  bots: readonly BotTxQueue[];
  tokenAddress: string;
  amount: bigint;
  fhe: FheEncryptAdapter;
  /** Sends faucetMint(bot, amount) through the bot's own queue. */
  mint(bot: BotTxQueue, amount: bigint): Promise<unknown>;
  timingSink?: StageTimingSink;
  now?: () => number;
  log?: (msg: string) => void;
}

/** What a session gets for one bot: the mint is already confirmed. */
export interface ClaimedSlot {
  /** Prepared (token, bot) deposit encryption, or null if none fresh. */
  encrypted: Promise<EncryptedUint64Input> | null;
}

interface Slot {
  minted: boolean;
  minting: boolean;
  enc: { startedAt: number; promise: Promise<EncryptedUint64Input>; done: boolean } | null;
  failures: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

export interface PrewarmSlotStatus {
  bot: string;
  minted: boolean;
  encryptedReady: boolean;
  encryptedAgeMs: number | null;
  failures: number;
}

export class DepositPrewarmer {
  private readonly slots: Slot[];
  private readonly maxAgeMs: number;
  private readonly refreshMs: number;
  private readonly retryMs: number;
  private readonly maxRetryMs: number;
  private readonly maxFailures: number;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly deps: PrewarmDeps,
    options: PrewarmOptions = {},
  ) {
    this.slots = deps.bots.map(() => ({ minted: false, minting: false, enc: null, failures: 0, retryTimer: null }));
    this.maxAgeMs = options.maxAgeMs ?? 15 * 60_000;
    this.refreshMs = options.refreshMs ?? 5 * 60_000;
    this.retryMs = options.retryMs ?? 10_000;
    this.maxRetryMs = options.maxRetryMs ?? 5 * 60_000;
    this.maxFailures = options.maxConsecutiveFailures ?? 5;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((m) => console.log(m));
  }

  get amount(): bigint {
    return this.deps.amount;
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => this.kick(false), this.refreshMs);
    this.timer.unref?.();
    this.kick(true);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const s of this.slots) {
      if (s.retryTimer) clearTimeout(s.retryTimer);
      s.retryTimer = null;
    }
  }

  /**
   * Fill every empty or stale slot in the background. resetFailures
   * re-arms bots paused after repeated failures (session-driven kicks).
   */
  kick(resetFailures = true): void {
    if (!this.running) return;
    this.slots.forEach((slot, i) => {
      if (resetFailures) slot.failures = 0;
      if (slot.failures >= this.maxFailures) return;
      this.fill(i);
    });
  }

  /**
   * Claim bot i's slot for a session. Returns null (caller runs the
   * full mint + encrypt flow) unless a confirmed mint of exactly
   * `amount` is waiting. Synchronous, so two concurrent sessions can
   * never claim the same slot. Does not refill: the runner kicks after
   * its session so refill txs do not queue ahead of the session's own.
   */
  take(i: number, amount: bigint): ClaimedSlot | null {
    const slot = this.slots[i];
    if (!this.running || !slot || amount !== this.deps.amount || !slot.minted) return null;
    const fresh = slot.enc && this.now() - slot.enc.startedAt < this.maxAgeMs ? slot.enc.promise : null;
    slot.minted = false;
    slot.enc = null;
    return { encrypted: fresh };
  }

  status(): PrewarmSlotStatus[] {
    const t = this.now();
    return this.slots.map((s, i) => ({
      bot: this.deps.bots[i].address,
      minted: s.minted,
      encryptedReady: Boolean(s.enc?.done) && t - (s.enc?.startedAt ?? 0) < this.maxAgeMs,
      encryptedAgeMs: s.enc ? t - s.enc.startedAt : null,
      failures: s.failures,
    }));
  }

  private fill(i: number): void {
    const slot = this.slots[i];
    const bot = this.deps.bots[i];
    const name = `bot${i + 1}`;
    if (!slot.minted && !slot.minting) {
      slot.minting = true;
      timeStage(this.deps.timingSink, "prewarm", `mint_${name}`, undefined, () => this.deps.mint(bot, this.deps.amount))
        .then(() => {
          slot.minted = true;
          slot.failures = 0;
        })
        .catch((e) => this.failed(i, "mint", e))
        .finally(() => {
          slot.minting = false;
        });
    }
    // Age counts from start, so a hung encryption is replaced too.
    const stale = slot.enc && this.now() - slot.enc.startedAt >= this.maxAgeMs;
    if (!slot.enc || stale) {
      const startedAt = this.now();
      const promise = timeStage(this.deps.timingSink, "prewarm", `encrypt_deposit_${name}`, undefined, () =>
        this.deps.fhe.encryptUint64({
          contractAddress: this.deps.tokenAddress,
          userAddress: bot.address,
          value: this.deps.amount,
        }),
      );
      const entry = { startedAt, promise, done: false };
      slot.enc = entry;
      promise.then(
        () => {
          entry.done = true;
        },
        (e) => {
          // Only clear if this entry is still the slot's (not claimed).
          if (slot.enc === entry) slot.enc = null;
          this.failed(i, "encrypt", e);
        },
      );
    }
  }

  private failed(i: number, what: string, err: unknown): void {
    const slot = this.slots[i];
    slot.failures++;
    const msg = err instanceof Error ? err.message : String(err);
    this.log(`[prewarm] bot${i + 1} ${what} failed (${slot.failures}/${this.maxFailures}): ${msg}`);
    if (!this.running || slot.failures >= this.maxFailures || slot.retryTimer) return;
    const delay = Math.min(this.maxRetryMs, this.retryMs * 2 ** (slot.failures - 1));
    slot.retryTimer = setTimeout(() => {
      slot.retryTimer = null;
      if (this.running) this.fill(i);
    }, delay);
    slot.retryTimer.unref?.();
  }
}

/**
 * True only for errors where the tx definitely did not change state:
 * an on-chain revert (receipt status 0 / ethers CALL_EXCEPTION) or a
 * preflight revert. Timeouts and RPC errors are NOT retryable: the tx
 * may have landed, and a blind resend could double-deposit.
 */
export function isRevertError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/timeout|timed out|ECONN|socket|network|coalesce/i.test(msg)) return false;
  return /\breverted\b|CALL_EXCEPTION/i.test(msg);
}
