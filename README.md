# AjoShield — Confidential blind-bid savings circle where urgent need stays secret

> **Get it early in secret, or wait and earn.**

**A savings circle with encrypted bids for early cash, so urgent need stays secret.**

> **Live Demo:** https://ajoshield.pages.dev · **Tests:** 121/121 passing · **BSC Testnet (Chain 97) v2.1 (Sourcify `exact_match`):** Factory `0x8A9D00936E2a55923A3E1C1d9b77f44382B4d4BC` · Isolated Credit Passport `0x3Bc08e928fF8657b31161C1DC62B7da68677CC6f` · Canonical `cUSDCMock` Circle `0xE0ec8Bf99007800800005A9E63393B2f4013E8F0`

Four people save $100 each round into a $400 pot. One takes it each round, until all have had a turn. It's called Ajo in Nigeria, Chit Fund in India, Hui in China, Tanda in Latin America, and ROSCAs globally.

Traditional Ajo and Tanda use fixed turns, while Chit Funds and Hui run open auctions. AjoShield brings encrypted bidding to any circle. Need cash early? Offer a discount: take $360 now and share $40 with the group. The highest discount wins, and patient members earn extra. Bids stay encrypted, so nobody learns who needed cash urgently and no organizer can cheat.

### Under the hood

- Zama FHE compares encrypted bids without opening them
- Losing bids decrypt for nobody, not even the bidder
- Encrypted random tie-break (`FHE.randEuint16`)
- Silent-zero withdrawals (decoy calls never revert, supporting same-schedule cover)
- Silent bond cover for a short month
- Isolated, time-limited, revocable Credit Passport (`AjoCreditPassport`) that proves clean payment and nothing else
- BSC Testnet 97, canonical ERC-7984 `cUSDCMock` (`ConfidentialTokenWrappersRegistry` verified)
- Public `potFull` proof anchored on-chain via `verifyPotFull` (`FHE.checkSignatures`)

**Public circle rules, private personal vulnerability, zero peer ACL.** The winner is never published; member addresses, circle creation and bonding times, fixed contribution and bond amounts, and round timing remain public on-chain.

## Proof, not promises

- Live demo, no wallet needed to try: https://ajoshield.pages.dev
- Try to spy on Round 0 on the live demo: settled hardened proof circle `0xb3830C2cCBc788a7738305f8680441A905E49E61` on BSC Testnet (Chain 97), separate from the live interactive demo.
- Batched bids receipt: `0x3c2e2db19449b27d35c34ac4e1106aa37920b039fd20042765aa9aae6b829239`
- Settle receipt: `0x9fea2ef3ed224126ce3834c1c39e072ca75c0a64ebf3732e4e9060ee13693d03`
- Identical payout envelopes receipt: `0xed24b00d90350712caf30561c85f8b221802acaed9d786bcaa717210b3629657`
- Tests: **121/121** (Hardhat 17/17, Foundry 21/21, bot-runner 79/79, demo e2e 4/4).

## Live proof update, 18 Dec 2026: Chrome Live + canonical cUSDCMock PASS

Both remaining live proofs passed on BSC Testnet (chain 97) on
18 Dec 2026 and were pushed as `355df60`:

1. **Chrome MetaMask Live Round 0 complete** on circle
   `0x7114c5895E9D5A435889ABb7A0AD42edA5212762`: sealed bid 40, 4/4
   sealed entries, settle tx
   `0x5155a8bb4fdc9f4c8fedca394a438fd2e3c74ac9a9a7be0fea2b2f467de6eb28`,
   `potFull=true` anchored by `verifyPotFull` tx
   `0x5243921667530185729ba5910450777df6653954a01e46b46f5cfd33e65e5a65`
   (489-byte KMS proof), own payout decrypted 361, peer peek ACL-denied
   by live KMS, losing bids sealed.
2. **Canonical cUSDCMock Round 0 PASS** on patched factory
   `0x24098cA238b85DE74c96a05729DF6d26b76140C0` (deploy tx
   `0xccfcaa74529cb69150bd822d7069c0409753ef097a212eacd172f45b9b8cbdf4`,
   block 149160166), circle
   `0x0AB70a0E792F8Eda077B2515EC79FB3610cDa84c`, token
   `0xbD875FBC6048461f703691793049Da082CeF9e78`: mint / approve / wrap /
   confidential deposit / bond for all four members, bids 4/4, settle,
   `potFull` public decrypt true, `verifyPotFull(0)` outcome true,
   claimable decrypted 361 and withdrawn to 0 (withdraw tx
   `0x26fd4741650512f02b5a7c104b971f2e712c97a5e54828c8bdc981b78acae181`),
   peer bond / claimable / mid-cycle dividend / raw peer bid ACL-denied,
   winner sealed. Canonical compatibility is therefore proven live on
   chain 97, not merely implemented.

Hosted for judges at https://ajoshield.pages.dev: Cloudflare Pages
serves the website and proxies `/api/*` server-side to the EC2 bot
runner, so Live Mode connects same-origin with no extra link.
Still pending, not claimed: video, X post, Goldsky pipeline run.

## Mechanics

1. **Silent bond auto-cover.** A short contribution is topped up from the
   member's encrypted bond homomorphically (`min(shortfall, bond)`). The
   round clears, nobody knows who had a rough month, until a bond
   exhausts.
2. **Oblivious payout crediting.** Settlement updates every member's
   encrypted claimable balance in one transaction; only the winner's
   jumps. Winner identity is never revealed: eligibility is an encrypted
   `hasWon` flag and already-won bids are clamped to zero with
   `FHE.select`. Outsiders see only `roundSettled` and the public
   `potFull` proof. There is deliberately no plaintext finalize step and
   no publicly decryptable winner index; that would undo oblivious
   payout. (Flagged design decision, not an oversight.)
3. **Cycle-end dividend accrual.** Dividend shares (`FHE.div` by
   plaintext N-1) accrue encrypted and become member-decryptable only
   after the final round, so nobody can back-calculate a round's winning
   discount from their share.

Participation privacy: every member submits every round, zero bids
allowed, so sending a transaction reveals nothing.

## Positioning: a sealed-bid urgency market, not a generic savings circle

Confidential savings vaults and contribution circles already exist as a
category (for example Circux's confidential savings vaults and
contribution circles, Builder Story #3, 27 Nov 2026). AjoShield does
not claim to invent the private circle. Its difference is what happens
inside the circle: a **sealed-bid urgency market**. Each round members
bid the discount they accept to take the pot now; the highest discount
wins, the discount is shared back as dividend, losing bids stay sealed
forever, a short contribution is silently auto-covered from an
encrypted bond, payout is credited obliviously with no public winner,
and (v2, below) a member can prove a clean repayment history without
revealing any bid. The question AjoShield answers is not "can a circle
be private?" but "can urgency be priced without being exposed?"

## v2 upgrades: live on BSC testnet (17 Dec 2026), full cycle complete

v2 was redeployed on BSC testnet (chain 97) at block 149081032 on
17 Dec 2026, all three contracts Sourcify `exact_match`-verified, and
the full live round plus user-decrypt matrix was rerun on v2 through
the factory (session `0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A`, factory `circleCount = 1`):
`potFull=true` public decrypt, on-chain `verifyPotFull(0)` anchored in
tx `0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b`, and EIP-712 user decryption (own
claimable 0, own bond 50; peer claimable/bond, mid-cycle dividend, and
raw slot-13 bid handle ACL-denied), winner sealed. See "Deployed: BSC
Testnet" below for every address and tx hash. The earlier v1 proof
(session `0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb`) stays labelled
v1; v1 has no liveness deadline, no on-chain `checkSignatures`
entrypoint, no cleanStanding attestation, and no factory. Still
Then a second factory
circle (circleId 1, `0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937`,
180s rounds) ran the full 4-round cycle to `Phase.Complete` the same
day: bot1 ghosted Round 1, early settle reverted `RoundNotReady`,
post-deadline settle auto-filled bot1 (tx
`0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913`,
`MemberAutoFilled(bot1,1)` + `RoundAutoFilled(1,1)`), every round's
`potFull=true` was anchored on-chain with `verifyPotFull`, bot3's
Round 3 shortfall was silently auto-covered 40 from bond (bond 50 to
10), and at Complete the judge decrypted `cleanStanding=true` (bond
50, unlocked dividend 13, claimable 376), bot3 decrypted
`cleanStanding=false`, and bot2 was ACL-denied on the judge's
standing before `grantStandingProof(bot2)` (tx
`0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5d5744667`),
decrypted the one bit `true` after, and stayed ACL-denied on
`bondOf(judge)`. Winner rotation sealed. Canonical cUSDCMock and Chrome Live Round 0 both passed live
18 Dec 2026 (see proof update above). Still pending: Goldsky
pipeline run. Judge website is hosted at https://ajoshield.pages.dev, with `/api/*`
proxied server-side to the EC2 bot runner.

1. **Liveness deadline + auto-fill + bonding expiry.** v2 `createCircle`
   takes `roundDuration` and `bondDuration` (seconds; short values such
   as 120s for demo circles, days in production). `bondDeadline` is set
   at creation and `roundDeadline` when a round opens. If the bond
   deadline passes with bonds incomplete, anyone may call
   `expireBonding()`: the circle aborts and bonded members reclaim bond
   plus surplus deposit, so no funds are trapped by a member who never
   bonds. If a round deadline passes with submissions missing,
   `settleRound` auto-fills each non-submitter: contribution drawn from
   deposit first, shortfall auto-covered from bond, bid = encrypted 0,
   reusing the same submission accounting path. Early settle before the
   deadline with missing submissions still reverts. `RoundAutoFilled`
   reports only the count; who missed was already public via submission
   events, and v2 does not pretend otherwise. Worst-case settle HCU
   with auto-fills was remeasured locally at N=8 (final round + 3
   inline auto-fills + cleanStanding: 16,922,240 tx / 3,727,032
   depth, under the 20M / 5M caps). Proven live 17 Dec 2026 on
   factory circle 1 (`0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937`,
   180s rounds): bot1 ghosted Round 1 (3/4 submitted), early settle
   reverted `RoundNotReady`, and post-deadline settle auto-filled
   bot1 in tx
   `0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913`
   with `MemberAutoFilled(bot1,1)` + `RoundAutoFilled(1,1)` events
   and `verifyPotFull(1)` anchored `true` (tx
   `0xb24e7cd00a04747b3d43fad4d75f5dc3e3aae97947550cf5a7a59402109304be`).
   Bonding expiry (`expireBonding`) is not yet proven live.
2. **`verifyPotFull` with `FHE.checkSignatures`.** v1 made
   `potFullProof[round]` publicly decryptable and the relayer returned
   cleartext plus a KMS proof off-chain; v1 had no on-chain entrypoint
   to verify that proof. v2 adds a permissionless, idempotent
   `verifyPotFull(round, cleartext, proof)` that calls
   `FHE.checkSignatures` on-chain (reverting on tampered cleartext or a
   wrong-round handle), so the public pot-full claim is verified by the
   contract itself, not only by whoever fetched the relayer response.
   Proven live on v2 17 Dec 2026: `verifyPotFull(0)` tx
   `0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b` anchored outcome
   `true` on session `0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A`.
3. **`cleanStanding` attestation (one bit, permanent grant).** At final
   settle, before reclaim zeroes the bond, v2 computes an encrypted
   boolean: bond still equals the initial bond **and** the initial bond
   met the bond target
   (`FHE.and(FHE.eq(bond, initialBond), FHE.ge(initialBond, bondTarget))`).
   The member can self-decrypt it, or grant a chosen verifier decrypt
   access with `grantStandingProof(verifier)` after the cycle completes.
   **Warning: an FHE ACL grant is permanent and irrevocable in this ACL
   model. Granting reveals exactly one bit (clean standing or not) to
   that verifier, forever, and nothing else: no bids, no shortfalls, no
   payout round, no dividend. There is no expiry and no un-grant.**
   Pitch: prove a zero-default ajo history to a lender or the next
   circle without revealing how urgently you ever needed the pot.
   Proven live 17 Dec 2026 at `Phase.Complete` on factory circle 1:
   judge decrypted `cleanStanding=true`, bond 50, unlocked dividend
   13, claimable 376; bot3, whose bond silently auto-covered a
   40-unit Round 3 shortfall, decrypted `cleanStanding=false` with
   remaining bond 10. Selective disclosure proven live: bot2 was
   ACL-denied on the judge's standing before the grant, the judge
   sent `grantStandingProof(bot2)` (tx
   `0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5a5744667`),
   bot2 then decrypted exactly the one bit `true` and stayed
   ACL-denied on `bondOf(judge)`.
4. **Canonical cUSDCMock support (proven live 18 Dec 2026).** One real
   chain-97 circle settled in canonical cUSDCMock and withdrew 361 to
   zero; addresses and tx hashes are in the proof update above.
5. **Self-audit doc, HCU proof, Goldsky config.** `docs/SECURITY-AUDIT.md`
   is a self-audit / security review by the builder, never an external
   audit. `indexing/goldsky-pipeline.yaml` configures Goldsky Turbo
   `zama.decrypted_transfers` on chain 97 for cUSDCMock token transfers
   only; it cannot read AjoShield internal handles. The honest
   constant-work claim is: the same branchless FHE operation sequence
   runs regardless of encrypted values; EVM gas is not literally
   constant across paths (first-write vs update, initialized checks).
6. **Factory + BscScan X-Ray panel.** v2 adds a factory that deploys a
   fresh AjoShield per circle and emits
   `CircleCreated(id, ajo, token, members)` as a public registry (UX
   and discoverability value, not core protocol value; clone/proxy use
   needs a `ZamaBscConfig` compatibility check first). The demo UI adds
   a BscScan X-Ray vs Member View split panel built from the real v2
   live proof data, including the completed factory circle 1
   (auto-fill, cleanStanding both branches, grant), with
   canonical cUSDCMock live test passed 18 Dec 2026;
   bonding-expiry abort proven live on factory circle 3.

## Canonical BSC testnet confidential token addresses (chain 97)

Read-only RPC-verified 17 Dec 2026 from the Zama Season 6 page links;
re-confirm at the 22 Dec workshop before sending value.

| Contract | BSC testnet (chain 97) address |
|---|---|
| Confidential token registry | `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43` |
| cUSDCMock (Confidential USDC (Mock), 6 decimals, proxy) | `0xbD875FBC6048461f703691793049Da082CeF9e78` |
| USDCMock (underlying) | `0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc` |

**Sepolia warning:** `0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639` is a
Sepolia cUSDCMock address that circulated in pasted v2 code. On BSC
testnet chain 97 it has zero code. Never use it here.

Wrap flow for a cUSDCMock test circle (judge path, proven live
18 Dec 2026): mint USDCMock (public mint) -> `approve` the wrapper ->
`wrap(address,uint256)` to receive cUSDCMock -> deposit into AjoShield
via `confidentialTransferAndCall`, which credits the actual transferred
amount through the ERC-7984 receiver hook. Withdrawal uses
`token.confidentialTransfer(member, moved)`; the main compatibility
risk was whether cUSDCMock silent-zero semantics return the actual
moved amount exactly like AjoTestToken; the 18 Dec 2026 live circle
proved it (claimable 361 withdrawn to 0). AjoTestToken faucet stays the default
zero-friction judge path; canonical cUSDCMock is a second mode, not a
replacement. **Badge wording now earned by the chain-97 txs above:
"Canonical cUSDCMock Round 0 PASS, live on BSC Testnet."**

See `docs/SECURITY-AUDIT.md` (self-audit) and
`indexing/goldsky-pipeline.yaml` (Goldsky scope and delegate-key
warning).

## Contracts

- `contracts/AjoShield.sol` - circle state machine (4-8 members):
  `createCircle` → `postBond`/`postBondFromDeposit` →
  `submit`/`submitFromDeposit` → `settleRound` (repeat N rounds) →
  `withdraw`, `reclaimBond`. Implements the ERC-7984 receiver hook;
  deposits credit the **actual** transferred amount (ERC-7984 transfers
  silently move zero on insufficient balance, never revert).
- `contracts/AjoTestToken.sol` - minimal ERC-7984-interface test token
  with open `faucetMint` for judges. Why not OpenZeppelin
  confidential-contracts? Checked 16 Dec 2026: latest 0.5.3
  peer-depends on fhevm-solidity 0.11.1, incompatible with resolved
  0.14.9 carrying `ZamaBscConfig`. TODO 22 Dec workshop: canonical BSC
  testnet cUSDT/wrapper addresses and OZ compatibility; swap then.
- `contracts/IConfidentialToken.sol` - token seam. No token address is
  hardcoded; unverified addresses stay TODO, never invented.

Name mapping vs early proposal sketches: joinCircle = createCircle +
postBond, submitRoundEntry = submit, closeRound + finalizeRound =
settleRound in one encrypted step (no plaintext winner reveal needed).

## ACL map

| Handle | allowThis | Member allow | Public | Why |
|---|---|---|---|---|
| `_bond[m]` | yes | m only | no | contract auto-covers; member sees own bond |
| `_deposit[m]` | yes | m only | no | own deposit balance |
| `_claimable[m]` | yes | m only | no | winner sees own jump; others see own no-change |
| `_accruedDividend[m]` | yes | m only, **after final round** | no | prevents per-round discount back-calculation |
| `_hasWon[m]` | yes | **nobody** | no | winner identity stays sealed |
| `_roundBid[m]` | yes | **nobody** | no | losing bids sealed forever |
| `_roundContribution[m]` | yes | **nobody** | no | shortfall/shame protection |
| `potFullProof[round]` | n/a | n/a | **yes** | public proof the pot filled |
| token balances | token | holder | no | ERC-7984 standard |
| withdraw `moved` | yes | transient to token | no | token pulls actual amount |

## Honest threat model

> **v3 Hardening deployed on BSC Testnet (Chain 97, Sourcify `exact_match`, blocks 149666319-149666333):** `AjoShieldFactory` `0xc37A7B8DB950537Eae87e615E7BfeE155d1Bb728` (`isCanonicalToken(cUSDCMock) = true`), `AjoCreditPassport` `0xd0DB3E45277D61573279414e71A859329f0A79F4`, and `AjoShieldRelayer` `0x53E694340aAC062deB1003AF4Fe7252C98594188`. Live canonical hardened circle `0x49aF841d1E200b18B608287a3128d1045F839174` (`createHardenedCircle` tx `0xbd06e003942ecaf08102fab0b0e85eae066ffa6392ffd9e0b06cf33a67ad708d`, `isCanonicalCircle = true`, `HardeningConfigured(2000, 3, 2, 0)`, relayer wired). The live bot API and demo circle remain pinned to the proven v2.1 addresses until bot-runner cutover.

- **Confidential, not anonymous — not a mixer:** Member addresses,
  membership, transaction timing and the fixed `contributionTarget` /
  `bondTarget` are public by design on the v2.1 live contract so anyone
  can verify circle rules before joining (Zama encrypts amounts and
  balances as handles, not addresses). In the hardened proof circle,
  `AjoShieldRelayer.submitRelayedBidsBatch` batches EIP-712 signed bids
  into one atomic transaction, `setStealthRecipient` routes ERC-7984
  payouts to unlinked addresses, and `submitWithZkMembership` provides
  an `IZkMembershipVerifier` hook with nullifier replay protection.
- Each member learns their own claimable change, so the winner knows
  they won; nobody else learns who won from chain data. Social
  inference inside a small circle remains fundamentally out of scope.
- Aggregate dividend total is visible to each member at cycle end; if
  only one member ever offered a large discount for early cash, the
  total can hint at it. Individual rounds and losing bids stay sealed.
  In the hardened proof circle, FHE `maxDiscountBps` caps extreme bids and
  `reserveShift` diverts a slice of the winning discount into
  `_reservePool` (swept at cycle end via `sweepReserve()` with zero
  locked dust).
- Withdrawal timing and amounts chosen can partially leak when members
  withdraw individually. In the hardened proof circle, permissionless
  `distributeRoundBatch()` executes branchless ERC-7984 transfers to
  every member in one transaction (winner receives net payout,
  non-winners receive encrypted zero; 3,048,000 tx HCU at N=8).
- The bond caps default after an early win; it does not eliminate it.
  In the hardened proof circle, `holdbackShift` escrows a slice of early-round
  payouts that auto-slashes after bond exhaustion, and `passportGate`
  zeroes unproven wallets' bids during early rounds using
  `AjoCreditPassport`. Reputation and group enforcement still matter, as
  in real-world savings circles.
- Test token faucet is open by design for judges; it is not a real
  asset. Real-money use needs identity, off-ramp and compliance work
  this hackathon build does not claim.
- Deposits above bond + N × contribution are not locked: after the
  cycle completes, `reclaimBond()` sweeps remaining bond **and** any
  surplus `_deposit` into claimable (zeroing both, so a second reclaim
  moves zero), then `withdraw()` pays it out. Surplus is only
  reclaimable at cycle end, not mid-cycle.
- **Threshold KMS, relayer & measured HCU bounds:** Decryption is a
  two-step trip governed by Zama's 13-actor threshold KMS (public
  `potFull` proofs verified on-chain via `FHE.checkSignatures`; private
  balances decrypted locally via 0-gas EIP-712 browser permits). BSC
  Testnet uses Zama's keyless testnet relayer (self-hostable on
  mainnet). Outbound ERC-7984 transfers use select-to-zero semantics
  and account strictly for the returned moved handle rather than
  assuming revert-on-insufficient. `settleRound()` measures `11.07M`
  total tx HCU / `4.28M` depth HCU at N=8 — reported as measured rather
  than assuming Chain 97 HCU ceilings.

## Verified stack (16 Dec 2026)

- fhevm-solidity 0.14.9 (npm `next` tag; `latest` is 0.13.4),
  `ZamaBscConfig` answers BSC mainnet 56, BSC testnet 97 and local
  31337. BSC testnet coprocessor/ACL/KMS addresses come from the
  library config, not hardcoded here.
- Hardhat 3.25.0 + fhevm hardhat-plugin-v3 0.14.1 (mock helpers).
- Foundry forge 1.10.1 + fhevm-forge 0.14.2 (cleartext stack + HCU
  metering), forge-std v1.11.0.
- Sources: https://docs.zama.org/protocol/solidity-guides ,
  https://github.com/zama-ai/fhevm-hardhat-template ,
  https://www.zama.org/post/zama-developer-program-mainnet-season-6-build-confidential-finance-on-bnb-chain

## Run locally

```sh
npm install
npm run compile
npm test            # Hardhat mock tests
forge test -vv      # Foundry HCU benchmarks (needs Foundry installed)
```

Tests: 121/121 total, Hardhat 17/17, Foundry 21/21,
bot-runner 79/79, demo-ui Playwright e2e 4/4. Coverage includes the
full 4-member cycle, ACL denial (peer/outsider/submitter cannot decrypt
a sealed bid even with the raw storage handle; peer cannot decrypt
another member's bond; own accrued dividend undecryptable mid-cycle),
a zero-dust conservation invariant (winning bids not divisible by
N-1, silent bond auto-cover, all withdrawals: sum of wallets equals
total minted to the exact base unit), and a surplus-deposit sweep
(over-deposit beyond bond + N × contribution returned by
`reclaimBond()` after the cycle, second reclaim moves zero,
conservation exact including the surplus).

HCU measured for v2 `settleRound` (caps: 20,000,000/tx, 5,000,000
depth): N=4: 5,004,848 tx / 2,737,032 depth, identical for
zero-bid/full-pay and varied-bid/shortfall paths (branchless parity).
N=6: 6,439,176 / 3,151,032. N=8: 7,873,504 / 3,565,032. Single
`autoFill` at N=8: 1,360,160 / 981,032. Final settle + cleanStanding
at N=8: 12,841,760 / 3,727,032. Worst case, final + 3 inline
auto-fills + cleanStanding at N=8: 16,922,240 / 3,727,032. All under
caps locally; confirm BSC testnet caps at the 22 Dec workshop.

## Bot runner (fresh circle per judge)

`bot-runner/` holds the keystore-only bot runner built 16 Dec 2026:
masked-prompt V3 keystore loading (no `.env` secrets), per-bot nonce
queues with resync and rate caps, and `createJudgeSession`, which
deploys a fresh AjoShield per judge ([judge, bot1, bot2, bot3]) so no
judge inherits a previous judge's active circle. Bots faucet, deposit
via `confidentialTransferAndCall`, `postBondFromDeposit`, then
`submitFromDeposit` sealed bids per round. Real `@zama-fhe/sdk` 3.9.2
adapter wired 17 Dec 2026 (signerless encrypt + public decrypt,
`node()` transport, bscTestnet preset; EIP-712 user decryption via a
signer-bound instance in the operator live-round script only, never
the shared judge API server). The mock adapter is test-only and never
seeds a chain. Bot-runner unit tests: 79/79. See
`bot-runner/README.md` and `bot-runner/LIVE-ROUND.md`.

## Deployed: BSC Testnet (17 Dec 2026)

v2 token, AjoShield, and factory deployed at block 149081032 for
0.007809637 tBNB total gas, all Sourcify `exact_match`-verified.
Full live v2 Round 0 passed end to end 17 Dec 2026 through the
factory (`circleCount = 1`): factory session
`0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A`, 4-member bonding
(round/bond durations 86,400s), 4 real encrypted bids, homomorphic
`settleRound()` (`roundSettled[0]=true`, `currentRound=1`), live
relayer public decryption `potFull=true` with a 489-byte KMS proof,
then on-chain `verifyPotFull(0)` anchoring outcome `true`, winner
sealed. Measured: cold encrypt 33,382 ms, warm encrypt 8,920 ms,
session + 3-bot bond 42,788 ms, 4 submissions 31,427 ms, settle
7,588 ms, public decrypt 6,526 ms. EIP-712 user decryption on the
same v2 session: judge decrypted own claimable = 0 (4,229 ms) and own
bond = 50 (3,026 ms); peer bond, own mid-cycle accrued dividend, raw
slot-13 sealed-bid handle, and peer claimable were all ACL-denied.
cleanStanding was skipped in that session by design (still Active;
the bit exists only after a completed cycle) and was then proven
live the same day on factory circle 1, below. Bonding-expiry abort
also proven live the same day on factory circle 3, below. Still
Canonical and Chrome Live passed 18 Dec 2026. Judge website is hosted at https://ajoshield.pages.dev, with `/api/*`
proxied server-side to the EC2 bot runner.
Still pending: Goldsky pipeline run.

### Full live cycle: factory circle 1 to Phase.Complete (17 Dec 2026)

Short-duration circle (roundDuration 180s, bondDuration 600s) created
through the factory, tx
`0xdd286c2e1362d66703fe1e7f78101a77aa8c1fbfe951196749be34e80ceae1de`,
ajo `0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937`. The run was
interrupted by an RPC timeout during the Round 1 deadline wait and
resumed from on-chain state (`npm run live-cycle-resume`); the
early-settle `RoundNotReady` revert was proven in the first run,
before the deadline passed, and is not re-claimed from the resume.

| Round | Settle tx | `verifyPotFull` tx (outcome `true`) | Public decrypt |
|---|---|---|---|
| 0 | `0x4f10237765a5d5b7978396f76400b25ac2dea0b403577ec0e63ed824f6cc8f65` | `0xdd7d28717bb638a45130ddc984caeb934c433ef1b4c5226636f31f2bbaa73d28` | `potFull=true`, 6,420 ms, 489-byte proof |
| 1 (bot1 ghosted, auto-fill) | `0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913` | `0xb24e7cd00a04747b3d43fad4d75f5dc3e3aae97947550cf5a7a59402109304be` | `potFull=true`, 4,060 ms, 489-byte proof |
| 2 | `0x4abb06ac91be9487f7090616f63dcd48b922a303b4579bd9d38efbb9b0ea1399` | `0x11251a16b5758aa7fb5b900d9aaeccfaaa9da3286b06e6c872aa5a79a6149837` | `potFull=true`, 3,651 ms, 489-byte proof |
| 3 (final) | `0xbbfe54fd2c60c7d25a3327197e5347082767b0ba37af6ccc156d27fcc80595cb` | `0x7c8e05d69730ef8aef51759057a70d9294dc88e8374b1dda338043ba1d2c4ec2` | `potFull=true`, 7,212 ms, 489-byte proof |

Round 1 detail: 3/4 submitted (bot1 ghosted), deadline 1797548502,
early settle reverted `RoundNotReady`, post-deadline settle emitted
`MemberAutoFilled(bot1,1)` + `RoundAutoFilled(1,1)`. Round 3 detail:
bot3 had deposited 410 (50 bond + 360), so the final round silently
auto-covered 40 from bot3's encrypted bond and the pot still cleared
400/400. Final state `phase=Complete`, `currentRound=4`, winner
rotation sealed. At Complete: judge decrypted `cleanStanding=true`,
bond 50, unlocked dividend 13, claimable 376; bot3 decrypted
`cleanStanding=false`, remaining bond 10. Selective disclosure:
bot2 ACL-denied on `cleanStandingOf(judge)` before the grant;
`grantStandingProof(bot2)` tx
`0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5a5744667`
(permanent one-bit grant); bot2 then decrypted `true` and stayed
ACL-denied on `bondOf(judge)` (473 ms).

### Bonding-expiry abort live: factory circle 3 (17 Dec 2026)

Single-wallet smoke (`npm run live-bond-expiry`): factory circle 3
`0x9EB697497Fd79815F9Ebe3CdE0b747D68c473299` (create tx
`0x78ff2ee8b6c0e4429fee451175e7320176bf76e0ed7a6a35a1efbb7e8fb2370b`,
bondDuration 180s), judge deposited 120 (tx
`0x0577eca12dd5deb1176aab8d5161881483418ef2b6c33ab6299baec41d426cc1`)
and bonded 1/4 (tx
`0x90c28b31641480f971ff4834a2cee7834d4988998a5630ed48fdad2161a1a313`)
while bot1/bot2/bot3 ghosted. Early `expireBonding()` reverted
`DeadlineNotReached` with 160s left; pre-abort decrypt bond 50,
surplus deposit 70, claimable 0. After the deadline,
`expireBonding()` tx
`0xf142594bfecf7f8879910c0cfab6c1a0f42128cf803c9111f655ffab6f802210`
set `phase=Aborted` and emitted `BondingExpired(1)`.
`reclaimBond()` tx
`0x78c18c49b77a596192b2aedecb1b48ae2a7dab85a788a556f92276a4856d469a`
swept bond + surplus to claimable 120 (bond 0, deposit 0), and
`withdraw(120)` tx
`0x2449cc8adf71558d26986906c4e42f2af8520e82740c17aa3b48f622c9cf1a76`
recovered exactly 120/120 (final claimable 0, token balance 0 to 120).

| Item | Value |
|---|---|
| Network / block | BSC Testnet (chain ID 97), block 149081032 |
| AjoTestToken (v2) | `0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B` ([Sourcify exact_match](https://sourcify.dev/#/lookup/0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B), [BscScan](https://testnet.bscscan.com/address/0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B)) |
| AjoTestToken deploy tx | `0x68dc62aae8776e50613718d7a0fbf388c1077816ac52e82a1c2825ba97bf680e` (1,142,444 gas) |
| AjoShield (v2) | `0x54866Afac9034Cf49a493f9a92C9818F34307De8` ([Sourcify exact_match](https://sourcify.dev/#/lookup/0x54866Afac9034Cf49a493f9a92C9818F34307De8), [BscScan](https://testnet.bscscan.com/address/0x54866Afac9034Cf49a493f9a92C9818F34307De8)) |
| AjoShield deploy tx | `0xb6d3b9563d55968c25c9d4130447272b827962516e58fbb67f05f83ba0203dfd` (3,166,886 gas) |
| AjoShieldFactory | `0x467453E2B7193A0eb0537477F1C7899C83E58c88` ([Sourcify exact_match](https://sourcify.dev/#/lookup/0x467453E2B7193A0eb0537477F1C7899C83E58c88), [BscScan](https://testnet.bscscan.com/address/0x467453E2B7193A0eb0537477F1C7899C83E58c88)) |
| Factory deploy tx | `0xc8b0e57bd12a03607c8806dbabf535a318fdc532be069796aae49428896f1a97` (3,500,307 gas) |
| Live v2 factory session (circle 0) | `0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A` |
| Completed live cycle (circle 1) | `0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937`, `Phase.Complete`, auto-fill tx `0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913`, grant tx `0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5a5744667` |
| `potFullProof[0]` handle | `0x0d1b41b669588c4efb16c792ee1d6b1cfe7bdc7229ff00000000000000610000`, publicly decrypted `true` |
| `verifyPotFull(0)` tx | [`0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b`](https://testnet.bscscan.com/tx/0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b), outcome `true` |

## Deployed: BSC Testnet v1 (17 Dec 2026, superseded by v2 above)

Both contracts are live on BSC Testnet (chain ID 97), deployed at block
149063604 for 0.003693757 tBNB total gas, and `exact_match`-verified on
Sourcify. A live FHE smoke (`faucetMint`) succeeded on chain 97 and
stored a non-zero `euint64` handle.

Full live Round 0 passed end to end 17 Dec 2026 on chain 97: fresh
session `0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb`, 4-member
bonding, 4 real encrypted bids, homomorphic `settleRound()`
(`roundSettled[0]=true`, `currentRound=1`), and live relayer public
decryption `potFull=true` with a 489-byte KMS proof, winner sealed.
Measured: cold encrypt 43,932 ms, warm encrypt 8,736 ms, session +
3-bot bond 49,693 ms, 4 submissions 35,224 ms, settle 5,343 ms,
public decrypt 6,442 ms. EIP-712 user decryption was then proven live on that same session
17 Dec 2026: judge decrypted own claimable = 0 and own bond = 50;
peer claimable/bond, own mid-cycle accrued dividend, and the raw
sealed-bid storage handle (slot 13) were all ACL-denied as expected.
That v1 check is done, not pending, and was rerun on v2 above.

| Item | Value |
|---|---|
| Network / block | BSC Testnet (chain ID 97), block 149063604 |
| AjoTestToken | `0xEd2E15B9455552C912C2622269d8cBB8004D94b1` ([Sourcify exact_match](https://sourcify.dev/#/lookup/0xEd2E15B9455552C912C2622269d8cBB8004D94b1), [BscScan](https://testnet.bscscan.com/address/0xEd2E15B9455552C912C2622269d8cBB8004D94b1)) |
| AjoTestToken deploy tx | `0x6b37737f7dafd4a446147e14a7e1af9fe70d4d5384fd9a8b34551794918fd8d6` |
| AjoShield | `0x646B80b47483548e2EF4A3254a1257D70A0061A8` ([Sourcify exact_match](https://sourcify.dev/#/lookup/0x646B80b47483548e2EF4A3254a1257D70A0061A8), [BscScan](https://testnet.bscscan.com/address/0x646B80b47483548e2EF4A3254a1257D70A0061A8)) |
| AjoShield deploy tx | `0x17906e1928c5508c7170612d01d0cd0150cbdce74329af3c444c29e0438ac517` |
| Live FHE smoke tx (`faucetMint`) | `0xbaf8f3fc8133958434e9500687f9d7a1accd9da2bee9381b36ed6787656df4ec` (150,433 gas) |
| Stored chain 97 `euint64` handle | `0x81e0e93762aff77657edd7f3255678c43adc409f5eff00000000000000610500` |

## Workshop questions, 22 Dec 11:00 WAT

1. Canonical BSC testnet ERC7984ERC20Wrapper/cUSDT addresses?
2. Relayer latency for public decryption end to end (demo UX)?
3. Per-transaction HCU cap on BSC testnet (max circle size)?
4. OpenZeppelin confidential-contracts vs fhevm-solidity 0.14?
