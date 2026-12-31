# AjoShield bot runner

Keystore-only bot runner for fresh-circle-per-judge demo sessions.
Built 16 Dec 2026 against the real contract ABI. No `.env` secrets,
ever: bot keys live in encrypted V3 keystores, environment variables
carry only public values (RPC URL, contract addresses).

## Why fresh deployment per judge

`AjoShield` holds one circle per deployment (`createCircle` runs once,
members fixed). A static 3-of-4 circle dies after the first judge
fills slot 4. So each session deploys a fresh `AjoShield`, creates a
`[judge, bot1, bot2, bot3]` circle, and the bots faucet, deposit and
bond. Every judge gets a clean Round 0.

## Flow (real signatures only)

```text
deploy AjoShield                                  (bot1, via its queue)
createCircle([judge, bot1, bot2, bot3], 100, 50, token)
per bot:  token.faucetMint(bot, 450)
          token.confidentialTransferAndCall(ajo, encDeposit, proof, 0x)
          ajo.postBondFromDeposit()
judge:    same three steps from the demo UI; last bond -> Active
per round per bot: ajo.submitFromDeposit(encBid, proof)
judge submits own sealed bid, then ajo.settleRound()
```

Direct ledger variants (`postBond`, `submit` with separate proofs)
are wired for token-less smoke tests. There is no `circleId`, no
payable value, no `depositBond`/`depositAndBid`; those were invented
in an external draft and rejected.

## Files

- `src/keystore.ts` — masked TTY password prompt, V3 keystore decrypt
  in memory only (`~/.foundry/keystores/{bot1,bot2,bot3}` default),
  distinct-address check.
- `src/botQueue.ts` — per-bot FIFO queue, pending-nonce tracking,
  resync after any failure, max-depth + sliding-window rate caps.
  Bots run in parallel; one bot never collides with itself.
- `src/fheAdapter.ts` — real `@zama-fhe/sdk` 3.9.2 adapter
  (signerless encrypt + public decrypt, `warmup()` for boot-time
  KMS verification). `MockFheAdapter` is test-only hash handles,
  NOT ciphertexts; never seed a chain with it.
- `src/runner.ts` — `AjoBotRunner.createJudgeSession`,
  `botSubmitRoundFromDeposit`, `settleRound`, direct-path helpers,
  session rate cap (default 20/hour) so sessions cannot drain bot
  tBNB. ABIs and bytecode load from `../artifacts/` (Hardhat).

## Run

```sh
npm install
npm run check       # validate artifacts/ABI surface, unlocks nothing
npm run typecheck
npm test            # unit tests: queue, keystore, adapter, runner, server, prewarm, timing, live-round helpers
```

Live start (v2 contracts deployed 17 Dec, SDK wired 17 Dec):

```sh
AJO_TOKEN_ADDRESS=0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B AJO_FACTORY_ADDRESS=0x467453E2B7193A0eb0537477F1C7899C83E58c88 npm start
# optional: BSC_TESTNET_RPC_URL, BOT_KEYSTORE_DIR, BOT_SHARED_PASSWORD=1
```

`main()` checks chain 97, unlocks the three keystores, prints bot
addresses and tBNB balances, then initializes the FHE adapter.
Mount the runner in a long-lived Node service (`npm run server`)
so keystores unlock once and the FHE client stays cached; do not
run it per request or on an edge worker.

## Still open

- Judge-side faucet/deposit/bond/bid UI wiring (judge signs own txs);
  browser bundle built but NOT load-tested.
- Public hosting for the bot API (reverse proxy/tunnel decision).
- Full live Round 0 proof: see LIVE-ROUND.md (`npm run create-bots`,
  fund 0.03 tBNB each, `BOT_SHARED_PASSWORD=1 npm run live-round`).

## SDK wiring (17 Dec 2026)
Real @zama-fhe/sdk 3.9.2 adapter (signerless encrypt + public decrypt,
node() transport, bscTestnet preset). Live encrypt proven 17 Dec:
handle 0x294069a2...610500, proof 230 bytes, 92s first call incl KMS
fetch. EIP-712 user decryption (`decryptValues`, signer-bound SDK
instance) runs only in the operator live-round script with the judge
keystore; the shared server never user-decrypts, production belongs
in the judge browser.
- `npm run smoke` live encrypt check (cold + warm timing), no keystores/tx.
- `npm run server` judge API on HOST:PORT (default 127.0.0.1:8787),
  warms KMS keys at boot before listening. Session token auth;
  public hosting needs reverse proxy + bot keystores funded ~0.03 tBNB each.
- `npm run create-bots` + `npm run live-round`: full live Round 0
  (judge bond, sealed bids, settle, potFullProof public decrypt,
  on-chain `verifyPotFull`, judge user-decrypt own claimable + peer
  ACL-denied check). Carry the v2 addresses explicitly:
  `AJO_TOKEN_ADDRESS=0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B
  AJO_FACTORY_ADDRESS=0x467453E2B7193A0eb0537477F1C7899C83E58c88
  BOT_SHARED_PASSWORD=1 npm run live-round`.
  `EXISTING_AJO=0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A
  EXPECTED_JUDGE_CLAIMABLE=0 EXPECTED_JUDGE_BOND=50 npm run
  live-round` rechecks user decryption on the settled v2 session, no
  tx, judge password only. Live v2 Round 0 PASS 17 Dec through the
  factory: cold encrypt 33,382 ms, warm 8,920 ms, settle 7,588 ms,
  public decrypt 6,526 ms potFull=true, `verifyPotFull(0)` tx
  `0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b`.
  (v1 PASS earlier 17 Dec: session
  `0xC31B974439e9f47BC14061Cf11Af827Fd6e44feb`, settle 5,343 ms.)
  Every tx pins BSC gas tip (maxFee 2 gwei, priority 1 gwei, explicit per-call gasLimit headroom (exact estimates OOG-reverted 17 Dec)).
- Tests 63/63. Full live cycle PASS 17 Dec 2026 on factory circle 1
  `0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937`: Round 1 deadline
  auto-fill tx
  `0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913`,
  `Phase.Complete`, cleanStanding judge `true` / bot3 `false`,
  grant tx
  `0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5a5744667`.
  Bonding-expiry abort PASS 17 Dec 2026 on factory circle 3
  `0x9EB697497Fd79815F9Ebe3CdE0b747D68c473299`: early expire reverted
  `DeadlineNotReached`, expire tx
  `0xf142594bfecf7f8879910c0cfab6c1a0f42128cf803c9111f655ffab6f802210`,
  recovered exactly 120/120 (see LIVE-ROUND.md). Browser bundle: `cd ../demo-ui && npm run build:live`
  builds 11MB IIFE, NOT load-tested; WASM/worker + COOP/COEP check pending.

## Pre-warm and stage timing (bot API)

Judge wait is cut without any contract change. A circle cannot be
pre-built: `createCircle` fixes the member list, and the judge is in
it. Two pieces of each bot's work are not tied to a circle, so the
server does them before a judge arrives, and a third overlaps with
the judge's own bonding:

1. **Pre-mint.** `faucetMint(bot, 450)` per bot, confirmed in the
   background (`src/prewarm.ts`, one slot per bot).
2. **Pre-encrypt deposit.** The deposit proof is bound to
   `(token, bot)` and verified by the token in
   `confidentialTransferAndCall`, so any circle can receive it.
   Step 1 then sends only `deploy/createCircle`, then per bot
   `deposit` + `postBondFromDeposit`.
3. **Bot bids encrypt while the judge bonds.** As soon as Step 1
   returns the circle address, the server encrypts the 3 bot bids
   bound to `(circle, bot)` and holds them in memory. Step 3 then
   waits only for the 3 submit txs. Nothing is sent until the judge
   asks for bot bids, and the on-chain calls are the same as before.

Rules the pre-warm keeps:

- **One mint per deposit.** AjoTestToken transfers are silent-zero
  (short balance moves 0), so a slot is single-use and claimed whole;
  two concurrent judges never share one. A session with no ready slot,
  or a non-default deposit, runs the old inline mint + encrypt path.
- **Spend bound.** A slot refills only after a session claims it, so
  pre-warm spends what rate-limited sessions would have spent anyway,
  plus one standing mint per bot (lost to a restart, harmless test
  tokens). Failed mints back off 10s doubling to 5min and pause after
  5 in a row; the next session re-arms them.
- **Rate limits unchanged.** Server IP/wallet/global limits and the
  runner session cap run before any slot is claimed.
- **Privacy unchanged.** No new decryption, no ACL change. Bid values,
  handles and proofs never reach logs or `/api/health`; health shows
  only `{bot, minted, encryptedReady}` per bot.
- **Queue order.** Pre-warm txs go through each bot's own nonce queue.
  A judge arriving while a refill mint is pending waits for that one
  tx. Refills start after a session's own txs.
- **Shared bot keys.** Do not run scripts that spend bot token balance
  beyond their own mints while the server is up: a slot's mint is
  assumed still there.

`PREWARM=0` disables steps 1 and 2 (step 3 always runs).

### Proof expiry

The FHEVM `InputVerifier` (`@fhevm/host-contracts-cleartext` 0.14.1,
`contracts/InputVerifier.sol`) signs `CiphertextVerification(ctHandles,
userAddress, contractAddress, contractChainId, extraData)` and checks
only the signatures against the current coprocessor signer set plus
the chain id. There is no timestamp or block number, so a proof does
not expire with time. It becomes invalid if Zama rotates the signer
set (`defineNewContext`). Handling:

- Prepared encryptions older than 15 min are never handed out: deposits
  re-encrypt in the background (the mint is kept), stale bids are
  dropped and re-made at submit.
- If a tx using a prepared proof reverts, it is retried once with a
  fresh encryption. A revert changed nothing on chain, so this cannot
  double-deposit; bids are also guarded by `AlreadySubmitted`.
  Timeouts and RPC errors are not retried (the tx may have landed).
  The inline path keeps its old no-retry behaviour.

Not yet proven live: that the production chain-97 verifier matches
the 0.14.1 source on this point. Before merge, run a hosted session
whose prepared deposit proofs are over 10 minutes old and confirm the
deposits land with no `_deposit_retry` line.

### Stage timing logs

`npm run server` prints one line per stage, for example
`[timing] flow=session stage=bond_bot2 seconds=14.92 ajo=0x...`.
Stages: `deploy_circle`, `bond_botN` with `_encrypt_deposit`,
`_faucet` (inline path only), `_deposit`, `_post_bond`, plus
`_prewarm_hit` / `_prewarm_hit_mint_only` markers, `session_total`;
`prep_bid_botN_encrypt`, `bids_prepared_hit`, `bid_botN_encrypt`,
`bid_botN_submit`, `bids_total`; `settle_read_missing`, `settle_tx`,
`settle_total`; background `prewarm` mint and encrypt. The judge's own
payout decryption runs in the browser and is not timed here.

## Render hosting (bot API)

`render.yaml` at repo root: free web service, root `bot-runner`,
build `npm ci`, start `npm run server`, health `/api/health`.
Public artifacts load from committed `bot-runner/artifacts/`
(ABI+bytecode only), no Hardhat compile on the host.
Secrets, entered only in the Render dashboard, never in repo/chat:
Secret Files `bot1`, `bot2`, `bot3` (contents of the V3 keystores,
mounted at `/etc/secrets`) and env `BOT_KEYSTORE_PASSWORD`.
Local runs ignore that env when unset/empty and keep the masked TTY
prompt; it never unlocks judge/deployer keystores.
Free service sleeps when idle; first request wakes it (~1 min) plus
FHE warm-up, so wake `/api/health` before judging.
