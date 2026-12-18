/**
 * BSC testnet RPC selection with timeout + fallback.
 *
 * 17 Dec 2026 live round hung after keystore passwords with ethers
 * "request timeout (code=TIMEOUT)": a single hard-coded seed endpoint
 * (data-seed-prebsc-1-s1) plus ethers' default 300s FetchRequest
 * timeout. Fix: probe every candidate BEFORE prompting for passwords,
 * pick the fastest healthy chain-97 endpoint, cap each request at
 * BSC_TESTNET_RPC_TIMEOUT_MS (default 20s), disable request batching
 * (parallel getBalance batching is a known seed-node choke point),
 * and retry plain reads with backoff.
 *
 * Env (public values only):
 *   BSC_TESTNET_RPC_URL       primary endpoint (fallbacks still probed)
 *   BSC_TESTNET_RPC_URLS      comma-separated candidate list (replaces defaults)
 *   BSC_TESTNET_RPC_FALLBACK  "0" = use only BSC_TESTNET_RPC_URL
 *   BSC_TESTNET_RPC_TIMEOUT_MS per-request timeout, default 20000
 *   BSC_TESTNET_RPC_PROBE_MS   probe timeout per endpoint, default 8000
 */
import { FetchRequest, JsonRpcProvider } from "ethers";

/** Tested 17 Dec 2026 from Muse VM: all six Binance seeds answered
 * eth_chainId 0x61 in 0.26-0.59s; publicnode 0.32-0.43s but later
 * dropped a connection, so it stays last. drpc/blastapi/omniatech/
 * onfinality/ankr/bnbchain.org seeds timed out from that egress and
 * are deliberately not defaults. */
export const DEFAULT_RPC_URLS = [
  "https://data-seed-prebsc-1-s1.binance.org:8545",
  "https://data-seed-prebsc-2-s1.binance.org:8545",
  "https://data-seed-prebsc-1-s2.binance.org:8545",
  "https://data-seed-prebsc-2-s2.binance.org:8545",
  "https://data-seed-prebsc-1-s3.binance.org:8545",
  "https://data-seed-prebsc-2-s3.binance.org:8545",
  "https://bsc-testnet-rpc.publicnode.com",
] as const;

export const DEFAULT_RPC_URL = DEFAULT_RPC_URLS[0];

export function resolveRpcUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const list = env.BSC_TESTNET_RPC_URLS?.split(",").map((s) => s.trim()).filter(Boolean);
  if (list?.length) return [...new Set(list)];
  const primary = env.BSC_TESTNET_RPC_URL?.trim();
  if (!primary) return [...DEFAULT_RPC_URLS];
  if (env.BSC_TESTNET_RPC_FALLBACK === "0") return [primary];
  return [...new Set([primary, ...DEFAULT_RPC_URLS])];
}

export function rpcTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.BSC_TESTNET_RPC_TIMEOUT_MS ?? 20_000);
  return Number.isFinite(n) && n >= 1_000 ? n : 20_000;
}

export type RpcFetch = (url: string, init: RequestInit) => Promise<Response>;

/** One endpoint: chainId must be 97 and blockNumber must answer. */
export async function probeRpc(
  url: string,
  timeoutMs = 8_000,
  fetchFn: RpcFetch = fetch,
): Promise<{ url: string; ms: number; blockNumber: number }> {
  const t0 = Date.now();
  const call = async (method: string) => {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { result?: string; error?: { message?: string } };
    if (body.error || !body.result) throw new Error(body.error?.message ?? "no result");
    return body.result;
  };
  const chainId = await call("eth_chainId");
  if (parseInt(chainId, 16) !== 97) throw new Error(`chainId ${chainId}, expected 0x61 (97)`);
  const block = await call("eth_blockNumber");
  return { url, ms: Date.now() - t0, blockNumber: parseInt(block, 16) };
}

/** Probe all candidates in parallel; fastest healthy wins. */
export async function pickRpcUrl(
  urls: readonly string[] = resolveRpcUrls(),
  opts: { probeMs?: number; fetchFn?: RpcFetch; log?: (s: string) => void } = {},
): Promise<string> {
  const probeMs = opts.probeMs ?? Number(process.env.BSC_TESTNET_RPC_PROBE_MS ?? 8_000);
  const results = await Promise.allSettled(urls.map((u) => probeRpc(u, probeMs, opts.fetchFn)));
  const ok = results
    .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof probeRpc>>> => r.status === "fulfilled")
    .map((r) => r.value)
    .sort((a, b) => a.ms - b.ms);
  if (!ok.length) {
    const why = results
      .map((r, i) => `  ${urls[i]}: ${r.status === "rejected" ? (r.reason as Error).message : "?"}`)
      .join("\n");
    throw new Error(`No healthy BSC testnet RPC endpoint:\n${why}\nSet BSC_TESTNET_RPC_URL to a working endpoint and rerun.`);
  }
  opts.log?.(`[rpc] using ${ok[0].url} (${ok[0].ms} ms probe, block ${ok[0].blockNumber}, ${ok.length}/${urls.length} healthy)`);
  return ok[0].url;
}

/** Single-endpoint provider: hard timeout, no batching. Tx sending
 * stays on one node (no FallbackProvider duplicate-broadcast risk). */
export function createBscProvider(url: string, timeoutMs = rpcTimeoutMs()): JsonRpcProvider {
  const req = new FetchRequest(url);
  req.timeout = timeoutMs;
  return new JsonRpcProvider(req, 97, { staticNetwork: true, batchMaxCount: 1 });
}

/**
 * Read-only balance reader that rotates endpoints on failure.
 * 18 Dec 2026: /api/health did 3 fresh getBalance calls per request
 * on the single boot-picked endpoint; when that seed node went slow,
 * every health check 503'd on TIMEOUT and Live mode would not open,
 * even though the bots were funded and other seeds were healthy.
 * One endpoint per call: the caller's retry lands on the next
 * endpoint, a success sticks. Reads only, so no duplicate-broadcast
 * risk; tx sending stays on the single primary provider. Short
 * per-request timeout (default 4s) so a hung node fails fast enough
 * for the retry to matter inside a browser health check.
 */
export function createBalanceReader(
  urls: readonly string[],
  opts: {
    timeoutMs?: number;
    providerFactory?: (url: string, timeoutMs: number) => { getBalance(a: string): Promise<bigint> };
  } = {},
): { getBalance(a: string): Promise<bigint>; currentUrl(): string } {
  if (!urls.length) throw new Error("createBalanceReader: no RPC urls");
  const timeoutMs = opts.timeoutMs ?? 4_000;
  const factory = opts.providerFactory ?? ((u, t) => createBscProvider(u, t));
  const providers = new Map<string, { getBalance(a: string): Promise<bigint> }>();
  let cursor = 0;
  const providerFor = (url: string) => {
    let p = providers.get(url);
    if (!p) { p = factory(url, timeoutMs); providers.set(url, p); }
    return p;
  };
  return {
    currentUrl: () => urls[cursor],
    async getBalance(address: string): Promise<bigint> {
      const idx = cursor; // parallel calls share one endpoint
      try {
        const v = await providerFor(urls[idx]).getBalance(address);
        cursor = idx; // stick to the endpoint that answered
        return v;
      } catch (e) {
        // Advance once per failing wave, not once per parallel call.
        if (cursor === idx) cursor = (idx + 1) % urls.length;
        throw e;
      }
    },
  };
}

/** Retry a plain read (never a tx send) with backoff. */
export async function retryRead<T>(
  label: string,
  fn: () => Promise<T>,
  attempts = 3,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  let last: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < attempts) await sleep(1_000 * i);
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${last instanceof Error ? last.message : String(last)}`);
}
