import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CUSDC_MOCK,
  DEPOSIT,
  EXPECTED_JUDGE_CLAIMABLE,
  OLD_FACTORY,
  SEPOLIA_CUSDC_MOCK,
  USDC_MOCK,
  resolveFactoryAddress,
} from "../src/liveCanonicalSmoke.js";
import { expectedJudgeClaimable } from "../src/liveRound.js";

const NEW_FACTORY = "0x1111111111111111111111111111111111111111";

void describe("canonical smoke guards", () => {
  void it("requires an explicit factory, never defaults to the old one", () => {
    assert.throws(() => resolveFactoryAddress({}), /AJO_FACTORY_ADDRESS is required/);
    assert.throws(
      () => resolveFactoryAddress({ AJO_FACTORY_ADDRESS: OLD_FACTORY }),
      /pre-allowTransient/,
    );
    assert.equal(resolveFactoryAddress({ AJO_FACTORY_ADDRESS: NEW_FACTORY }), NEW_FACTORY);
  });

  void it("rejects token addresses passed as the factory", () => {
    for (const addr of [CUSDC_MOCK, USDC_MOCK, SEPOLIA_CUSDC_MOCK]) {
      assert.throws(
        () => resolveFactoryAddress({ AJO_FACTORY_ADDRESS: addr }),
        /not a factory/,
      );
    }
  });

  void it("rejects a non-canonical token pin, accepts the canonical one", () => {
    assert.throws(
      () =>
        resolveFactoryAddress({
          AJO_FACTORY_ADDRESS: NEW_FACTORY,
          AJO_TOKEN_ADDRESS: SEPOLIA_CUSDC_MOCK,
        }),
      /not canonical BSC cUSDCMock/,
    );
    assert.equal(
      resolveFactoryAddress({
        AJO_FACTORY_ADDRESS: NEW_FACTORY,
        AJO_TOKEN_ADDRESS: CUSDC_MOCK,
      }),
      NEW_FACTORY,
    );
  });

  void it("plan math matches the proven faucet round", () => {
    assert.equal(DEPOSIT, 450n);
    // Judge bid 40 vs bots 10/0/30, contribution 100: judge wins 361.
    assert.equal(expectedJudgeClaimable(40n, [10n, 0n, 30n]), EXPECTED_JUDGE_CLAIMABLE);
    assert.equal(EXPECTED_JUDGE_CLAIMABLE, 361n);
  });
});
