# AjoShield full live Round 0 (BSC testnet, chain 97)

Prepared 17 Dec 2026, v2 addresses current. Judge = existing
`ajoshield_deployer` keystore
(0xf7cceC9Aa2B823398Bd650c7817Fd775B4168844). v2 token =
0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B, v2 factory =
0x467453E2B7193A0eb0537477F1C7899C83E58c88. No secrets in chat, ever:
passwords are typed only in your PC terminal (typing may look blank).

## 1. Create bot keystores (once)

```bash
cd ~/ajoshield/bot-runner && npm run create-bots
```

Choose ONE shared bot password (different from deployer password),
type it twice. It prints only bot1/bot2/bot3 public addresses and
three exact funding commands. It refuses to overwrite existing
keystores and never prints a mnemonic or private key.

## 2. Fund bots

Run the three printed `cast send ... --value 0.03ether ...` lines
(one at a time; each asks for the deployer keystore password).
Total 0.09 tBNB from the deployer. Bots need >= 0.015 tBNB each (bot1 >= 0.02: it deploys the fresh AjoShield, upfront check 6.5M gas x 2 gwei = 0.013) to
start; 0.03 covers deploy share, bonding, bids and settle at the
pinned ~1 gwei effective price.

## 3. Run the full round

```bash
cd ~/ajoshield/bot-runner && AJO_TOKEN_ADDRESS=0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B AJO_FACTORY_ADDRESS=0x467453E2B7193A0eb0537477F1C7899C83E58c88 BOT_SHARED_PASSWORD=1 npm run live-round
```

Without `AJO_FACTORY_ADDRESS` the runner direct-deploys instead of
using the factory; that does not prove the factory path. Always
carry both variables for v2 proof runs.

Prompts: deployer password once, shared bot password once.
Then it runs, in order:

1. Balances for judge + bots, fails closed below floor.
2. Cold warmup encrypt (KMS key fetch/verify, ~30-90s) and a
   second warm encrypt timing.
3. Fresh AjoShield deploy + circle [judge, bot1, bot2, bot3],
   bots faucet/deposit/bond.
4. Judge faucet/deposit/bond. Phase must become Active, bonds 4/4.
5. Sealed bids: bots 10/0/30 (public demo defaults), judge 20.
   Override with `BOT_BIDS="10,0,30" JUDGE_BID=20` if wanted.
6. `settleRound()`, checks `roundSettled[0]`, reads
   `potFullProof[0]` handle.
7. Public decrypt of potFullProof, expects `true`, prints latency.
8. EIP-712 user decrypt: judge decrypts own `claimableOf` with the
   judge keystore signer (expected value asserted from the known
   demo bids; defaults = 0, bot3's 30 wins), then the same judge
   signer trying bot1's `claimableOf` must be ACL-denied. An
   inconclusive error (timeout/relayer) fails the check, it does
   not count as denial. Winner stays sealed.

Success line: `[done] LIVE ROUND 0 PASS ajo=0x... potFull=true userDecrypt=pass peer=ACL-denied`.
Send back only that output (addresses, timings, handle). Never send
passwords or keystore files.

## Proven live v2 17 Dec 2026 (chain 97, factory session)

Factory `0x467453E2B7193A0eb0537477F1C7899C83E58c88`, session
`0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A`, token
`0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B`, durations 86,400s,
`roundSettled[0]=true`, `currentRound=1`, factory `circleCount = 1`,
winner sealed.

| Metric | Measured |
|---|---|
| Cold encrypt incl KMS verify | 33,382 ms |
| Warm encrypt (KMS cached) | 8,920 ms |
| Factory session + 3-bot bond | 42,788 ms |
| 4 sealed submissions | 31,427 ms |
| `settleRound()` | 7,588 ms |
| Public decrypt potFullProof[0] | 6,526 ms, `true`, 489-byte proof |
| `verifyPotFull(0)` on-chain | tx `0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b`, outcome `true` |
| User decrypt own claimable / bond | 0 in 4,229 ms / 50 in 3,026 ms |
| ACL denials | peer bond, own dividend, slot-13 bid, peer claimable |

cleanStanding skipped in that session by design (still Active) and
liveness auto-fill not exercised there (86,400s, all submitted);
both were proven live later the same day in the full cycle below.

## Proven live v1 17 Dec 2026 (chain 97, superseded)

Session `0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb`,
`roundSettled[0]=true`, `currentRound=1`, winner sealed.

| Metric | Measured |
|---|---|
| Cold encrypt incl KMS verify | 43,932 ms |
| Warm encrypt (KMS cached) | 8,736 ms |
| Fresh session + 3-bot bond | 49,693 ms |
| 4 sealed submissions | 35,224 ms |
| `settleRound()` | 5,343 ms |
| Public decrypt potFullProof[0] | 6,442 ms, `true`, 489-byte proof |

Settle + public decrypt is ~11.7s, so one-click auto-poll UX is
viable in demo-ui. Only 2/7 public RPCs were healthy in that run;
the startup RPC probe/fallback is already wired into live-round,
server and smoke.

## User-decrypt check on the existing session (no new round)

No transactions, no bot passwords, judge password only:

```bash
cd ~/ajoshield/bot-runner && EXISTING_AJO=0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A EXPECTED_JUDGE_CLAIMABLE=0 EXPECTED_JUDGE_BOND=50 npm run live-round
```

(v1 session `0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb` also still
answers the same check; v2 above is the current proof.)

Peer defaults to bot1 (`PEER_ADDRESS` overrides). Success line:
`[done] USER DECRYPT PASS ajo=0x... judgeClaimable=0 peer=ACL-denied`.

## Top up bot1 before more sessions

bot1 pays createCircle + settleRound on top of its member txs. It
was topped up 17 Dec (0.06 tBNB, then a further 0.05 tBNB before the
v2 deploy) and held 0.124 tBNB at the v2 live round. If it ever
drops near the 0.015 server health floor (`/api/health` 503), top up
from the deployer (one line, deployer password prompt):

```bash
export PATH="$HOME/.config/.foundry/bin:$PATH" && cast send 0x5c6dA4F70fdBE0E265C382B123860e75757f72c8 --value 0.06ether --rpc-url bsc_testnet --account ajoshield_deployer --gas-price 3000000000 --priority-gas-price 1000000000
```

## If it fails

- Below floor: fund the named bot, rerun.
- Gas tip errors should not occur: every tx pins
  maxFeePerGas 2 gwei / maxPriorityFeePerGas 1 gwei plus explicit per-call gasLimit headroom (exact estimates OOG-reverted 17 Dec: deposit limit 557,805 vs 604,836 needed) (BSC testnet
  rejects tip below 0.1 gwei; ethers estimation can propose 1 wei).
- Failure after `[session]` prints: that circle is spent. Rerunning
  creates a fresh circle and re-bonds bots (small tBNB cost); it
  does not resume the old one. Note the ajo address and error.
- `CallerNotAllowlisted` or relayer errors: copy the exact error
  lines and bring them to the 22 Dec Zama workshop.

## Server warmup

`npm run server` now warms KMS keys at boot before listening, so
the first judge never absorbs the cold start in an HTTP request.
`SKIP_FHE_WARMUP=1` disables it (not recommended for judging).
Browser Live Mode needs the same honesty in UI copy:
"First encryption verifies Zama KMS keys (~30-60s); subsequent
bids are fast" (indexedDBStorage caches after first use).


## RPC timeout + deploy OOG fixes (17 Dec evening)

- RPC: endpoints are probed BEFORE password prompts; fastest healthy
  chain-97 seed wins (`[rpc] using ...` line). Per-request timeout 20s
  (ethers default 300s caused the post-password hang), no request
  batching, sequential balance reads with retry. Override with
  `BSC_TESTNET_RPC_URL=...` (fallbacks still probed),
  `BSC_TESTNET_RPC_URLS=a,b,c`, `BSC_TESTNET_RPC_FALLBACK=0`,
  `BSC_TESTNET_RPC_TIMEOUT_MS=20000`.
- Deploy OOG root cause: Hardhat default profile had optimizer OFF, so
  the artifact bot1 deploys is 22,661 B / ~5,068,569 gas, not the
  Forge-optimized 11,196 B / 2,551,313. A 3.2M limit burned all.
  Limit is now 6.5M and the Hardhat default profile has optimizer
  runs=200. Run `npm run compile` in the repo root once so fresh
  deploys go back to ~2.55M gas; the runner warns if the artifact is
  still unoptimized (>16,000 B bytecode).

## Full live cycle smoke (v2 liveness + cleanStanding)

`npm run live-cycle` (`src/liveCycleSmoke.ts`) closes the two live
proofs Round 0 cannot show, in one factory circle on chain 97:
bot1 ghosts Round 1 (early settle must revert `RoundNotReady`,
post-deadline judge settle auto-fills bot1, events asserted,
`verifyPotFull(1)` anchored), and bot3 deposits 410 so Round 3
silently auto-covers 40 from bond. At `Phase.Complete` the judge
decrypts `cleanStanding=true`, bond 50, unlocked dividend 13,
claimable 376; bot3 decrypts `cleanStanding=false`, bond 10;
bot2 is ACL-denied on the judge's standing before
`grantStandingProof(bot2)`, decrypts the one bit after, and stays
denied on `bondOf(judge)`. Grant is permanent, one bit only.
Defaults: v2 token `0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B`,
factory `0x467453E2B7193A0eb0537477F1C7899C83E58c88`,
`AJO_ROUND_DURATION_SEC=180` (min 60; 180 gives the early-settle
proof margin against slow encrypts/RPC, at the cost of a longer
Round 1 wait), `AJO_BOND_DURATION_SEC=600`. Balance floors:
judge/bot2/bot3 >= 0.02 tBNB, bot1 >= 0.04 (factory + settles).

```bash
cd ~/ajoshield/bot-runner && BOT_SHARED_PASSWORD=1 npm run live-cycle
```

Success line: `[done] LIVE CYCLE PASS ... autoFillTx=... finalSettleTx=... grantTx=...`.
Canonical cUSDCMock is not exercised (no faucet).

### Resume after an RPC failure (circle 1, 17 Dec 2026)

The first live run created factory circle 1
`0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937`, settled Round 0,
anchored `verifyPotFull(0)`, submitted 3/4 in Round 1 (bot1
ghosted), proved the early settle reverts `RoundNotReady`, then
died in the deadline wait: its single chosen RPC endpoint timed
out on `getBlock("latest")` three times. The circle is not spent.
Resume it (no new circle, no resubmission of Round 1 bids):

```bash
cd ~/ajoshield/bot-runner && BOT_SHARED_PASSWORD=1 npm run live-cycle-resume
```

`live-cycle-resume` is `AJO_RESUME_AJO=0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937
AJO_RESUME_CIRCLE_ID=1` baked in; for any other circle pass those
env vars to `npm run live-cycle` directly. Resume validates
members/token/targets/bonds/phase/round/submitted flags against
the plan before sending anything, submits only missing planned
bids (bot1 never submits Round 1), anchors settled-but-unverified
rounds, and is idempotent at `Phase.Complete` including an
already-granted standing proof. Balance floors drop to
judge/bot1 >= 0.015, bot2/bot3 >= 0.01 tBNB (no factory/deposit
left). The early-settle revert cannot be re-proven once the
deadline has passed; the resume log says so and does not claim it
(that proof is in the 17 Dec run log). Expect
`[resume] circleId=1 ... currentRound=1 submissionsThisRound=3`,
then `[round 1 AUTO-FILL PASS]`, Rounds 2-3, standing both
branches, grant, and `[done] LIVE CYCLE PASS ... resumedFromRound=1`.

Wait/RPC hardening from that failure: the deadline wait polls
block timestamps across all candidate endpoints (stale samples
discarded) and tolerates RPC failures until a generous overall
timeout; before the post-deadline settle the tx endpoint is
re-probed and signers reconnected if a healthier endpoint wins;
settle/submit failures rotate endpoint and check on-chain state
before any retry, so a tx that landed despite a timeout is adopted,
never blindly resent; `verifyPotFull` anchoring is deferred until
after the next round's bids are in. Failure after `[factory]`
prints no longer spends the circle: rerun with `AJO_RESUME_AJO`
set to the printed ajo address.

## Proven live full cycle 17 Dec 2026 (chain 97, factory circle 1)

`LIVE CYCLE PASS` on circle 1
`0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937` (create tx
`0xdd286c2e1362d66703fe1e7f78101a77aa8c1fbfe951196749be34e80ceae1de`,
roundDuration 180s, bondDuration 600s), resumed from Round 1 after
the first run's RPC timeout (`resumedFromRound=1`; early-settle
`RoundNotReady` revert proven in run 1, not re-claimed in resume).

| Step | Receipt |
|---|---|
| Round 0 settle | `0x4f10237765a5d5b7978396f76400b25ac2dea0b403577ec0e63ed824f6cc8f65`, potFull public decrypt 6,420 ms |
| `verifyPotFull(0)` | `0xdd7d28717bb638a45130ddc984caeb934c433ef1b4c5226636f31f2bbaa73d28`, outcome `true` |
| Round 1 auto-fill settle (bot1 ghosted) | `0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913`, `MemberAutoFilled(bot1,1)` + `RoundAutoFilled(1,1)` |
| `verifyPotFull(1)` | `0xb24e7cd00a04747b3d43fad4d75f5dc3e3aae97947550cf5a7a59402109304be`, public decrypt 4,060 ms |
| Round 2 settle / `verifyPotFull(2)` | `0x4abb06ac91be9487f7090616f63dcd48b922a303b4579bd9d38efbb9b0ea1399` / `0x11251a16b5758aa7fb5b900d9aaeccfaaa9da3286b06e6c872aa5a79a6149837`, public decrypt 3,651 ms |
| Round 3 final settle / `verifyPotFull(3)` | `0xbbfe54fd2c60c7d25a3327197e5347082767b0ba37af6ccc156d27fcc80595cb` / `0x7c8e05d69730ef8aef51759057a70d9294dc88e8374b1dda338043ba1d2c4ec2`, public decrypt 7,212 ms |
| Complete state | `phase=Complete`, `currentRound=4`, winner rotation sealed |
| Judge standing | `cleanStanding=true`, bond 50, unlocked dividend 13, claimable 376 |
| Bot3 standing (40 auto-covered from bond) | `cleanStanding=false`, remaining bond 10 |
| Grant | bot2 ACL-denied pre-grant; `grantStandingProof(bot2)` tx `0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5a5744667`; bot2 decrypted `true` post-grant, ACL-denied on `bondOf(judge)` (473 ms) |

## Bonding-expiry smoke (v2 expireBonding + exact recovery)

`npm run live-bond-expiry` (`src/liveBondExpirySmoke.ts`) proves the
last v2 contract path Round 0 / the full cycle do not exercise, in
one factory circle on chain 97 with a single wallet: only the judge
(`ajoshield_deployer`) bonds, bot1/bot2/bot3 are public ghost
members who never transact. Deposit encryption and `faucetMint(120)`
finish before `createCircle` starts the bond clock; the judge
deposits 120 and posts bond (bond 50, surplus deposit 70), early
`expireBonding()` must revert exactly `DeadlineNotReached()`, and
after `bondDeadline` the judge aborts the circle (`phase=Aborted`,
`BondingExpired(1)` event asserted), reclaims bond + surplus into
claimable 120, and withdraws exactly 120 back to the token wallet
(decrypted token-balance delta asserted, not just the claimable).
Defaults: v2 token `0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B`,
factory `0x467453E2B7193A0eb0537477F1C7899C83E58c88`,
`AJO_BOND_DURATION_SEC=180` (min 120; 45s leaves deposit +
postBond + the early-expire guard no margin on flaky seed RPCs),
`AJO_ROUND_DURATION_SEC=180`. Balance floor: judge >= 0.03 tBNB
(factory create upfront check is 8M gas x 2 gwei = 0.016). Only the
judge keystore password is prompted; no bot passwords.

```bash
cd ~/ajoshield/bot-runner && npm run live-bond-expiry
```

Expect `[guard] early expireBonding() reverted DeadlineNotReached`,
`[BONDING EXPIRED PASS] ... phase=Aborted`, `[RECLAIM PASS]
claimable=120 bond=0 deposit=0`, `[WITHDRAW RECOVERY PASS]
finalClaimable=0 tokenDelta=+120`, and the success line
`[done] LIVE BONDING EXPIRY PASS ... earlyRevert=done-this-run
expireTx=... reclaimTx=... withdrawTx=... recovered=120/120`.
Runtime is roughly 4 minutes (180s bond window plus cold KMS
verify). Canonical cUSDCMock is not exercised (no faucet).

Failure after `[factory]` prints does not spend the circle: resume
from on-chain state with the printed ajo address (no new circle, no
second deposit/withdraw; the stage is classified from the judge's
encrypted bond/deposit/claimable before anything is sent):

```bash
cd ~/ajoshield/bot-runner && AJO_BOND_EXPIRY_RESUME_AJO=<ajo> npm run live-bond-expiry
```

Optional `AJO_BOND_EXPIRY_RESUME_CIRCLE_ID=<id>` carries the factory
id into the logs. Resume balance floor drops to judge >= 0.01 tBNB.
The early-expire revert is only claimed when the run proves it
before the deadline; a resume after the deadline logs
`earlyRevert=not-in-this-run` and the success line reads
`LIVE BONDING EXPIRY RECOVERY PASS`.

Proven live bonding-expiry 17 Dec 2026: factory circle 3
`0x9EB697497Fd79815F9Ebe3CdE0b747D68c473299` (create tx
`0x78ff2ee8b6c0e4429fee451175e7320176bf76e0ed7a6a35a1efbb7e8fb2370b`),
deposit tx `0x0577eca12dd5deb1176aab8d5161881483418ef2b6c33ab6299baec41d426cc1`,
bond tx `0x90c28b31641480f971ff4834a2cee7834d4988998a5630ed48fdad2161a1a313`,
early expire reverted `DeadlineNotReached` (160s left), pre-abort
bond 50 / surplus 70, expire tx
`0xf142594bfecf7f8879910c0cfab6c1a0f42128cf803c9111f655ffab6f802210`
phase Aborted `BondingExpired(1)`, reclaim tx
`0x78c18c49b77a596192b2aedecb1b48ae2a7dab85a788a556f92276a4856d469a`
claimable 120, withdraw tx
`0x2449cc8adf71558d26986906c4e42f2af8520e82740c17aa3b48f622c9cf1a76`
recovered exactly 120/120.
