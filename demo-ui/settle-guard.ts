/**
 * Idempotent Step 4 settle for one intended round (browser side).
 *
 * settleRound() on chain always settles the CURRENT round and then
 * advances it, so a repeated /settle (double click, reload after the
 * tx landed, client timeout on a mined tx) could settle the NEXT round,
 * and after its deadline auto-fill it. So the page pins the round it
 * means to settle and checks roundSettled(round) on chain first:
 *   - already settled: no /settle call; caller continues to potFull
 *     public decrypt + verify and the payout step.
 *   - not settled and currentRound == round: ask the server to settle
 *     that round (server re-checks and sends no tx if settled).
 *   - not settled and currentRound != round: page is out of sync; stop.
 * After a /settle error the chain is re-read: if the round settled
 * anyway, that is success (recovered), never a second settle.
 *
 * Reads only public booleans/counters; never decrypts anything.
 * No imports, so it bundles into the browser and runs under node tests.
 */
export interface SettleGuardDeps {
  /** Public roundSettled(round); null if the read failed or hung. */
  readRoundSettled(round: number): Promise<boolean | null>;
  /** Public currentRound(); null if the read failed or hung. */
  readCurrentRound(): Promise<number | null>;
  /** POST /settle with { round }; resolves with the server result. */
  callSettle(round: number): Promise<
    { alreadySettled?: boolean; recovered?: boolean; settleTxHash?: string | null; roundDeadline?: string | null } | undefined
  >;
  onStatus?(msg: string): void;
  /** Re-reads after a /settle error (default 5, 3s apart). */
  recheckAttempts?: number;
  recheckDelayMs?: number;
}

export interface SettleGuardResult {
  round: number;
  /** True if no settle tx was sent for this call (chain already had it). */
  alreadySettled: boolean;
  /** True if /settle errored but the chain shows the round settled. */
  recovered: boolean;
  /** Skipped the /settle call entirely (pre-check saw it settled). */
  skippedServer: boolean;
  settleTxHash: string | null;
  /** Next round's deadline from the server (unix sec string), if it sent one. */
  roundDeadline: string | null;
}

export async function settleIntendedRound(round: number, deps: SettleGuardDeps): Promise<SettleGuardResult> {
  if (!Number.isInteger(round) || round < 0) throw new Error(`intended round must be a non-negative integer, got ${round}`);
  const status = deps.onStatus ?? (() => {});
  const pre = await deps.readRoundSettled(round);
  if (pre === true) {
    status(`LIVE: round ${round} is already settled on chain; skipping duplicate settle, continuing to the potFull proof.`);
    return { round, alreadySettled: true, recovered: false, skippedServer: true, settleTxHash: null, roundDeadline: null };
  }
  if (pre === false) {
    const current = await deps.readCurrentRound();
    if (current !== null && current !== round) {
      throw new Error(
        `On-chain round is ${current} but this page is settling round ${round}; hard-refresh to resync from the saved session, do not create a new circle`,
      );
    }
  }
  // pre === null (read failed): the server re-checks on chain before
  // any tx, so asking it is still safe.
  try {
    const r = await deps.callSettle(round);
    return {
      round,
      alreadySettled: r?.alreadySettled === true,
      recovered: r?.recovered === true,
      skippedServer: false,
      settleTxHash: r?.settleTxHash ?? null,
      roundDeadline: typeof r?.roundDeadline === "string" ? r.roundDeadline : null,
    };
  } catch (err) {
    const attempts = deps.recheckAttempts ?? 5;
    const delay = deps.recheckDelayMs ?? 3000;
    for (let i = 0; i < attempts; i++) {
      if ((await deps.readRoundSettled(round)) === true) {
        status(`LIVE: settle request failed but round ${round} is settled on chain (recovered, no duplicate tx).`);
        return { round, alreadySettled: true, recovered: true, skippedServer: false, settleTxHash: null, roundDeadline: null };
      }
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, delay));
    }
    throw err;
  }
}
