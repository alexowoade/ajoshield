# AjoShield judge demo UI

Static site, no build step: `index.html` + `styles.css` + `app.js`.
The judge deployment is `https://ajoshield.pages.dev`:
Cloudflare Pages serves `demo-ui`, and the Pages Function in
`functions/api/[[path]].js` proxies `/api/*` server-side to the
EC2 bot runner. Live Mode therefore connects same-origin with no
`?api=` link, and the browser never calls the EC2 hostname.

Built 16 Dec 2026, walletless revision same day. **Demo mode,
honestly labelled on the page.** Clicks here are not live chain
results; the page displays recorded live v2 proof (factory session
`0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A`, settled 17 Dec 2026,
`verifyPotFull` tx `0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b`,
plus completed factory circle 1
`0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937` with auto-fill tx
`0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913`
and cleanStanding grant tx
`0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5a5744667`,
plus bonding-expiry abort circle 3
`0x9EB697497Fd79815F9Ebe3CdE0b747D68c473299`, expire tx
`0xf142594bfecf7f8879910c0cfab6c1a0f42128cf803c9111f655ffab6f802210`,
recovered 120/120)
in the X-Ray panel.

## Walletless guest flow

The page auto-starts as **Guest Member #4** (`0xDemo…0004`). No
wallet, no tBNB, no setup clicks: Step 1 is clickable on arrival and
steps gate on session state (`idle → created → bonded → submitted →
settled → decrypted`), not on wallet connection:

1. Create my circle (fresh [bot1, bot2, bot3, guest], clean Round 0)
2. Faucet + bond
3. Sealed bid slider + contribution submit
4. Settle round
5. Decrypt my payout, then **Reset demo circle** to replay with a
   higher or lower urgency bid

Wallet connection stays in the header as a non-blocking upgrade:
real `window.ethereum` detection, account request, BSC testnet
(chain 97) switch/add request, honest errors. Connecting, rejecting,
or having no wallet never blocks or changes the guest demo. The
**Live BSC Testnet** mode toggle lazy-loads the live bundle and
health-checks the bot API. On the hosted https site it defaults to
the page's own origin; a valid `?api=https://...` override still
wins, and local static serving still uses
`?api=http://127.0.0.1:8787`. Contracts and SDK are live on
chain 97, Chrome MetaMask Live Round 0 passed 18 Dec 2026, and the
judge website is on Cloudflare Pages with `/api/*` proxied to EC2.

## Privacy rule the demo must never break

Settle reveals **only** `roundSettled` + `potFull`, mirroring
`AjoShield.sol`. Winner identity / winner index is never revealed,
in demo or live; the visitor learns their outcome only by decrypting
their own claimable balance. The scripted bot shortfall auto-cover
is labelled a sample scenario (narrator view only): on chain, peers
see only PAID and never learn who contributed short.

## Adapter pattern

The UI talks only to a thin `AjoClient` interface (`createCircle`,
`faucetBond`, `submitEntry`, `settleRound`, `decryptOwn`).
`DemoAjoClient` is the walletless default; `LiveBscAjoClient`
(`live-client.src.ts`, built by `npm run build:live`) implements the
same interface against the hosted bot API.

## What is real vs stubbed

Real: wallet detection/connection and chain-97 switch as above; the
session state machine; Peek at Peers ACL-denied panel; potFull
public-proof panel; ACL map; honest threat model; proof links.

Stubbed in demo mode (sample data, labelled demo in the UI): all
circle actions, sample handles (deterministic hashes, NOT
ciphertexts), sample bot bids (values never shown), sample payout
math mirroring the contract (pot 400, remainder to winner). Live
proof behind the X-Ray panel is real recorded chain-97 data, not
sample data.

## Run locally

```sh
cd demo-ui
npm run serve
# open http://127.0.0.1:4173 — click through as Guest Member #4
```

`e2e/serve-demo.mjs` sends the same COOP/COEP/CSP headers as
`_headers` (COEP `credentialless` by default; `DEMO_COEP=require-corp`
tests the stricter mode), so local Live Mode tests what deploys.

## Browser Live Mode load test (local, chain 97)

Two terminals plus Chrome. Use `127.0.0.1` everywhere: `localhost`
is a different origin and `CORS_ORIGIN` must match the page origin
exactly. The bot API health path is `/api/health`, not `/health`.

Terminal 1, bot API (shared bot keystore password only; it warms KMS
keys before listening, so `/api/health` answers only after warmup):

```sh
cd ~/ajoshield/bot-runner && AJO_TOKEN_ADDRESS=0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B AJO_FACTORY_ADDRESS=0x467453E2B7193A0eb0537477F1C7899C83E58c88 CORS_ORIGIN=http://127.0.0.1:4173 BOT_SHARED_PASSWORD=1 npm run server
curl -sS http://127.0.0.1:8787/api/health
```

Expect `ok:true`, chain 97, the v2 token, durations `86400`, and bot
`balanceWei` rows above the 0.015 tBNB floor (503 if any bot is low).
Do not pin one `BSC_TESTNET_RPC_URL`: startup probes all seeds and
picks the fastest healthy one. Without `AJO_FACTORY_ADDRESS` sessions
direct-deploy instead of using the factory.

Terminal 2, demo UI with isolation headers (`build:live` also copies
the SDK `encrypt.worker.js` next to the bundle; both are gitignored):

```sh
cd ~/ajoshield/demo-ui && npm run build:live && npm run serve
```

Chrome: open `http://127.0.0.1:4173/?api=http://127.0.0.1:8787`.
Phase A (zero gas): DevTools console `window.crossOriginIsolated`
must print `true`; connect MetaMask on BSC Testnet 97 with a funded
account that is not bot1/bot2/bot3 (the API rejects a bot as judge);
click **Live BSC Testnet** and confirm `GET /api/health` 200 and
`live-sdk.bundle.js` 200 with no console errors. Phase B: Step 1
creates a factory circle and bonds the bots (do not click twice:
each session spends bot tBNB and the API rate-limits 2 sessions per
wallet per hour), Step 2 faucet + cold browser encrypt (30-60s) +
deposit + bond, Step 3 sealed bid, Step 4 settle + public decrypt +
`verifyPotFull`, Step 5 EIP-712 decrypt own claimable, then Peek at
peers for live ACL DENIED. Labels are mode-aware: live steps, logs,
peer handles and reset say LIVE (reset stays in live mode and spends
nothing until Step 1 is clicked again); demo labels appear only in
demo mode. The `?api=` port must match the bot API actually running
(default 8787; if the server printed another port, use that port).
Wallet connect uses EIP-6963 discovery and prefers MetaMask over
`window.ethereum` (another wallet extension may claim that slot and
never pop up: `eth_accounts` -32603, silent Connect). Connect and
Step 1 both call `eth_requestAccounts` first (the prompt/unlock
call; ethers `getSigner()` alone only reads `eth_accounts` and
never prompts), then switch/add BSC Testnet 97. If no popup
appears, click the MetaMask toolbar icon: a request may be pending
there (-32002). Unlock MetaMask before Step 1; never export a
deployer private key into MetaMask, fund a normal MetaMask account
with tBNB instead.

## E2E tests (Playwright)

Semantic `data-testid` hooks decouple the suite from step numbers
and copy. The spec enforces: strictly walletless full round
(create → bond → sealed bid → settle → decrypt own → reset, with
create enabled / bond disabled at start and after reset), settlement
reveals only ROUND SETTLED + POT FULL with the winner SEALED and no
winner identity, Peek at Peers ACL DENIED before and after
settlement, zero console/page errors, and no badge wrap or
horizontal overflow at desktop, tablet, and mobile widths.

```sh
cd demo-ui
npm install
npx playwright install chromium
npm run test:e2e
```

Playwright serves the static folder itself via the zero-dependency
`e2e/serve-demo.mjs` (no build step). Set
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to use a system Chromium
instead of the downloaded one, or `DEMO_BASE_URL` to test an
already-served copy.

## January wiring checklist

1. Host bot-runner as a long-lived Node service returning the fresh
   AjoShield + token addresses per judge session.
2. Implement `LiveBscAjoClient` behind the same interface: judge txs
   via wallet (`faucetMint`, encrypt deposit with the verified SDK,
   `confidentialTransferAndCall`, `postBondFromDeposit`,
   `submitFromDeposit` with encrypted bid, `settleRound`).
3. User-decrypt claimable via relayer; verify `potFull` cleartext
   signature on-chain. Settle still reveals no winner.
4. Replace every DEMO MODE label only when the step behind it is
   live; keep sample data out of the live path and keep the
   walletless demo as the no-setup fallback.
