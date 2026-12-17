import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Wallet } from "ethers";
import {
  MockFheAdapter,
  ZamaFheSdkAdapter,
  assertHexBytes,
  isAclDenial,
  parseClearBool,
  parseClearUint64,
} from "../src/fheAdapter.js";

const CONTRACT = "0x1111111111111111111111111111111111111111";
const USER = "0x2222222222222222222222222222222222222222";

void describe("fheAdapter", () => {
  void it("real adapter validates before touching the network", async () => {
    const adapter = new ZamaFheSdkAdapter({
      chainId: 97,
      rpcUrl: "https://data-seed-prebsc-1-s1.binance.org:8545",
    });
    await assert.rejects(
      adapter.encryptUint64({ contractAddress: "nope", userAddress: USER, value: 100n }),
      /not a valid address/,
    );
    await assert.rejects(
      adapter.encryptUint64({ contractAddress: CONTRACT, userAddress: USER, value: -1n }),
      /uint64/,
    );
    await assert.rejects(
      adapter.encryptUint64Batch({ contractAddress: CONTRACT, userAddress: USER, values: [] }),
      /at least one/,
    );
    await assert.rejects(adapter.decryptPublicBool("0x1234" as never), /bytes32/);
    const signer = Wallet.createRandom();
    await assert.rejects(
      adapter.decryptUserUint64({
        signer,
        contractAddress: "nope",
        handle: `0x${"11".repeat(32)}`,
      }),
      /not a valid address/,
    );
    await assert.rejects(
      adapter.decryptUserUint64({
        signer,
        contractAddress: CONTRACT,
        handle: `0x${"00".repeat(32)}`,
      }),
      /zero handle/,
    );
  });

  void it("parseClearUint64 and isAclDenial classify strictly", () => {
    assert.equal(parseClearUint64(0n), 0n);
    assert.equal(parseClearUint64(370), 370n);
    assert.equal(parseClearUint64("370"), 370n);
    assert.throws(() => parseClearUint64(undefined), /non-uint64/);
    assert.throws(() => parseClearUint64(-1), /non-uint64/);
    assert.equal(isAclDenial(new Error("NotEntitledError: lacks ACL permission")), true);
    assert.equal(isAclDenial(new Error("request timeout")), false);
    assert.equal(isAclDenial(new Error("relayer exploded")), false);
  });

  void it("mock user decryption: own handle passes, peer ACL-denied", async () => {
    const mock = new MockFheAdapter();
    const judge = Wallet.createRandom();
    const peer = Wallet.createRandom();
    const own = await mock.encryptUint64({
      contractAddress: CONTRACT,
      userAddress: judge.address,
      value: 0n,
    });
    const peerEnc = await mock.encryptUint64({
      contractAddress: CONTRACT,
      userAddress: peer.address,
      value: 370n,
    });
    assert.equal(
      await mock.decryptUserUint64({ signer: judge, contractAddress: CONTRACT, handle: own.handle }),
      0n,
    );
    await assert.rejects(
      mock.decryptUserUint64({ signer: judge, contractAddress: CONTRACT, handle: peerEnc.handle }),
      /NotEntitled/,
    );
  });

  void it("parseClearBool is strict (Boolean('false') trap) and proof bytes validated", () => {
    assert.equal(parseClearBool(true), true);
    assert.equal(parseClearBool("false"), false);
    assert.equal(parseClearBool(0n), false);
    assert.equal(parseClearBool("1"), true);
    assert.throws(() => parseClearBool("yes"), /not a bool/);
    assert.throws(() => parseClearBool(undefined), /not a bool/);
    assert.equal(assertHexBytes("0x1234", "proof"), "0x1234");
    assert.throws(() => assertHexBytes("0x", "proof"), /non-empty/);
    assert.throws(() => assertHexBytes("0x123", "proof"), /non-empty/);
    assert.throws(() => assertHexBytes(undefined, "proof"), /non-empty/);
  });

  void it("mock public bool returns verifyPotFull proof material; mock user bool ACL", async () => {
    const mock = new MockFheAdapter();
    const judge = Wallet.createRandom();
    const peer = Wallet.createRandom();
    const handle = `0x${"ab".repeat(32)}` as const;
    await assert.rejects(mock.decryptPublicBool(handle), /not registered/);
    mock.setMockPublicBool(handle, true);
    const pub = await mock.decryptPublicBool(handle);
    assert.equal(pub.value, true);
    // abi.encode(bool true) = 32-byte word ending in 01.
    assert.equal(pub.abiEncodedClearValues, `0x${"00".repeat(31)}01`);
    assert.match(pub.decryptionProof, /^0x[0-9a-f]{64}$/);
    const own = await mock.encryptUint64({ contractAddress: CONTRACT, userAddress: judge.address, value: 1n });
    const peers = await mock.encryptUint64({ contractAddress: CONTRACT, userAddress: peer.address, value: 1n });
    assert.equal(await mock.decryptUserBool({ signer: judge, contractAddress: CONTRACT, handle: own.handle }), true);
    await assert.rejects(
      mock.decryptUserBool({ signer: judge, contractAddress: CONTRACT, handle: peers.handle }),
      /NotEntitled/,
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
