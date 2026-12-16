# AjoShield judge demo UI (skeleton)

Static site, no build step: `index.html` + `styles.css` + `app.js`.
Deployable as-is to Cloudflare Pages (root directory `demo-ui`).

Built 16 Dec 2026. **Demo mode, honestly labelled on the page.**
Nothing here is a live chain result yet.

## What is real

- Wallet detection and connection via `window.ethereum`, including a
  BSC testnet (chain 97) switch/add request. No fake success: no
  wallet or a rejection shows an honest error.
- The flow state machine (connect → create → faucet/bond → sealed bid
  slider → settle → decrypt payout), Peek at Peers ACL-denied panel,
  potFull public-proof panel, ACL map, honest threat model, proof
  links to the GitHub repo.

## What is stubbed (sample data, labelled demo in the UI)

- `POST /api/create-judge-session` backend placeholder: the bot
  runner is not hosted yet. The fetch fails honestly and the page
  falls through to the local demo state machine.
- All circle actions after connect: sample handles (deterministic
  hashes, NOT ciphertexts), sample bot bids, sample payout math
  mirroring the contract (pot 400, remainder to winner).
- Judge-side signing (faucet/deposit/bond/bid), user-decryption, and
  potFull verification: wired after BSC testnet deployment
  (target 21 Dec 2026) and `@fhevm/sdk` adapter verification at the
  22 Dec Zama workshop.

## Run locally

```sh
cd demo-ui
python3 -m http.server 8787
# open http://127.0.0.1:8787
```

## January wiring checklist

1. Host bot-runner as a long-lived Node service; point
   `CONFIG.backendUrl` at it; return the fresh AjoShield + token
   addresses per session.
2. Judge txs via wallet: `faucetMint`, encrypt deposit with the
   verified SDK, `confidentialTransferAndCall`, `postBondFromDeposit`,
   `submitFromDeposit` with encrypted bid, `settleRound`.
3. User-decrypt claimable via relayer; verify `potFull` cleartext
   signature on-chain.
4. Replace every DEMO MODE label only when the step behind it is
   live; keep sample data out of the live path.
