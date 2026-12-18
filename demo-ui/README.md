# AjoShield judge demo UI (walletless skeleton)

Static site, no build step: `index.html` + `styles.css` + `app.js`.
Deployable as-is to Cloudflare Pages (root directory `demo-ui`).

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
health-checks a hosted bot API (`?api=https://...`); without one it
stays in demo mode. Contracts and SDK are live on chain 97; browser
load test and bot API hosting are still pending, so Live Mode from
this page is not yet claimed proven.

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
same interface against the bot API, pending browser load test and
hosting.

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
node e2e/serve-demo.mjs
# open http://127.0.0.1:4173 — click through as Guest Member #4
```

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
