/**
 * Per-stage wall-clock timing for the bot API session flow.
 *
 * Each stage emits one event with its own seconds, so a hosted log
 * shows where judge wait goes (deploy, each bot's bond, bid encrypt,
 * settle). Events carry only stage names, public circle addresses and
 * durations: never bid values, amounts, handles or proofs.
 */
export interface StageTiming {
  /** Flow the stage belongs to: session | bids | settle. */
  flow: string;
  /** Stage name, e.g. deploy_circle, bond_bot2, encrypt_bid_bot1. */
  stage: string;
  /** Public circle address once known (absent before deploy returns). */
  ajoAddress?: string;
  ms: number;
  ok: boolean;
}

export type StageTimingSink = (t: StageTiming) => void;

/** Default sink: one greppable line per stage, seconds with 2 decimals. */
export const consoleTimingSink: StageTimingSink = (t) => {
  const where = t.ajoAddress ? ` ajo=${t.ajoAddress}` : "";
  console.log(
    `[timing] flow=${t.flow} stage=${t.stage} seconds=${(t.ms / 1000).toFixed(2)}${t.ok ? "" : " FAILED"}${where}`,
  );
};

/**
 * Time one async stage and report it to the sink, success or failure.
 * The sink must never break the flow: its errors are swallowed.
 */
export async function timeStage<T>(
  sink: StageTimingSink | undefined,
  flow: string,
  stage: string,
  ajoAddress: string | undefined,
  fn: () => Promise<T>,
  now: () => number = () => performance.now(),
): Promise<T> {
  if (!sink) return fn();
  const t0 = now();
  let ok = false;
  try {
    const out = await fn();
    ok = true;
    return out;
  } finally {
    try {
      sink({ flow, stage, ...(ajoAddress ? { ajoAddress } : {}), ms: now() - t0, ok });
    } catch {
      /* timing must never fail a judge session */
    }
  }
}
