import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GAS_LIMITS, BSC_TESTNET_GAS } from "../src/runner.js";
import { MIN_BOT1_WEI } from "../src/liveRound.js";
import {
  createBalanceReader,
  DEFAULT_RPC_URLS,
  pickRpcUrl,
  probeRpc,
  resolveRpcUrls,
  retryRead,
  rpcTimeoutMs,
  type RpcFetch,
} from "../src/rpc.js";

const okFetch = (delayMs: number): RpcFetch => async (_url, init) => {
  await new Promise((r) => setTimeout(r, delayMs));
  const method = JSON.parse(String(init.body)).method;
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: method === "eth_chainId" ? "0x61" : "0x123" }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
};

void describe("rpc selection", () => {
  it("defaults to Binance seeds first, publicnode last", () => {
    assert.match(DEFAULT_RPC_URLS[0], /data-seed-prebsc-1-s1\.binance\.org/);
    assert.match(DEFAULT_RPC_URLS.at(-1)!, /publicnode/);
    assert.deepEqual(resolveRpcUrls({}), [...DEFAULT_RPC_URLS]);
  });

  it("env primary keeps fallbacks unless disabled; list replaces", () => {
    const urls = resolveRpcUrls({ BSC_TESTNET_RPC_URL: "https://example.test/rpc" });
    assert.equal(urls[0], "https://example.test/rpc");
    assert.ok(urls.length > 1);
    assert.deepEqual(
      resolveRpcUrls({ BSC_TESTNET_RPC_URL: "https://example.test/rpc", BSC_TESTNET_RPC_FALLBACK: "0" }),
      ["https://example.test/rpc"],
    );
    assert.deepEqual(resolveRpcUrls({ BSC_TESTNET_RPC_URLS: "https://a.test, https://b.test" }), [
      "https://a.test",
      "https://b.test",
    ]);
  });

  it("timeout env defaults 20s and floors at 1s", () => {
    assert.equal(rpcTimeoutMs({}), 20_000);
    assert.equal(rpcTimeoutMs({ BSC_TESTNET_RPC_TIMEOUT_MS: "5000" }), 5_000);
    assert.equal(rpcTimeoutMs({ BSC_TESTNET_RPC_TIMEOUT_MS: "10" }), 20_000);
  });

  it("probe rejects wrong chain", async () => {
    const bad: RpcFetch = async () =>
      new Response(JSON.stringify({ result: "0x38" }), { status: 200 });
    await assert.rejects(probeRpc("https://x.test", 1_000, bad), /expected 0x61/);
  });

  it("pickRpcUrl chooses fastest healthy, skips dead", async () => {
    const fetchFn: RpcFetch = async (url, init) => {
      if (url.includes("dead")) throw new Error("connect timeout");
      return okFetch(url.includes("slow") ? 60 : 5)(url, init);
    };
    const picked = await pickRpcUrl(["https://dead.test", "https://slow.test", "https://fast.test"], {
      fetchFn,
    });
    assert.equal(picked, "https://fast.test");
  });

  it("pickRpcUrl fails listing every endpoint", async () => {
    const fetchFn: RpcFetch = async () => {
      throw new Error("boom");
    };
    await assert.rejects(pickRpcUrl(["https://a.test"], { fetchFn }), /No healthy BSC testnet RPC/);
  });

  it("retryRead retries then succeeds, and gives up after attempts", async () => {
    let n = 0;
    const v = await retryRead("x", async () => {
      if (++n < 3) throw new Error("timeout");
      return 42;
    }, 3, async () => {});
    assert.equal(v, 42);
    await assert.rejects(
      retryRead("y", async () => { throw new Error("down"); }, 2, async () => {}),
      /failed after 2 attempts/,
    );
  });

  it("balance reader rotates endpoint on failure, sticks on success", async () => {
    const seen: string[] = [];
    const reader = createBalanceReader(["https://dead.test", "https://good.test"], {
      providerFactory: (url) => ({
        getBalance: async () => {
          seen.push(url);
          if (url.includes("dead")) throw new Error("request timeout (code=TIMEOUT)");
          return 123n;
        },
      }),
    });
    await assert.rejects(reader.getBalance("0xabc"), /TIMEOUT/);
    assert.equal(reader.currentUrl(), "https://good.test"); // advanced
    assert.equal(await reader.getBalance("0xabc"), 123n); // retry lands on good
    assert.equal(await reader.getBalance("0xabc"), 123n); // sticks
    assert.deepEqual(seen, ["https://dead.test", "https://good.test", "https://good.test"]);
  });

  it("deploy limit covers unoptimized artifact and bot1 upfront", () => {
    // Unoptimized Hardhat artifact eth_estimateGas measured 5,068,569.
    assert.ok(GAS_LIMITS.deployAjo >= 6_000_000n, `deployAjo ${GAS_LIMITS.deployAjo}`);
    const upfront = GAS_LIMITS.deployAjo * BSC_TESTNET_GAS.maxFeePerGas;
    assert.equal(upfront, 13_000_000_000_000_000n); // 0.013 tBNB
    assert.ok(MIN_BOT1_WEI > upfront, "bot1 floor must exceed deploy upfront check");
  });
});
