'use strict';
/*
 * AjoShield judge demo UI (16 Dec 2026, walletless revision).
 * DEMO MODE auto-starts as Guest Member #4: no wallet, no tBNB, steps
 * click through on session state alone. Wallet connection is a real,
 * non-blocking upgrade for the live version. v2 contracts are live
 * on BSC testnet (17 Dec 2026); browser Live Mode still needs a
 * hosted bot API and load test. Sample handles are NOT ciphertexts
 * and nothing here presents sample data as a live chain result.
 *
 * CRITICAL privacy rule, mirroring AjoShield.sol: settle reveals ONLY
 * roundSettled + potFull. Winner identity / winnerIdx is never
 * revealed, in demo or live. The visitor learns their outcome only by
 * decrypting their own claimable balance.
 */
const CONFIG = {
  chainIdHex: '0x61', // 97 BSC testnet
  chainName: 'BNB Smart Chain Testnet',
  rpcUrl: 'https://data-seed-prebsc-1-s1.binance.org:8545',
  pot: 400,
  contribution: 100,
  guestLabel: 'Guest Member #4 · 0xDemo…0004',
  // Live bot API base; ?api= override must be https or localhost, else ignored
  // (a crafted link must not point judges at an attacker API).
  apiBase: (() => { try { const a = new URLSearchParams(window.location.search).get('api') || '';
    return /^https:\/\//.test(a) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(a) ? a.replace(/\/+$/,'') : ''; } catch { return ''; } })(),
};

function sampleHandle(seed) {
  // Deterministic sample handle for display only. NOT a ciphertext.
  let h = 0x811c9dc5;
  const s = 'sample-' + seed;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  const part = (h >>> 0).toString(16).padStart(8, '0');
  return '0x' + (part + part + part + part + part + part + part + part).slice(0, 64);
}

/*
 * Thin client adapter. The UI talks only to this interface, so the
 * transport swaps later, not the UI:
 *   createCircle() / faucetBond() / submitEntry(bid) /
 *   settleRound() -> { roundSettled, potFull } ONLY /
 *   decryptOwn() -> { claimable }
 * DemoAjoClient is the walletless default. The real LiveBscAjoClient
 * lazy-loads from live-sdk.bundle.js (live-client.src.ts) against a
 * hosted bot API; the stub class below is never used in live mode.
 */
class DemoAjoClient {
  constructor(session) {
    this.session = session;
    // Sample bot bids for the demo state machine only. Labelled sample
    // in the UI; never shown to the visitor as values.
    this.sampleBotBids = [10, 0, 30];
    this.myBid = null;
    this.myClaimable = null;
  }
  async createCircle() {
    // Guest is member index 3, matching the label and the contract:
    // strict FHE.gt means earliest member wins ties, so a guest bid
    // tying bot3 (index 2) loses, exactly as on chain.
    return { members: ['bot1', 'bot2', 'bot3', 'Guest Member #4'], sample: true };
  }
  async faucetBond() {
    return { bonded: ['bot1', 'bot2', 'bot3', 'Guest Member #4'], sample: true };
  }
  async submitEntry(bid) {
    this.myBid = bid;
    return {
      handle: sampleHandle('you-session-' + this.session),
      entries: 4,
      // Scripted sample scenario, narrator view only: one bot
      // contributed short and its bond silently auto-covered the gap.
      // On chain, peers would see only PAID; nobody learns who.
      sampleAutoCover: true,
      sample: true,
    };
  }
  async settleRound() {
    // Brief simulated KMS signature check for the PUBLIC potFull
    // proof only. No winner, no winning discount, leaves this method.
    await new Promise((r) => setTimeout(r, 500));
    const winBid = Math.max(this.myBid, ...this.sampleBotBids);
    // Strict > : guest (index 3) loses ties to earlier bots, mirroring
    // AjoShield.sol strict FHE.gt earliest-wins tie-breaking.
    const iWon = this.myBid > 0 && this.myBid > Math.max(...this.sampleBotBids);
    const remainder = winBid % 3; // zero-dust: remainder returns to winner
    this.myClaimable = iWon ? CONFIG.pot - winBid + remainder : 0;
    return { roundSettled: true, potFull: true, sample: true };
  }
  async decryptOwn() {
    return { claimable: this.myClaimable, sample: true };
  }
}

class LiveBscAjoClient {
  notWired() {
    throw new Error('Live mode needs a hosted bot API (?api=https://...) and the live bundle. Demo mode stays fully clickable.');
  }
  async createCircle() { this.notWired(); }
  async faucetBond() { this.notWired(); }
  async submitEntry() { this.notWired(); }
  async settleRound() { this.notWired(); }
  async decryptOwn() { this.notWired(); }
}

const state = {
  mode: 'demo', // 'demo' | 'live' — live needs hosted bot API + bundle
  account: null, // optional wallet; never gates the demo
  phase: 'idle', // idle -> created -> bonded -> submitted -> settled -> decrypted
  session: 1,
  client: null,
};
state.client = new DemoAjoClient(state.session);

const $ = (id) => document.getElementById(id);
const log = (id, msg) => { const el = $(id); const inner = el.querySelector('[data-testid="own-outcome-panel"]'); if (inner) { inner.textContent = msg; } else { el.textContent = msg; } };
const short = (addr) => (addr ? addr.slice(0, 6) + '…' + addr.slice(-4) : '');

const PHASE_ORDER = ['idle', 'created', 'bonded', 'submitted', 'settled', 'decrypted'];
const STEP_FOR_PHASE = { idle: 'create', created: 'faucet', bonded: 'bid', submitted: 'settle', settled: 'decrypt', decrypted: 'decrypt' };

function render() {
  const idx = PHASE_ORDER.indexOf(state.phase);
  const activeStep = STEP_FOR_PHASE[state.phase];
  const stepOrder = ['create', 'faucet', 'bid', 'settle', 'decrypt'];
  document.querySelectorAll('#steps li').forEach((li) => {
    const i = stepOrder.indexOf(li.dataset.step);
    const a = stepOrder.indexOf(activeStep);
    li.classList.toggle('done', i < a || state.phase === 'decrypted');
    li.classList.toggle('active', li.dataset.step === activeStep && state.phase !== 'decrypted');
  });
  const gate = (btn, hint, enabled, hintText) => {
    $(btn).disabled = !enabled;
    $(hint).textContent = enabled ? '' : hintText;
  };
  gate('createBtn', 'createHint', state.phase === 'idle', 'Circle already created');
  gate('faucetBtn', 'faucetHint', state.phase === 'created', idx < 1 ? 'Create circle first' : 'Bond already posted');
  gate('bidBtn', 'bidHint', state.phase === 'bonded', idx < 2 ? 'Lock bond first' : 'Bid already sealed');
  gate('settleBtn', 'settleHint', state.phase === 'submitted', idx < 3 ? 'Submit bid first' : 'Round already settled');
  gate('decryptBtn', 'decryptHint', state.phase === 'settled', state.phase === 'decrypted' ? 'Already decrypted' : 'Settle round first');
  gate('resetBtn', 'resetHint', state.phase === 'settled' || state.phase === 'decrypted', 'Finish a round first');
  $('bidSlider').disabled = state.phase !== 'bonded' && state.phase !== 'idle' && state.phase !== 'created';
}

async function connectWallet() {
  // Optional upgrade only. Failure here never blocks the guest demo.
  if (!window.ethereum) {
    log('walletStatus', 'Wallet: none found in this browser. That is fine — the guest demo needs no wallet. Live signing later will need MetaMask (or a wallet browser) on BSC testnet (97). Nothing was faked.');
    return;
  }
  try {
    const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
    state.account = accounts[0];
    const chainId = await window.ethereum.request({ method: 'eth_chainId' });
    if (chainId !== CONFIG.chainIdHex) {
      log('walletStatus', 'Wallet: connected ' + short(state.account) + ' — requesting switch to BSC testnet (97)…');
      try {
        await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CONFIG.chainIdHex }] });
      } catch (switchErr) {
        if (switchErr && switchErr.code === 4902) {
          await window.ethereum.request({
            method: 'wallet_addEthereumChain',
            params: [{
              chainId: CONFIG.chainIdHex,
              chainName: CONFIG.chainName,
              rpcUrls: [CONFIG.rpcUrl],
              nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
              blockExplorerUrls: ['https://testnet.bscscan.com'],
            }],
          });
        } else { throw switchErr; }
      }
    }
    $('connectBtn').textContent = short(state.account) + ' (BSC Testnet 97)';
    log('walletStatus', 'Wallet: connected ' + short(state.account) + ' on BSC testnet. Use Live BSC Testnet with a hosted bot API to sign; the guest demo continues unchanged and no transaction will be sent from demo mode.');
  } catch (err) {
    log('walletStatus', 'Wallet: connection failed or was rejected (' + (err && err.message ? err.message : err) + '). The guest demo is unaffected.');
  }
}

async function createCircle() {
  const r = await state.client.createCircle();
  state.phase = 'created';
  log('createStatus', (state.mode==='live'?'LIVE':'DEMO') + ' circle created: [' + r.members.join(', ') + '], Round 0, clean session #' + state.session + '. No chain transaction happened; live version deploys a fresh AjoShield per judge via the bot runner.');
  log('flowLog', (state.mode==='live'?'LIVE':'DEMO') + ': circle ready. Next, faucet and post your bond.');
  log('potLog', 'Idle — circle created. 0 of 4 sealed entries.');
  render();
}

async function faucetBond() {
  await state.client.faucetBond();
  state.phase = 'bonded';
  log('flowLog', 'DEMO: faucetMint(guest, 450) → confidentialTransferAndCall deposit → postBondFromDeposit. All 4 members BONDED (sample), circle Active, Round 0 open. Now slide your sealed bid.');
  renderPeers();
  render();
}

async function submitBid() {
  const bid = Number($('bidSlider').value);
  const r = await state.client.submitEntry(bid);
  state.phase = 'submitted';
  log('flowLog', 'DEMO: sealed bid submitted. Peers see only handle ' + r.handle + ' (sample handle, not a ciphertext). 4 of 4 sealed entries in; participation reveals nothing. ' +
    'Sample scenario (narrator view only): one member contributed short this round and their encrypted bond silently auto-covered the gap — peers see only PAID, pot stays full, nobody learns who had a rough month.');
  log('potLog', '4 of 4 sealed entries submitted (demo). Settle to reveal the public pot-full proof — and nothing else.');
  render();
}

async function settle() {
  $('settleBtn').disabled = true;
  log('flowLog', 'DEMO: settleRound running… simulated public potFull decryption only. Live v2 anchors it on-chain via verifyPotFull / FHE.checkSignatures.');
  const r = await state.client.settleRound();
  state.phase = 'settled';
  // Only roundSettled + potFull are revealed. No winner, ever.
  log('flowLog', 'DEMO: roundSettled = ' + r.roundSettled + ', potFull = ' + r.potFull + '. That is all anyone sees. Every claimable balance updated obliviously; whose jumped stays sealed. Decrypt your own payout to learn your outcome.');
  log('potLog', 'ROUND SETTLED · POT FULL — DEMO potFull proof: pot filled = true (sample). Live v2 proved relayer public decryption potFull=true and anchored it on-chain with FHE.checkSignatures (verifyPotFull tx 0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b). Winner and amounts stay sealed.');
  log('decryptLog', 'Round settled (demo). Decrypt your own payout in Step 5 — only your balance, only for you.');
  render();
}

async function decryptPayout() {
  const r = await state.client.decryptOwn();
  state.phase = 'decrypted';
  log('decryptLog', 'DEMO user-decryption: your claimable payout is ' + r.claimable + ' (sample data). ' +
    (r.claimable > 0
      ? 'You took the pot this round; peers cannot see that, and your losing-bid privacy held either way.'
      : 'No jump this round; peers cannot tell whether you bid 0 or bid and lost. Your dividend share accrues encrypted and unlocks only after the final round.'));
  log('flowLog', 'DEMO round complete. Reset the demo circle and replay with a higher or lower urgency bid.');
  render();
}

function resetDemo() {
  state.session += 1;
  state.phase = 'idle';
  state.client = new DemoAjoClient(state.session);
  log('createStatus', 'Idle — fresh circle [bot1, bot2, bot3, Guest Member #4], session #' + state.session + '. When live, the bot runner deploys a fresh AjoShield per judge so nobody inherits a used circle.');
  log('flowLog', 'Idle — demo circle reset (session #' + state.session + '). Step 1 is clickable now, no wallet needed.');
  log('peekLog', 'Idle — no peek attempted yet. Pick a peer and try.');
  log('decryptLog', 'Idle — settle a round first, then decrypt only your own balance.');
  log('potLog', 'Idle — no round settled yet in this demo session. 0 of 4 sealed entries.');
  renderPeers();
  render();
}

async function setMode(mode) {
  if (mode === 'live') {
    if (!window.ethereum) { log('modeHint','Live mode needs MetaMask (BSC Testnet 97). Staying in demo.'); return; }
    if (!CONFIG.apiBase) { log('modeHint','Live needs ?api=https://<bot-runner-url>. Staying in demo.'); return; }
    try {
      log('modeHint','Checking bot runner health…');
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
      const health = await fetch(CONFIG.apiBase + '/api/health', { signal: ctl.signal }); clearTimeout(t);
      if (!health.ok) throw new Error('bot runner unavailable (' + health.status + ')');
      if (!window.AjoLiveClient) await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = 'live-sdk.bundle.js'; sc.onload = res; sc.onerror = () => rej(new Error('live bundle missing: run npm run build:live')); document.head.appendChild(sc); });
      state.mode = 'live'; state.phase = 'idle';
      state.client = new window.AjoLiveClient.LiveBscAjoClient({ apiBase: CONFIG.apiBase, onStatus: (m) => log('flowLog', m) });
      $('modeLiveBtn').classList.add('is-on'); $('modeLiveBtn').setAttribute('aria-pressed','true');
      $('modeDemoBtn').classList.remove('is-on'); $('modeDemoBtn').setAttribute('aria-pressed','false');
      document.querySelector('[data-testid="demo-mode-badge"]').textContent = 'LIVE BSC TESTNET · Chain 97';
      log('modeHint','Live connected. Step 1 deploys a fresh AjoShield for your wallet.');
      render();
    } catch (err) { log('modeHint','Could not enter live mode (' + (err && err.message ? err.message : err) + '). Staying in demo.'); }
    return;
  }
  state.mode = 'demo'; state.phase = 'idle'; state.client = new DemoAjoClient(state.session);
  $('modeDemoBtn').classList.add('is-on'); $('modeDemoBtn').setAttribute('aria-pressed','true');
  $('modeLiveBtn').classList.remove('is-on'); $('modeLiveBtn').setAttribute('aria-pressed','false');
  document.querySelector('[data-testid="demo-mode-badge"]').textContent = 'DEMO MODE — walletless simulation';
  render();
}


/*
 * BscScan X-Ray vs Member View: recorded v2 live proof (17 Dec 2026,
 * chain 97, factory session), displayed walletless. No transaction is
 * sent and no sample data is presented as live. Still-pending rows
 * say pending. Includes factory circle 1's completed 4-round cycle
 * (auto-fill, cleanStanding, grant) and circle 3 bonding-expiry abort. potFull handle from circle 0:
 * potFullProof[0] = 0x0d1b41b6...610000, publicly decrypted true,
 * anchored on-chain by verifyPotFull(0).
 */
const LIVE_PROOF = {
  ajo: '0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A',
  potFullHandle: '0x0d1b41b669588c4efb16c792ee1d6b1cfe7bdc7229ff00000000000000610000',
  publicRows: [
    ['Circle (live v2 factory session)', '0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A'],
    ['Factory', '0x467453E2B7193A0eb0537477F1C7899C83E58c88'],
    ['Completed cycle (factory circle 1)', '0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937, phase Complete, currentRound = 4'],
    ['Token (v2 AjoTestToken)', '0x2D06A67a9d83E7dAC1ed44DcB23C7599b03E3e4B'],
    ['roundSettled[0]', 'true (currentRound = 1)'],
    ['potFullProof[0] handle', '0x0d1b41b6…610000'],
    ['Public decrypt', 'potFull = true, 489-byte KMS proof'],
    ['verifyPotFull checkSignatures', 'LIVE tx 0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b, outcome true'],
    ['Sealed bid handle (slot 13)', 'ACL DENIED: peer, outsider, and submitter'],
    ['Winner / bids / amounts', 'SEALED: no public winner, losing bids never open'],
    ['Liveness auto-fill (live)', 'bot1 ghosted Round 1, early settle reverted RoundNotReady, auto-fill tx 0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913'],
    ['verifyPotFull, all 4 rounds (live)', 'outcome true every round; final tx 0x7c8e05d69730ef8aef51759057a70d9294dc88e8374b1dda338043ba1d2c4ec2'],
    ['Bonding-expiry abort (live circle 3)', '0x9EB697497Fd79815F9Ebe3CdE0b747D68c473299, 1/4 bonded, early expire reverted DeadlineNotReached, expire tx 0xf142594bfecf7f8879910c0cfab6c1a0f42128cf803c9111f655ffab6f802210 phase Aborted, reclaim 120, withdraw recovered 120/120'],
  ],
  memberRows: [
    ['Own claimable (user-decrypted live)', '0'],
    ['Own bond (user-decrypted live)', '50'],
    ['Peer claimable / bond', 'ACL DENIED'],
    ['Own accrued dividend mid-cycle', 'ACL DENIED until final round'],
    ['Own sealed bid', 'ACL DENIED even to yourself, forever'],
    ['cleanStanding one-bit proof (live)', 'judge true (bond 50, dividend 13, claimable 376); bot3 false after silent 40 bond auto-cover (bond 10)'],
    ['Selective disclosure grant (live)', 'verifier ACL DENIED before grant tx 0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5a5744667, decrypted one bit true after, bond stayed ACL DENIED; grant is permanent'],
  ],
};

function renderXray() {
  const fill = (id, rows) => {
    const el = $(id);
    if (!el) return;
    el.innerHTML = rows.map(([k, v]) =>
      '<li><strong>' + k + '</strong><span>' + v + '</span></li>').join('');
  };
  fill('xrayPublic', LIVE_PROOF.publicRows);
  fill('xrayMember', LIVE_PROOF.memberRows);
}

function renderPeers() {
  const names = ['bot1', 'bot2', 'bot3'];
  $('peerHandles').innerHTML = names.map((n, i) =>
    '<li><strong>' + n + '</strong> <span class="tag" data-testid="status-badge" data-badge>PAID</span> sealed bid handle (sample)<code>' + sampleHandle(n + '-session-' + state.session) + '</code>' +
    '<button class="btn btn-ghost" type="button" data-peek="' + n + '" data-testid="peek-peer-' + (i + 1) + '">Try decrypt</button>' +
    '<p class="small" data-testid="peek-peer-' + (i + 1) + '-result">Idle — not attempted yet.</p></li>'
  ).join('');
  document.querySelectorAll('[data-peek]').forEach((b) => {
    b.addEventListener('click', () => {
      const msg = 'ACL DENIED (demo of the real rule): ' + b.dataset.peek + "'s bid has no member ACL — not for you, not for an outsider, not even for " + b.dataset.peek + ' later. Losing bids stay sealed forever.';
      log('peekLog', msg);
      const result = b.parentElement.querySelector('[data-testid$="-result"]');
      if (result) result.textContent = msg;
    });
  });
}

function wire() {
  $('connectBtn').addEventListener('click', connectWallet);
  $('createBtn').addEventListener('click', createCircle);
  $('faucetBtn').addEventListener('click', faucetBond);
  $('bidBtn').addEventListener('click', submitBid);
  $('settleBtn').addEventListener('click', settle);
  $('decryptBtn').addEventListener('click', decryptPayout);
  $('resetBtn').addEventListener('click', resetDemo);
  $('modeDemoBtn').addEventListener('click', () => setMode('demo'));
  $('modeLiveBtn').addEventListener('click', () => setMode('live'));
  const slider = $('bidSlider');
  const sync = () => {
    $('bidOut').textContent = slider.value;
    $('receiveOut').textContent = CONFIG.pot - Number(slider.value);
  };
  slider.addEventListener('input', sync);
  sync();
  renderPeers();
  renderXray();
  render(); // auto-start: Guest Member #4, Step 1 clickable on arrival
  if (window.ethereum && window.ethereum.on) {
    window.ethereum.on('accountsChanged', (a) => {
      state.account = a && a[0] ? a[0] : null;
      $('connectBtn').textContent = state.account
        ? short(state.account) + ' (BSC Testnet 97)'
        : 'Connect wallet (BSC Testnet 97, optional)';
    });
  }
}

document.addEventListener('DOMContentLoaded', wire);

// Exported for local logic simulation under Node; unused in browser.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DemoAjoClient, LiveBscAjoClient, sampleHandle, CONFIG, LIVE_PROOF };
}
