# Public artifacts (committed on purpose)

ABI + creation bytecode only, copied from the Hardhat artifacts of the
deployed v2 contracts (allowTransient-patched AjoShield, 18 Dec 2026).
No source, no debug info, no secrets. The bot API loads these first
(`bot-runner/src/runner.ts` `loadArtifacts`) so Render needs no
Hardhat compile. Refresh only from a fresh `npm run compile` after a
contract change, and re-verify against the deployed factory.
