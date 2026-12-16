import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MockFheAdapter, ZamaFheSdkAdapter } from "../src/fheAdapter.js";

const CONTRACT = "0x1111111111111111111111111111111111111111";
const USER = "0x2222222222222222222222222222222222222222";

void describe("fheAdapter", () => {
  void it("real adapter is a stub that refuses live use until the workshop", async () => {
    const adapter = new ZamaFheSdkAdapter({
      chainId: 97,
      rpcUrl: "https://data-seed-prebsc-1-s1.binance.org:8545",
    });
    await assert.rejects(adapter.init(), /stub until the 22 Dec 2026 Zama workshop/);
    await assert.rejects(
      adapter.encryptUint64({ contractAddress: CONTRACT, userAddress: USER, value: 100n }),
      /stub until the 22 Dec 2026 Zama workshop/,
    );
  });

  void it("mock adapter is deterministic and binds handle to contract, user, value", async () => {
    const mock = new MockFheAdapter();
    const a = await mock.encryptUint64({ contractAddress: CONTRACT, userAddress: USER, value: 60n });
    const b = await mock.encryptUint64({ contractAddress: CONTRACT, userAddress: USER, value: 60n });
    const otherValue = await mock.encryptUint64({
      contractAddress: CONTRACT,
      userAddress: USER,
      value: 61n,
    });
    assert.equal(a.handle, b.handle);
    assert.notEqual(a.handle, otherValue.handle);
    assert.match(a.handle, /^0x[0-9a-f]{64}$/);
    assert.match(a.inputProof, /^0x[0-9a-f]{64}$/);
  });

  void it("mock batch returns one handle per value under one proof", async () => {
    const mock = new MockFheAdapter();
    const batch = await mock.encryptUint64Batch({
      contractAddress: CONTRACT,
      userAddress: USER,
      values: [100n, 0n, 45n],
    });
    assert.equal(batch.handles.length, 3);
    assert.equal(new Set(batch.handles).size, 3);
    assert.match(batch.inputProof, /^0x[0-9a-f]{64}$/);
  });

  void it("rejects values outside uint64 and bad addresses", async () => {
    const mock = new MockFheAdapter();
    await assert.rejects(
      mock.encryptUint64({ contractAddress: CONTRACT, userAddress: USER, value: -1n }),
      /uint64/,
    );
    await assert.rejects(
      mock.encryptUint64({ contractAddress: CONTRACT, userAddress: USER, value: 1n << 64n }),
      /uint64/,
    );
    await assert.rejects(
      mock.encryptUint64({ contractAddress: "nope", userAddress: USER, value: 1n }),
      /not a valid address/,
    );
  });
});
