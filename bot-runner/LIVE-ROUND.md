# AjoShield full live Round 0 (BSC testnet, chain 97)

Prepared 17 Dec 2026. Judge = existing `ajoshield_deployer` keystore
(0xf7cceC9Aa2B823398Bd650c7817Fd775B4168844). Token =
0xEd2E15B9455552C912C2622269d8cBB8004D94b1. No secrets in chat, ever:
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
cd ~/ajoshield/bot-runner && BOT_SHARED_PASSWORD=1 npm run live-round
```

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

## Proven live 17 Dec 2026 (chain 97)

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
cd ~/ajoshield/bot-runner && EXISTING_AJO=0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb EXPECTED_JUDGE_CLAIMABLE=0 npm run live-round
```

Peer defaults to bot1 (`PEER_ADDRESS` overrides). Success line:
`[done] USER DECRYPT PASS ajo=0x... judgeClaimable=0 peer=ACL-denied`.

## Top up bot1 before more sessions

bot1 pays fresh deploy + createCircle + settleRound on top of its
member txs. After the 17 Dec round it held ~0.0142 tBNB, below the
0.015 server health floor (`/api/health` 503). Top up 0.06 tBNB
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
