# AjoShield security review (self-audit)

This is a **self-audit / security review by the builder**. It is not an
external audit, not a third-party review, and must never be described
as one. No external auditor has reviewed AjoShield. Treat every claim
below as "checked by the author against tests and live proof", with
the v1/v2 status separation stated explicitly.

Scope: `contracts/AjoShield.sol` circle state machine (4-8 members),
`contracts/AjoTestToken.sol` judge test token, the ERC-7984 token seam
(`IConfidentialToken.sol`), and v2 additions (liveness deadlines,
`verifyPotFull`, `cleanStanding`, factory, canonical cUSDCMock mode,
Goldsky indexing config). v1 and v2 are both live on BSC testnet
(chain 97). v2 deployed 17 Dec 2026 at block 149081032, Sourcify
`exact_match` for token, AjoShield, and factory, with the live round
plus user-decrypt matrix rerun through the factory (session
`0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A`), then factory circle 1
`0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937` ran the full 4-round
cycle to `Phase.Complete` the same day (auto-fill, silent bond
auto-cover, cleanStanding both branches, selective-disclosure grant;
tx hashes in the proof summary below). Still unproven live and not
claimed: a canonical cUSDCMock test circle. Bonding-expiry abort
was proven live the same day on factory circle 3 (below).

## Invariants

1. **Conservation, zero dust.** Total tokens leaving the system equal
   total tokens entering, to the exact base unit. Winning discounts
   not divisible by N-1 return the remainder to the winner instead of
   stranding dust. Proven locally by the zero-dust conservation test
   (silent bond auto-cover and all withdrawals included; sum of
   wallets equals total minted exactly) and the surplus-deposit sweep
   test (over-deposit beyond bond + N x contribution returned by
   `reclaimBond()`, second reclaim moves zero, conservation exact).
2. **Actual-amount crediting.** ERC-7984 confidential transfers
   silently move zero on insufficient balance instead of reverting.
   Deposits therefore credit the actual amount reported by the
   receiver hook, never the requested amount. Withdrawal moves the
   actual amount the token reports. Any token whose silent-zero
   semantics differ breaks this invariant, which is why canonical
   cUSDCMock compatibility is unproven until a live test circle
   settles and withdraws with accounting checked (see below).
3. **Sealed bids forever.** `_roundBid[m]` and `_roundContribution[m]`
   carry no member ACL, not even for the submitter. There is no code
   path that grants decrypt access to a bid or contribution handle.
4. **Sealed winner.** Eligibility is an encrypted `hasWon` flag with
   no ACL for anybody; already-won bids are clamped to zero with
   `FHE.select`. Settlement credits every member's claimable balance
   obliviously in one transaction. There is deliberately no plaintext
   finalize step and no publicly decryptable winner index.
5. **Dividend timing.** Accrued dividend handles become
   member-decryptable only after the final round, so a member cannot
   back-calculate a single round's winning discount from a per-round
   share. Aggregate cycle-end dividend is visible to each member; if
   only one member ever bid desperately, the total hints at it.
6. **Bond-bounded default.** A short contribution is auto-covered
   homomorphically from the member's bond (`min(shortfall, bond)`).
   Default after an early win is capped by the remaining bond, not
   eliminated. Reputation and group enforcement still matter.
7. **No trapped surplus.** After cycle completion, `reclaimBond()`
   sweeps remaining bond and any surplus deposit into claimable,
   zeroing both, so a second reclaim moves zero. Surplus is
   reclaimable at cycle end, not mid-cycle.
8. **Liveness (v2, auto-fill and bonding expiry proven live 17 Dec 2026).** Bonding and each round have
   deadlines. Bonding expiry lets bonded members reclaim bond plus
   surplus if bonding never completes. Round-deadline auto-fill draws
   a missing member's contribution from deposit, then bond, with an
   encrypted zero bid, reusing the normal submission accounting path.
   Early settle with missing submissions still reverts. Who missed a
   round was already public from submission events; auto-fill does
   not hide participation, it prevents a freeze.

## ACL map

| Handle | allowThis | Member allow | Public | Why |
|---|---|---|---|---|
| `_bond[m]` | yes | m only | no | contract auto-covers; member sees own bond |
| `_deposit[m]` | yes | m only | no | own deposit balance |
| `_claimable[m]` | yes | m only | no | winner sees own jump; others see own no-change |
| `_accruedDividend[m]` | yes | m only, after final round | no | prevents per-round discount back-calculation |
| `_hasWon[m]` | yes | nobody | no | winner identity stays sealed |
| `_roundBid[m]` | yes | nobody | no | losing bids sealed forever |
| `_roundContribution[m]` | yes | nobody | no | shortfall/shame protection |
| `potFullProof[round]` | n/a | n/a | yes | public proof the pot filled |
| `_cleanStanding[m]` (v2) | yes | m, plus any verifier m grants | no | one-bit attestation; grant is permanent (below) |
| token balances | token | holder | no | ERC-7984 standard |
| withdraw `moved` | yes | transient to token | no | token pulls actual amount |

### Slot-13 denial (raw storage handle)

ACL denial was tested against the raw storage handle, not only through
the contract's getters: reading the sealed-bid handle directly from
storage (slot 13 in the v1 layout) and attempting decryption is denied
to peer, outsider, and the bid's own submitter. The same denial matrix
passed live on chain 97 on 17 Dec 2026 for the v1 session
`0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb`: judge decrypted own
claimable = 0 and own bond = 50; peer claimable/bond, own mid-cycle
accrued dividend, and the raw slot-13 bid handle were ACL-denied.
Knowing a handle is not decrypt access; the ACL decides. The same
matrix reran live on the v2 factory session
`0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A` 17 Dec 2026, including
raw slot-13 denial, so slot 13 holds for the v2 layout as deployed.

### cleanStanding grant warning (v2)

`FHE.allow` to a verifier is permanent and irrevocable in this ACL
model. `grantStandingProof(verifier)` reveals exactly one bit (clean
standing or not) to that verifier, forever, with no expiry and no
un-grant. It reveals nothing else: no bids, shortfalls, payout round,
or dividend. The value is computed at final settle before
`reclaimBond()` zeroes the bond, stored in a separate handle reclaim
must not touch, and requires both bond untouched
(`FHE.eq(bond, initialBond)`) and initial bond at or above target
(`FHE.ge(initialBond, bondTarget)`), so posting a tiny bond and
paying in full does not fake a clean record. UI and docs must show
the permanent-grant warning before any grant transaction.

## Public proof and verifyPotFull

v1: `potFullProof[round]` is publicly decryptable; the live Round 0
public decrypt returned `potFull=true` with a 489-byte KMS proof.
Anyone can fetch that cleartext and proof from the relayer, but v1
has no on-chain entrypoint verifying the proof, so a sceptic must
trust their own relayer fetch. v2 adds permissionless, idempotent
`verifyPotFull(round, cleartext, proof)` calling
`FHE.checkSignatures` on-chain, reverting on tampered cleartext or a
wrong-round handle. Proven live on v2 17 Dec 2026: session
`0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A`, `verifyPotFull(0)` tx
`0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b`,
outcome `true` anchored on-chain.

## Branchless FHE sequence, not constant gas

Settlement runs the same branchless FHE operation sequence regardless
of encrypted values (winner selection, clamping, auto-cover, dividend
accrual are all `FHE.select`/arithmetic, never plaintext branches on
secrets). That is the honest claim. EVM gas is **not** literally
constant across paths: first-write vs update storage, initialized
checks, and auto-fill counts change gas. Do not claim constant gas;
claim a value-independent FHE operation sequence, evidenced by HCU
measurement.

## HCU margins (v2 remeasured locally 17 Dec 2026)

Caps referenced locally: 20,000,000 HCU per transaction, 5,000,000
depth; confirm BSC testnet caps at the 22 Dec workshop.

| Scenario (v2, local) | tx HCU | depth HCU |
|---|---|---|
| settle N=4 (zero-bid/full-pay) | 5,004,848 | 2,737,032 |
| settle N=4 (varied-bid/shortfall) | 5,004,848 | 2,737,032 |
| settle N=6 | 6,439,176 | 3,151,032 |
| settle N=8 | 7,873,504 | 3,565,032 |
| single autoFill, N=8 | 1,360,160 | 981,032 |
| final settle + cleanStanding, N=8 | 12,841,760 | 3,727,032 |
| final + 3 inline auto-fills + cleanStanding, N=8 | 16,922,240 | 3,727,032 |

Branchless parity is exact at N=4: identical tx HCU across
zero-bid/full-pay and varied-bid/shortfall paths. Worst measured
case sits at 84.6% of the tx cap and 74.5% of the depth cap. Excess
missing members beyond the inline auto-fill guard are pre-filled via
permissionless per-member `autoFill` calls before settle.

## Canonical cUSDCMock risk

BSC testnet (chain 97) canonical addresses, read-only verified
17 Dec 2026, to re-confirm at the 22 Dec workshop: registry
`0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43`, cUSDCMock
`0xbD875FBC6048461f703691793049Da082CeF9e78`, USDCMock
`0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc`. The Sepolia address
`0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639` has zero code on chain 97
and must never be used. Main compatibility risk: whether cUSDCMock
receiver-hook and silent-zero actual-amount semantics match the
ERC-7984 behaviour AjoShield accounting assumes, on both deposit
(`confidentialTransferAndCall`) and withdraw
(`confidentialTransfer`). No compatibility badge or claim until one
live chain-97 cUSDCMock test circle completes with tx hashes
recorded. Wording until then: "cUSDCMock support implemented, live
test pending."

## Goldsky scope

`indexing/goldsky-pipeline.yaml` targets Goldsky Turbo
`zama.decrypted_transfers` on chain_id 97 for the cUSDCMock token.
Honest scope: Goldsky decrypts token transfers for wallets that
delegated decrypt access to its delegate key. It cannot read
AjoShield internal handles (bids, claimable, bond, dividend,
cleanStanding, hasWon); those ACLs never grant Goldsky anything.
The delegate key is readable by the Goldsky platform, so only ever
delegate from a dedicated, unfunded key created for indexing, never
a member wallet holding funds or standing grants. This is token
transfer indexing for delegated wallets, not AjoShield analytics,
and must not be sold as circle insight.

## Honest limits

- Member addresses, membership, transaction timing, submission
  participation, and the fixed contribution target are public. Zama
  encrypts amounts and balances, not addresses or timing.
- The winner knows they won (their own claimable jumps). Social
  inference inside a small circle is out of scope.
- Aggregate dividend at cycle end can hint at desperation if only
  one member ever bid high. Individual rounds stay sealed.
- Withdrawal timing and chosen amounts can partially leak; chunked
  withdrawals help, they do not erase it.
- The bond caps default after an early win; it does not eliminate
  it. A member can still default beyond the bond.
- cleanStanding proves bond-untouched plus bond-at-target for one
  completed circle. It does not prove identity, income, or future
  behaviour, and a grant is permanent.
- AjoTestToken faucet is open by design for judges; it is not a real
  asset. Real-money use needs identity, off-ramp, and compliance
  work this hackathon build does not claim.
- Relayer/KMS availability and latency are external dependencies;
  cold encrypt measured about 44-69s, warm about 9-11s live. Judge
  backends must warm up at boot.
- This self-audit covers design invariants and tested behaviour. It
  is not a formal verification, not an external audit, and not a
  mainnet-readiness certification. Mainnet use would need external
  review, canonical-token live proof, and compliance work.

## Proof status summary

- **Live v1 (chain 97, 17 Dec 2026):** deployment Sourcify
  exact_match, full Round 0 settled on session
  `0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb`, `potFull=true` public
  decrypt (489-byte KMS proof), user-decrypt matrix passed (own
  claimable 0, own bond 50; peer, mid-cycle dividend, slot-13 raw bid
  handle ACL-denied), winner sealed.
- **Live v2 (chain 97, 17 Dec 2026):** deployed block 149081032,
  token `0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B`, AjoShield
  `0x54866Afac9034Cf49a493f9a92C9818F34307De8`, factory
  `0x467453E2B7193A0eb0537477F1C7899C83E58c88`, all Sourcify
  `exact_match`. Factory session `0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A`
  (`circleCount = 1`) settled Round 0, public decrypt `potFull=true`,
  `verifyPotFull(0)` tx `0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b`
  outcome `true`, user-decrypt matrix passed, winner sealed.
- **Live v2 full cycle (chain 97, 17 Dec 2026):** factory circle 1
  `0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937` (180s rounds, create tx
  `0xdd286c2e1362d66703fe1e7f78101a77aa8c1fbfe951196749be34e80ceae1de`)
  completed all 4 rounds, `phase=Complete`, winner rotation sealed.
  Bot1 ghosted Round 1: early settle reverted `RoundNotReady`,
  post-deadline settle tx
  `0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913`
  auto-filled bot1 (`MemberAutoFilled(bot1,1)`,
  `RoundAutoFilled(1,1)`). `verifyPotFull` anchored `true` every
  round (R0 `0xdd7d28717bb638a45130ddc984caeb934c433ef1b4c5226636f31f2bbaa73d28`,
  R1 `0xb24e7cd00a04747b3d43fad4d75f5dc3e3aae97947550cf5a7a59402109304be`,
  R2 `0x11251a16b5758aa7fb5b900d9aaeccfaaa9da3286b06e6c872aa5a79a6149837`,
  R3 `0x7c8e05d69730ef8aef51759057a70d9294dc88e8374b1dda338043ba1d2c4ec2`);
  final settle tx
  `0xbbfe54fd2c60c7d25a3327197e5347082767b0ba37af6ccc156d27fcc80595cb`.
  Silent bond auto-cover proven live: bot3 deposited 410, Round 3
  covered 40 from bond, pot still 400/400. At Complete, judge
  decrypted `cleanStanding=true`, bond 50, dividend 13, claimable
  376; bot3 decrypted `cleanStanding=false`, bond 10. Selective
  disclosure proven live: bot2 ACL-denied on the judge's standing
  before `grantStandingProof(bot2)` tx
  `0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5a5744667`,
  decrypted the one bit `true` after, stayed ACL-denied on
  `bondOf(judge)`.
- **Bonding-expiry abort proven live 17 Dec 2026**, factory circle 3
  `0x9EB697497Fd79815F9Ebe3CdE0b747D68c473299`: judge bonded 1/4
  (deposit 120, bond 50, surplus 70), bot1/bot2/bot3 ghosted; early
  `expireBonding()` reverted `DeadlineNotReached`; post-deadline
  expire tx
  `0xf142594bfecf7f8879910c0cfab6c1a0f42128cf803c9111f655ffab6f802210`
  phase Aborted, `BondingExpired(1)`; reclaim tx
  `0x78c18c49b77a596192b2aedecb1b48ae2a7dab85a788a556f92276a4856d469a`
  claimable 120; withdraw tx
  `0x2449cc8adf71558d26986906c4e42f2af8520e82740c17aa3b48f622c9cf1a76`
  recovered exactly 120/120.
- **Pending:** cUSDCMock test circle,
  Goldsky pipeline run, browser Live Mode load test + bot API
  hosting. None of these is claimed live until its tx hash or run
  record exists.
