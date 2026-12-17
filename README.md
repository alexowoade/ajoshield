# AjoShield

**The sealed-bid urgency market inside the savings circle where need stays private.**

Ajo in Lagos, tanda in Texas, sou-sou in Toronto, pardner in London. Same
circle, same private need. Built for the BNB Chain Privacy Hackathon,
Zama track (confidential finance on BNB Smart Chain testnet). Submit by
16 Jan 2027 00:59 WAT.

Each round, every member submits an encrypted contribution and a sealed
discount bid: the discount they accept to take the pot now (discount =
interest, shared-back discount = dividend, pot = credit, bond =
collateral). Highest discount wins, losing bids stay sealed forever, so
nobody learns who needed money urgently.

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

## v2 upgrades: live on BSC testnet (17 Dec 2026), three smokes still pending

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
pending live, not claimed: liveness auto-fill / bonding-expiry smoke
(the v2 live round ran with 86,400s durations and all members
submitted), cleanStanding after a completed v2 cycle (the live
session is still Active, so the check was skipped by design), and a
canonical cUSDCMock test circle.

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
   depth, under the 20M / 5M caps). Live auto-fill smoke on a
   short-duration circle is still pending.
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
   cleanStanding exists only after a completed v2 cycle; the live v2
   session is still Active (Round 0 of 4 settled), so it is not a
   readable value today. Completed-cycle live smoke still pending.
4. **Canonical cUSDCMock support (unproven live, no badge yet).** See
   the canonical-address section below. Compatibility is expected via
   the existing ERC-7984 receiver hook, but it is **not** claimed until
   one real chain-97 test circle settles in cUSDCMock and the tx hashes
   are recorded here. No "works with cUSDCMock" badge before that tx.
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
   live proof data, with still-pending items (cleanStanding,
   liveness smoke, cUSDCMock live test) labelled pending.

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

Wrap flow for a cUSDCMock test circle (judge path, live test still
pending): mint USDCMock (public mint) -> `approve` the wrapper ->
`wrap(address,uint256)` to receive cUSDCMock -> deposit into AjoShield
via `confidentialTransferAndCall`, which credits the actual transferred
amount through the ERC-7984 receiver hook. Withdrawal uses
`token.confidentialTransfer(member, moved)`; the main compatibility
risk is whether cUSDCMock silent-zero semantics return the actual moved
amount exactly like AjoTestToken, which the live test circle must prove
before any compatibility claim. AjoTestToken faucet stays the default
zero-friction judge path; canonical cUSDCMock is a second mode, not a
replacement. **Badge wording until a chain-97 tx exists:
"cUSDCMock support implemented, live test pending" - never a verified
or live badge.**

See `docs/SECURITY-AUDIT.md` (self-audit) and
`indexing/goldsky-pipeline.yaml` (Goldsky scope and delegate-key
warning).

## Contracts

- `contracts/AjoShield.sol` — circle state machine (4-8 members):
  `createCircle` → `postBond`/`postBondFromDeposit` →
  `submit`/`submitFromDeposit` → `settleRound` (repeat N rounds) →
  `withdraw`, `reclaimBond`. Implements the ERC-7984 receiver hook;
  deposits credit the **actual** transferred amount (ERC-7984 transfers
  silently move zero on insufficient balance, never revert).
- `contracts/AjoTestToken.sol` — minimal ERC-7984-interface test token
  with open `faucetMint` for judges. Why not OpenZeppelin
  confidential-contracts? Checked 16 Dec 2026: latest 0.5.3
  peer-depends on fhevm-solidity 0.11.1, incompatible with resolved
  0.14.9 carrying `ZamaBscConfig`. TODO 22 Dec workshop: canonical BSC
  testnet cUSDT/wrapper addresses and OZ compatibility; swap then.
- `contracts/IConfidentialToken.sol` — token seam. No token address is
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

- Member addresses, membership, transaction timing and the fixed
  contribution target are public. Zama encrypts amounts and balances,
  not addresses.
- Each member learns their own claimable change, so the winner knows
  they won; nobody else learns who won from chain data. Social
  inference inside a small circle is out of scope.
- Aggregate dividend total is visible to each member at cycle end; if
  only one member ever bid desperately, the total hints at it.
  Individual rounds and losing bids stay sealed.
- Withdrawal timing and amounts chosen can partially leak; chunked
  withdrawals help, they do not erase it.
- The bond caps default after an early win; it does not eliminate it.
  Reputation and group enforcement still matter, as in real ajo.
- Test token faucet is open by design for judges; it is not a real
  asset. Real-money use needs identity, off-ramp and compliance work
  this hackathon build does not claim.
- Deposits above bond + N × contribution are not locked: after the
  cycle completes, `reclaimBond()` sweeps remaining bond **and** any
  surplus `_deposit` into claimable (zeroing both, so a second reclaim
  moves zero), then `withdraw()` pays it out. Surplus is only
  reclaimable at cycle end, not mid-cycle.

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

Tests (17 Dec 2026, v2): 72/72 total, Hardhat 17/17, Foundry HCU 9/9,
bot-runner 43/43, demo-ui Playwright e2e 3/3. Coverage includes the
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
seeds a chain. Bot-runner unit tests: 43/43. See
`bot-runner/README.md` and `bot-runner/LIVE-ROUND.md`.

## Deployed: BSC Testnet v2 (17 Dec 2026, current)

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
cleanStanding was skipped by design: the session is still Active and
the bit exists only after a completed cycle. Still pending live:
liveness auto-fill / bonding-expiry smoke, cleanStanding
completed-cycle smoke, canonical cUSDCMock test circle, browser Live
Mode load test + bot API hosting.

| Item | Value |
|---|---|
| Network / block | BSC Testnet (chain ID 97), block 149081032 |
| AjoTestToken (v2) | `0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B` ([Sourcify exact_match](https://sourcify.dev/#/lookup/0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B), [BscScan](https://testnet.bscscan.com/address/0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B)) |
| AjoTestToken deploy tx | `0x68dc62aae8776e50613718d7a0fbf388c1077816ac52e82a1c2825ba97bf680e` (1,142,444 gas) |
| AjoShield (v2) | `0x54866Afac9034Cf49a493f9a92C9818F34307De8` ([Sourcify exact_match](https://sourcify.dev/#/lookup/0x54866Afac9034Cf49a493f9a92C9818F34307De8), [BscScan](https://testnet.bscscan.com/address/0x54866Afac9034Cf49a493f9a92C9818F34307De8)) |
| AjoShield deploy tx | `0xb6d3b9563d55968c25c9d4130447272b827962516e58fbb67f05f83ba0203dfd` (3,166,886 gas) |
| AjoShieldFactory | `0x467453E2B7193A0eb0537477F1C7899C83E58c88` ([Sourcify exact_match](https://sourcify.dev/#/lookup/0x467453E2B7193A0eb0537477F1C7899C83E58c88), [BscScan](https://testnet.bscscan.com/address/0x467453E2B7193A0eb0537477F1C7899C83E58c88)) |
| Factory deploy tx | `0xc8b0e57bd12a03607c8806dbabf535a318fdc532be069796aae49428896f1a97` (3,500,307 gas) |
| Live v2 factory session | `0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A` (factory `circleCount = 1`) |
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
