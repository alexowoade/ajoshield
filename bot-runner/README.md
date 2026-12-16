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
- `src/fheAdapter.ts` — typed adapter slot for `@fhevm/sdk` 0.14.9.
  `ZamaFheSdkAdapter` throws until the 22 Dec 2026 Zama workshop
  verifies the SDK import, BSC testnet preset and relayer config.
  `MockFheAdapter` is test-only hash handles, NOT ciphertexts; the
  live InputVerifier would reject them. Never seed a chain with it.
- `src/runner.ts` — `AjoBotRunner.createJudgeSession`,
  `botSubmitRoundFromDeposit`, `settleRound`, direct-path helpers,
  session rate cap (default 20/hour) so sessions cannot drain bot
  tBNB. ABIs and bytecode load from `../artifacts/` (Hardhat).

## Run

```sh
npm install
npm run check       # validate artifacts/ABI surface, unlocks nothing
npm run typecheck
npm test            # 16 unit tests: queue, keystore, adapter, runner encoding
```

Live start (after 22 Dec adapter wiring + 21 Dec deployment):

```sh
AJO_TOKEN_ADDRESS=0x... npm start
# optional: BSC_TESTNET_RPC_URL, BOT_KEYSTORE_DIR, BOT_SHARED_PASSWORD=1
```

`main()` checks chain 97, unlocks the three keystores, prints bot
addresses and tBNB balances, then initializes the FHE adapter, which
currently throws by design. January: mount the runner in a long-lived
Node service so keystores unlock once and the FHE client stays cached;
do not run it per request or on an edge worker.

## Still stubbed

- Real `@fhevm/sdk` 0.14.9 encryption (workshop, 22 Dec).
- HTTP service / demo UI backend that calls `createJudgeSession`.
- Judge-side faucet/deposit/bond/bid UI (judge signs their own txs).
- Nothing deployed, no keys created, no tBNB spent by this code yet.
