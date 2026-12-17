# AjoShield BSC testnet deployment — before 22 Dec workshop

Adopted by Alex 16 Dec 2026. Alex moved deploy to tonight 16 Dec 2026
("we are deploying tonight"), ahead of Zama workshop Tuesday 22 Dec
11:00 WAT. No spend.

## Status night of 16 Dec 2026
- [x] Foundry 1.10.1 installed on Alex's PC at ~/.config/.foundry/bin
      (PATH export needed every terminal; /usr/bin/forge is a different
      tool). HCU tests 3/3 on his PC.
- [x] Keystore `ajoshield_deployer` created on Alex's PC. Public
      deployer address: 0xf7cceC9Aa2B823398Bd650c7817Fd775B4168844.
      Balance checked 16 Dec: 0 tBNB.
- [ ] Fund deployer with tBNB (chain 97). Blocked 16 Dec:
      official faucet requires 0.002 BNB on BSC mainnet at the claiming
      address (deployer has none; Alex's other wallet
      0xA4f90805abd6CaE6FD395ca183CE4BF7Cfe51208 holds ~0.00037 BNB,
      also below gate). Do NOT buy BNB. QuickNode needs wallet connect
      and showed low balance; Google Cloud faucet has no BSC testnet;
      Terra Wallet pool 0 tBNB; Chainlink drips LINK only; Telegram
      @bnbchain_official_bot reported not working by Alex 16 Dec.
      Remaining routes: BNB Chain Discord support ticket (link and
      paste text given 16 Dec; official docs confirm up to 0.3 tBNB/day)
      or ask Zama at 22 Dec workshop (not promised). One more
      unverified third-party faucet found 16 Dec night:
      https://faucet.zalalena.com/bsc claims no login, no balance,
      address + captcha only, up to 10 claims/day, 60-min cooldown,
      but does not state amount per claim. Address-paste only; stop
      immediately if it asks to connect a wallet, sign, or pay.
      Discord safety: real support never DMs first and never asks for
      seed phrase, private key, or wallet connection to "verify".
- Gas sizing: deployed bytecode AjoShield 22,661 + AjoTestToken 8,535
  = 31,196 bytes; code deposit alone is ~6.24M gas before constructor
  execution, so a 0.005 tBNB drip cannot deploy both. Aim for at
  least ~0.05 tBNB for deploy plus smoke, 0.3 tBNB ideal.
- [x] Tests green on Alex's PC 16 Dec: Hardhat 8/8, bot-runner 16/16,
      demo UI Playwright e2e 2/2, Foundry HCU 3/3. GitHub main 066352a.

## Update evening 17 Dec 2026
- [x] Holder wallet topped to 0.00241 BNB mainnet, above the 0.002
      official faucet gate. Alex claimed 0.3 tBNB on his phone from
      the official BSC testnet faucet (screenshot 19:11 CET, next
      claim in 24 hours). The 0.3 tBNB went to the holder wallet,
      not the deployer.
- [x] Transfer tBNB on BSC Testnet from holder wallet to deployer
      0xf7cceC9Aa2B823398Bd650c7817Fd775B4168844. Alex added BSC
      Testnet in Trust Wallet and sent it night 17 Dec; he reported
      "Sent" 21:02 CET and the main chat confirmed 0.291 tBNB landed
      on the deployer. Deployment followed same night, see below.
- Discord ticket route no longer needed for funding.

## Deploy: DONE night 17 Dec 2026, parked until workshop
- [x] Deployed from Alex's PC (forge keystore `ajoshield_deployer`).
      First broadcast failed on gas tip below minimum; fixed with
      `--start-fresh --with-gas-price 3000000000
      --priority-gas-price 1000000000`. Block 149063604, chain 97,
      total gas 0.003693757 tBNB.
- [x] AjoTestToken `0xEd2E15B9455552C912C2622269d8cBB8004D94b1`,
      deploy tx
      `0x6b37737f7dafd4a446147e14a7e1af9fe70d4d5384fd9a8b34551794918fd8d6`.
- [x] AjoShield `0x646B80b47483548e2EF4A3254a1257D70A0061A8`,
      deploy tx
      `0x17906e1928c5508c7170612d01d0cd0150cbdce74329af3c444c29e0438ac517`.
- [x] Both `exact_match`-verified on Sourcify (chain 97):
      https://sourcify.dev/#/lookup/0xEd2E15B9455552C912C2622269d8cBB8004D94b1
      https://sourcify.dev/#/lookup/0x646B80b47483548e2EF4A3254a1257D70A0061A8
- [x] Live FHE smoke: `faucetMint(deployer, 500)` tx
      `0xbaf8f3fc8133958434e9500687f9d7a1accd9da2bee9381b36ed6787656df4ec`,
      status success, 150,433 gas, block 149063874. Stored `euint64`
      handle read back non-zero:
      `0x81e0e93762aff77657edd7f3255678c43adc409f5eff00000000000000610500`.
      Proves trivial-encrypt + ACL allow on live coprocessor only;
      external inputs, relayer decryption, settleRound still unproven
      on chain. Do NOT probe `createCircle` on this deployment: it is
      one-time and would burn the fresh circle.
- [x] README deployment record updated. No GitHub push without Alex's
      explicit go.
- [ ] Decide `broadcast/` tracking: `cache/` is gitignored,
      `broadcast/` is not. `broadcast/Deploy.s.sol/97/run-latest.json`
      holds only tx hashes/addresses, safe to commit as public receipt
      or gitignore. Check `git status` on Alex's PC before next commit.
- [ ] After 22 Dec workshop SDK check: smoke one real cycle
      (createCircle, bond, sealed bids, settleRound, decrypt own
      payout), note relayer latency and errors verbatim.

Parked until Zama workshop Tuesday 22 Dec 11:00 WAT. PartGate first:
work Sat 19 Dec, submit Sun 20 Dec.

## Workshop questions (22 Dec 11:00 WAT)
1. Canonical BSC testnet ERC7984ERC20Wrapper/cUSDT addresses; swap from
   AjoTestToken given OpenZeppelin confidential-contracts version clash.
2. Relayer latency for public decryption end to end; one-click auto-poll
   vs two-step demo UX.
3. Per-transaction HCU cap on BSC testnet vs local benchmarks
   (N=4/6/8 all under 20M tx / 5M depth caps locally).
4. Can one participant submit more than one project / track?

Adopted 16 Dec 2026: SDK seeding only. No trivial-encryption subclass,
no private keys in .env, keystore only. Seed/smoke bots encrypt real
external inputs via @fhevm/sdk (verify package/preset at workshop).
January judge UI: fresh circle per judge, 3 bots + judge address.
If CallerNotAllowlisted appears on chain 97, bring deployed addresses
to 22 Dec workshop.

External review checked 16 Dec: fresh-circle-per-judge also fixes static
3-of-4 slot exhaustion. January bot runner: long-lived Node service,
cached SDK client, per-bot nonce queue, rate cap on circle creation.
Bots load V3 keystores in memory (ethers fromEncryptedJson), no .env.
Corrections to pasted commands: our script is script/Deploy.s.sol and
rpc alias is bsc_testnet. @fhevm/sdk vs @zama-fhe/sdk layering claim
unverified locally; confirm exact surface at workshop.

## v2 redeploy: DONE 17 Dec 2026 (live proof below; three smokes remain)

One bundled v2 redeploy (liveness + verifyPotFull + cleanStanding,
plus factory) was broadcast 17 Dec 2026 on Alex's word, ahead of the
22 Dec workshop. Canonical cUSDCMock addresses and HCU caps still to
re-confirm at the workshop.

- [x] Local gates green on Alex's PC 17 Dec: 72/72 total, Hardhat
      17/17, Foundry HCU 9/9, bot-runner 43/43, demo-ui Playwright
      e2e 3/3, clean `live-sdk.bundle.js` build. Branchless settle
      HCU parity 5,004,848 == 5,004,848 (zero-bid/full-pay vs
      varied-bid/shortfall). Worst case final + 3 auto-fills +
      cleanStanding at N=8: 16,922,240 tx / 3,727,032 depth, under
      20M / 5M caps. AjoShield 14,042 B, factory 15,939 B deployed.
- [x] Deployed v2 on chain 97, block 149081032, total paid
      0.007809637 tBNB (7,809,637 gas at 1 gwei):
      AjoTestToken `0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B`,
      tx `0x68dc62aae8776e50613718d7a0fbf388c1077816ac52e82a1c2825ba97bf680e`;
      AjoShield `0x54866Afac9034Cf49a493f9a92C9818F34307De8`,
      tx `0xb6d3b9563d55968c25c9d4130447272b827962516e58fbb67f05f83ba0203dfd`;
      AjoShieldFactory `0x467453E2B7193A0eb0537477F1C7899C83E58c88`,
      tx `0xc8b0e57bd12a03607c8806dbabf535a318fdc532be069796aae49428896f1a97`.
- [x] Sourcify `exact_match` for all three (chain 97):
      https://sourcify.dev/#/lookup/0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B
      https://sourcify.dev/#/lookup/0x54866Afac9034Cf49a493f9a92C9818F34307De8
      https://sourcify.dev/#/lookup/0x467453E2B7193A0eb0537477F1C7899C83E58c88
- [x] Full live v2 round through the factory 17 Dec: session
      `0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A` (factory
      `circleCount = 1`), durations 86,400s, bonding 4/4, 4 sealed
      bids, settle 7,588 ms, `roundSettled[0]=true`,
      `currentRound=1`, public decrypt `potFull=true` (6,526 ms,
      489-byte proof), then on-chain `verifyPotFull(0)` tx
      `0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b`,
      outcome `true`. Winner sealed. Cold encrypt 33,382 ms, warm
      8,920 ms, session + bond 42,788 ms, submissions 31,427 ms.
      Run command carried the new addresses explicitly:
      `AJO_TOKEN_ADDRESS=0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B AJO_FACTORY_ADDRESS=0x467453E2B7193A0eb0537477F1C7899C83E58c88`.
- [x] User-decrypt matrix rerun on v2: own claimable 0 (4,229 ms),
      own bond 50 (3,026 ms); peer bond, own mid-cycle dividend,
      raw slot-13 bid handle, peer claimable all ACL-denied.
- [ ] Liveness live smoke on a short-duration demo circle: one member
      misses the round deadline, settle auto-fills, potFull result
      recorded; separate bonding-expiry circle reclaims bond + surplus.
      (Not exercised by the 86,400s all-submitted live round.)
- [ ] cleanStanding live smoke: complete a short v2 cycle, member
      self-decrypts the one bit, grant to a test verifier address only
      with the permanent-grant warning shown; record tx hashes. Never
      grant to a real lender/verifier as a test. (Skipped in the live
      round by design: session still Active.)
- [ ] cUSDCMock test circle (canonical token mode): USDCMock mint ->
      approve -> wrap -> cUSDCMock `confidentialTransferAndCall`
      deposit -> bond -> sealed bids -> settle -> withdraw. Verify
      silent-zero actual-amount semantics on both deposit and withdraw
      against accounting. Only after these tx hashes exist may README
      or demo copy claim cUSDCMock compatibility or show any badge.
      Re-confirm canonical addresses at the 22 Dec workshop: registry
      `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43`, cUSDCMock
      `0xbD875FBC6048461f703691793049Da082CeF9e78`, USDCMock
      `0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc`. Never use Sepolia
      `0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639` (zero code on 97).
- [ ] Goldsky pipeline (optional): deploy
      `indexing/goldsky-pipeline.yaml` only with a dedicated unfunded
      delegate key; confirm it indexes cUSDCMock decrypted transfers
      for delegated wallets only and cannot read AjoShield internal
      handles. Do not oversell as AjoShield analytics.
- [x] README deployed tables + demo X-Ray panel updated with v2
      addresses/tx hashes, v1 proof kept labelled v1. Freeze after
      submission per standing rules.
