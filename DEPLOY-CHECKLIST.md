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
