# AjoShield BSC testnet deployment — before 22 Dec workshop

Adopted by Alex 16 Dec 2026. Target: Monday 21 Dec 2026, after PartGate
submits Sunday 20 Dec, before Zama workshop Tuesday 22 Dec 11:00 WAT.
PartGate and MuxVault voiceover come first. No spend.

## Before deploy day
- [ ] Fresh testnet-only wallet/keystore on Alex's PC (forge keystore).
      Never paste private key or mnemonic in chat. Send only the public
      0x address back.
- [ ] Fund address with tBNB (chain 97). Official faucet gives 0.3 tBNB
      per 24h but may require 0.002 BNB mainnet balance as anti-bot.
      Do NOT buy BNB for this. Alternatives: BNB Chain Discord/Telegram
      faucet bot, or ask at the workshop. No-spend stands.
- [ ] Re-run tests green: Hardhat 5/5, Foundry 3/3, HCU benchmarks noted.

## Deploy (Alex's PC, one step at a time)
- [ ] forge script script/Deploy.s.sol --rpc-url bsc_testnet --broadcast --account <keystore-name>
- [ ] Record AjoTestToken and AjoShield addresses + tx hashes.
- [ ] Verify contracts on testnet.bscscan.com.
- [ ] Smoke one real cycle: createCircle, bond, contributions + sealed
      bids, settleRound, decrypt own payout. Note relayer latency and
      any error states verbatim for workshop questions.
- [ ] Update README with addresses, explorer links, latency notes.
      No GitHub push without Alex's explicit go.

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
