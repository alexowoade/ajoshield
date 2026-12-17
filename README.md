# AjoShield

**The savings circle where need stays private.**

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

Tests (16 Dec 2026): Hardhat 8/8, Foundry 3/3. Coverage includes the
full 4-member cycle, ACL denial (peer/outsider/submitter cannot decrypt
a sealed bid even with the raw storage handle; peer cannot decrypt
another member's bond; own accrued dividend undecryptable mid-cycle),
a zero-dust conservation invariant (winning bids not divisible by
N-1, silent bond auto-cover, all withdrawals: sum of wallets equals
total minted to the exact base unit), and a surplus-deposit sweep
(over-deposit beyond bond + N × contribution returned by
`reclaimBond()` after the cycle, second reclaim moves zero,
conservation exact including the surplus).

HCU measured for `settleRound` (caps: 20,000,000/tx, 5,000,000 depth):
N=4: 5,004,848 tx / 2,737,032 depth. N=6: 6,439,176 / 3,151,032.
N=8: 7,873,504 / 3,565,032. All under caps; confirm BSC testnet caps
at the 22 Dec workshop.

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
seeds a chain. Bot-runner unit tests: 34/34. See
`bot-runner/README.md` and `bot-runner/LIVE-ROUND.md`.

## Deployed: BSC Testnet (17 Dec 2026)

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
public decrypt 6,442 ms. EIP-712 user decryption (judge own
`claimableOf`, peer ACL-denied) is wired in `liveRound.ts`
(`EXISTING_AJO=...` mode rechecks the settled session with no new
round); its live result is recorded in `bot-runner/LIVE-ROUND.md`
once run. Remaining: browser Live Mode bundle load test + bot API
hosting, then submission packaging.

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
