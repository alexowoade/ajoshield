# AjoShield judge demo UI (walletless skeleton)

Static site, no build step: `index.html` + `styles.css` + `app.js`.
Deployable as-is to Cloudflare Pages (root directory `demo-ui`).

Built 16 Dec 2026, walletless revision same day. **Demo mode,
honestly labelled on the page.** Nothing here is a live chain result
yet.

## Walletless guest flow

The page auto-starts as **Guest Member #4** (`0xDemo…0004`). No
wallet, no tBNB, no setup clicks: Step 1 is clickable on arrival and
steps gate on session state (`idle → created → bonded → submitted →
settled → decrypted`), not on wallet connection:

1. Create my circle (fresh [guest, bot1, bot2, bot3], clean Round 0)
2. Faucet + bond
3. Sealed bid slider + contribution submit
4. Settle round
5. Decrypt my payout, then **Reset demo circle** to replay with a
   higher or lower urgency bid

Wallet connection stays in the header as a non-blocking upgrade:
real `window.ethereum` detection, account request, BSC testnet
(chain 97) switch/add request, honest errors. Connecting, rejecting,
or having no wallet never blocks or changes the guest demo. The
**Live BSC Testnet** mode toggle is an honest stub: it explains live
signing is not wired until BSC testnet deployment (target 21 Dec
2026) and `@fhevm/sdk` adapter verification at the 22 Dec Zama
workshop, and stays in demo mode.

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
`DemoAjoClient` is active today; `LiveBscAjoClient` is a throwing
stub that drops into the same UI after 21/22 Dec. Swap transport
later, not UI.

## What is real vs stubbed

Real: wallet detection/connection and chain-97 switch as above; the
session state machine; Peek at Peers ACL-denied panel; potFull
public-proof panel; ACL map; honest threat model; proof links.

Stubbed (sample data, labelled demo in the UI): all circle actions,
sample handles (deterministic hashes, NOT ciphertexts), sample bot
bids (values never shown), sample payout math mirroring the contract
(pot 400, remainder to winner), simulated KMS signature check for
the public potFull proof, judge-side signing, user-decryption, and
on-chain potFull verification.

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
