# External Foundry starter review — 16 Dec 2026

Pasted by Alex. Checked against ~/workspace/ajoshield code. Do NOT replace
our contract with it. Cherry-pick only:

## Worth adding
- ACL revert tests: peer cannot decrypt another member's bid/bond; member
  cannot decrypt own accruedDividend mid-cycle. Strong judge proof.
- Zero-dust conservation invariant test: total minted == total wallets
  after full cycle + withdrawals. Our contract already returns division
  remainder to winner (payout = pot - winningBid + remainder), so this
  should pass; prove it as a named invariant.
- Consider setOperator + confidentialTransferFrom atomic submit UX vs our
  deposit-then-submitFromDeposit path. Ours avoids callback msg.sender
  proof-binding issue by separating deposit credit from bid submission;
  operator path is one tx but grants standing operator rights. Decide
  during judge UI build, ask at workshop.
- Multi-circle support (nextCircleId) is a mainnet-readiness plus if time.

## Regressions in pasted starter, reject
- pendingWinnerIdx publicly decryptable + RoundFinalized(winner) event:
  leaks winner identity to outsiders. Ours keeps winner encrypted,
  hasWon is ebool, only potFull proof is public.
- hasWon as public plaintext mapping: leaks who already took pot.
- Bid ACL granted to owner: losing bids decryptable by submitter later.
  Ours grants no member ACL on bids; sealed forever.
- OpenZeppelin confidential-contracts import: v0.5.3 peer-depends on
  @fhevm/solidity 0.11.1, incompatible with pinned 0.14.9. Starter would
  not compile as-is against our stack. Canonical wrapper = workshop Q.
- MIN_MEMBERS 2: ajo circle of 2 is degenerate; ours 4-8.
- closeRound/finalizeRound adds relayer round-trip before next round;
  ours settles in one encrypted tx.
- ZamaMultiChainConfig does exist in installed 0.14.9 (verified), but
  ZamaBscConfig already covers 56/97/31337; no need to switch.

## Testnet seeding proposal review — 16 Dec 2026
True catch: @fhevm/forge encrypt helpers are local mock only; live BSC
testnet seeding needs real external inputs via SDK. Installed SDK is
@fhevm/sdk 0.14.9 (no @zama-fhe scope installed; verify package name at
workshop before importing).
Reject AjoShieldTestnet trivial-encryption subclass: deployed backdoor
look on BscScan, and script is incompatible with our contract (ours:
members fixed at createCircle, plaintext targets, Bonding phase, deposit
path; theirs: circleId/joinCircle/operator/OZ token). Also reject private
keys in .env and cast wallet new printing secrets; keystore only.
Better plan: deploy pure contract 21 Dec, seed/smoke with bot wallets
encrypting real external inputs through @fhevm/sdk from a Node script.
January judge UI: create fresh circle per judge (3 bots + judge address),
bots auto-bond/submit via SDK; no trivial encryption anywhere.
CallerNotAllowlisted possibility: add to workshop questions; bring
deployed addresses 22 Dec if it appears.
