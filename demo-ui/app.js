'use strict';
/*
 * AjoShield judge demo UI (16 Dec 2026, walletless revision).
 * DEMO MODE auto-starts as Guest Member #4: no wallet, no tBNB, steps
 * click through on session state alone. Wallet connection is a real,
 * non-blocking upgrade for the live version. v2 contracts are live
 * on BSC testnet (17 Dec 2026); the hosted site and bot API now share
 * one origin, so Live Mode needs no ?api= link. Sample handles are NOT ciphertexts
 * and nothing here presents sample data as a live chain result.
 *
 * CRITICAL privacy rule, mirroring AjoShield.sol: settle reveals ONLY
 * roundSettled + potFull. Winner identity / winnerIdx is never
 * revealed, in demo or live. The visitor learns their outcome only by
 * decrypting their own claimable balance.
 */
function resolveApiBase(loc) {
  try {
    const override = (new URLSearchParams(loc.search || '').get('api') || '').replace(/\/+$/, '');
    // A crafted link must not point judges at an attacker API: only an
    // https override, or http on this machine, is accepted.
    if (/^https:\/\//.test(override) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(override)) {
      return override.replace(/\/+$/, '');
    }
    // Hosted deployment: Cloudflare Pages serves this page and its
    // /api/* Function proxies server-side to the EC2 bot runner, so
    // judges stay on the pages.dev origin. Local static serving keeps
    // ?api=http://127.0.0.1:8787.
    if (loc.protocol === 'https:' && loc.hostname !== 'localhost' && loc.hostname !== '127.0.0.1') {
      return 'https://ajoshield-api.duckdns.org';
    }
  } catch { /* fall through to demo-only */ }
  return '';
}

const CONFIG = {
  chainIdHex: '0x61', // 97 BSC testnet
  chainName: 'BNB Smart Chain Testnet',
  rpcUrl: 'https://data-seed-prebsc-1-s1.binance.org:8545',
  pot: 400,
  contribution: 100,
  guestLabel: 'Guest Member #4 · 0xDemo…0004',
  // Live bot API base: valid ?api= override wins; hosted https pages
  // default to their own origin; local pages stay demo-only without it.
  apiBase: typeof window !== 'undefined' ? resolveApiBase(window.location) : '',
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
 * same-origin bot API; the stub class below is never used in live mode.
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
    throw new Error('Live mode needs the bot API and the live bundle. Demo mode stays fully clickable.');
  }
  async createCircle() { this.notWired(); }
  async faucetBond() { this.notWired(); }
  async submitEntry() { this.notWired(); }
  async settleRound() { this.notWired(); }
  async decryptOwn() { this.notWired(); }
}

const state = {
  mode: 'demo', // 'demo' | 'live' - live uses the bot API + bundle
  account: null, // optional wallet; never gates the demo
  ethereum: null, // EIP-6963-selected provider (MetaMask preferred)
  connecting: false,
  phase: 'idle', // idle -> created -> bonded -> submitted -> settled -> decrypted
  session: 1,
  client: null,
};
state.client = new DemoAjoClient(state.session);

/*
 * Live session persistence (fix 18 Dec, Step 2 4100): circle state
 * used to live only in page memory, so any reload lost the circle
 * and its bot-API session token. Save it tab-scoped (sessionStorage)
 * after every live step and restore on reload / Live entry. The bot
 * API keeps sessions in memory too: do NOT restart it mid-circle.
 * Reset clears the save. Testnet demo only; token never leaves tab.
 */
const LIVE_SAVE_KEY = 'ajoLiveSession';
function persistLive() {
  try {
    if (!isLive() || !state.client || !state.client.ajoAddress) return;
    const snap = state.client.snapshotSession ? state.client.snapshotSession() : {
      ajoAddress: state.client.ajoAddress, tokenAddress: state.client.tokenAddress,
      botAddresses: state.client.botAddresses, sessionToken: state.client.sessionToken,
      signerAddress: state.client.signerAddress, currentRound: state.client.currentRound,
      depositPerBot: String(state.client.depositPerBot || 450),
    };
    sessionStorage.setItem(LIVE_SAVE_KEY, JSON.stringify({ ...snap, phase: state.phase }));
  } catch (e) { /* storage unavailable: page-memory state still works */ }
}
function readSavedLive() {
  try {
    const raw = sessionStorage.getItem(LIVE_SAVE_KEY);
    const saved = raw ? JSON.parse(raw) : null;
    return saved && saved.ajoAddress && saved.sessionToken ? saved : null;
  } catch (e) { return null; }
}
function clearSavedLive() { try { sessionStorage.removeItem(LIVE_SAVE_KEY); } catch (e) { /* ignore */ } }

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

/*
 * Wallet discovery (EIP-6963). window.ethereum is whoever injected
 * last: with several wallet extensions installed it may NOT be
 * MetaMask, and requests then go to a wallet that never pops up
 * (observed 17 Dec: eth_accounts -32603, Connect button silent).
 * Prefer the announced MetaMask provider, then a providers[] entry
 * flagged isMetaMask, then window.ethereum as last resort.
 */
const announcedWallets = [];
window.addEventListener('eip6963:announceProvider', (e) => {
  if (e.detail && e.detail.provider && !announcedWallets.some((w) => w.provider === e.detail.provider)) {
    announcedWallets.push(e.detail);
  }
});
/*
 * Strict MetaMask identification (fix v2, 18 Dec). The v1 picker used
 * `rdns is io.metamask OR name matches OR provider.isMetaMask` in one
 * find(): several other wallets (Trust, OKX, Phantom, Brave, Rabby)
 * set isMetaMask=true for compatibility, so whichever announced
 * FIRST won, even if real MetaMask announced second. Requests then
 * went to a wallet that never pops up: eth_accounts -32603,
 * eth_requestAccounts pending forever, Connect looks dead.
 * Order now: rdns io.metamask, exact name MetaMask, then isMetaMask
 * with NO other-wallet flag, then the same checks on providers[],
 * then window.ethereum as last resort.
 */
const OTHER_WALLET_FLAGS = ['isTrust', 'isTrustWallet', 'isPhantom', 'isOkxWallet', 'isOKExWallet',
  'isBraveWallet', 'isCoinbaseWallet', 'isRabby', 'isTokenPocket', 'isBitKeep', 'isMathWallet'];
const looksOtherWallet = (p) => !!p && OTHER_WALLET_FLAGS.some((f) => p[f]);
const isRealMetaMask = (p) => !!p && !!p.isMetaMask && !looksOtherWallet(p);
/*
 * ONE provider object for app + live bundle (fix 18 Dec, faucet
 * pending with no MetaMask activity). Before, three independent
 * picks existed: setMode('live') checked a provider and discarded
 * it, Connect set window.__ajoEthereum, and the bundle picked its
 * own on first ensure() and cached it forever (this.eth), never
 * re-reading the shared one. If the bundle's first pick was a
 * different wallet object than the one Connect authorized, sends
 * went to that wallet: pending forever, nothing in MetaMask
 * Activity, and reconnecting in the app could not heal it.
 * Now every pick binds window.__ajoEthereum immediately, the
 * bundle re-reads it on every step and invalidates its cached
 * signer/SDK when it changes, and each provider gets a stable id
 * so the page log proves app and bundle use the same object.
 */
function providerId(p) {
  if (!p) return 'none';
  if (!window.__ajoProviderIds) { window.__ajoProviderIds = new WeakMap(); window.__ajoProviderSeq = 0; }
  if (!window.__ajoProviderIds.has(p)) window.__ajoProviderIds.set(p, ++window.__ajoProviderSeq);
  return '#' + window.__ajoProviderIds.get(p);
}
function providerLabel(p) {
  if (!p) return 'no provider';
  const ann = announcedWallets.find((w) => w.provider === p);
  const who = ann && ann.info ? (ann.info.rdns || ann.info.name || 'announced') : (p === window.ethereum ? 'window.ethereum' : 'unannounced');
  const flags = OTHER_WALLET_FLAGS.concat(['isMetaMask']).filter((f) => p[f]).join('+') || 'no-flags';
  return 'provider ' + providerId(p) + ' (' + who + ', ' + flags + ')';
}
function bindEthereum(eth) {
  if (!eth) return null;
  state.ethereum = eth;
  window.__ajoEthereum = eth; // live bundle must sign with this object
  window.__ajoEthereumLabel = providerLabel(eth);
  bindAccountsChanged(eth);
  return eth;
}
function pickEthereum() {
  // Never switch away from a provider the bundle already bound if
  // it is verifiably MetaMask: consistency beats re-picking.
  const shared = window.__ajoEthereum;
  if (shared && (isRealMetaMask(shared) ||
      announcedWallets.some((w) => w.provider === shared && w.info && w.info.rdns === 'io.metamask'))) return shared;
  const byRdns = announcedWallets.find((w) => w.info && w.info.rdns === 'io.metamask');
  if (byRdns) return byRdns.provider;
  const byName = announcedWallets.find((w) => w.info && /^metamask$/i.test((w.info.name || '').trim()) && !looksOtherWallet(w.provider));
  if (byName) return byName.provider;
  const byFlag = announcedWallets.find((w) => isRealMetaMask(w.provider));
  if (byFlag) return byFlag.provider;
  const eth = window.ethereum;
  if (eth && Array.isArray(eth.providers) && eth.providers.length) {
    return eth.providers.find(isRealMetaMask) || null; // never guess a non-MetaMask here
  }
  return eth || null;
}
async function getEthereum() {
  // Always re-request announcements and wait a beat: returning
  // window.ethereum instantly can beat MetaMask's announcement and
  // hand us whichever other wallet injected last.
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  await new Promise((r) => setTimeout(r, 500));
  return bindEthereum(pickEthereum()); // bind NOW, not only after Connect succeeds
}
/* One-line diagnostic so a dead Connect says WHICH wallets exist. */
function walletDiag() {
  const flags = (p) => p ? OTHER_WALLET_FLAGS.concat(['isMetaMask']).filter((f) => p[f]).join('+') || 'no-flags' : 'none';
  const ann = announcedWallets.map((w) =>
    ((w.info && (w.info.rdns || w.info.name)) || 'unnamed') + '[' + flags(w.provider) + ']').join(', ') || 'none announced';
  const eth = window.ethereum;
  const provs = eth && Array.isArray(eth.providers) ? ' providers[]=' + eth.providers.length : '';
  return 'wallets seen: ' + ann + '; window.ethereum[' + flags(eth) + ']' + provs +
    '; selected ' + providerLabel(window.__ajoEthereum || state.ethereum) +
    '; crossOriginIsolated=' + String(window.crossOriginIsolated);
}
window.__ajoWalletDiag = walletDiag;
/* eth_requestAccounts can pend forever in a wallet that never pops
 * (or behind a stuck earlier request). Without a timeout the button
 * stays disabled and every later click looks dead. Race it. */
function requestWithTimeout(eth, method, ms) {
  return Promise.race([
    eth.request({ method }),
    new Promise((_, reject) => setTimeout(() => {
      const e = new Error('no wallet response in ' + Math.round(ms / 1000) + 's: the request is pending in a wallet that did not pop up. Click the MetaMask toolbar icon and approve/reject any pending request there; if none shows, disable other wallet extensions, fully restart Chrome, unlock MetaMask, then retry. ' + walletDiag());
      e.code = 'AJO_WALLET_TIMEOUT';
      reject(e);
    }, ms)),
  ]);
}
function walletErrorText(err) {
  const code = err && err.code;
  if (code === 4100) return 'the selected MetaMask account is not authorized for this site - unlock MetaMask, select the circle member account, click Connect wallet and approve, then retry the step. Nothing was sent; the circle is preserved, do not reload';
  if (code === 4001) return 'you rejected the request in the wallet';
  if (code === -32002) return 'a wallet request is already pending - click the MetaMask icon in the toolbar and approve it there, then click Connect again';
  if (code === 'AJO_WALLET_TIMEOUT') return err.message;
  if (code === -32603) return 'the wallet returned an internal error - unlock MetaMask, disable other wallet extensions (or set MetaMask as default), fully restart Chrome to clear any stuck pending request, then click Connect again. ' + walletDiag();
  return err && err.message ? err.message : String(err);
}
function bindAccountsChanged(eth) {
  if (!eth || !eth.on || eth.__ajoBound) return;
  eth.__ajoBound = true;
  eth.on('accountsChanged', (a) => {
    state.account = a && a[0] ? a[0] : null;
    $('connectBtn').textContent = state.account
      ? short(state.account) + ' (BSC Testnet 97)'
      : 'Connect wallet (BSC Testnet 97, optional)';
    renderModeLabels();
  });
}

async function connectWallet() {
  // Optional upgrade only. Failure here never blocks the guest demo.
  if (state.connecting) {
    log('walletStatus', 'Wallet: a connection request is already open - click the MetaMask icon in the toolbar and approve it there.');
    return;
  }
  const eth = await getEthereum();
  if (!eth) {
    log('walletStatus', 'Wallet: no MetaMask provider found in this browser (' + walletDiag() + '). Unlock MetaMask, disable other wallet extensions, reload. The guest demo needs no wallet; nothing was faked.');
    return;
  }
  state.connecting = true;
  const btn = $('connectBtn');
  btn.disabled = true;
  btn.textContent = 'Waiting for wallet… check MetaMask icon';
  log('walletStatus', 'Wallet: requesting connection - approve in the MetaMask popup (or click the MetaMask toolbar icon if no popup appears)… ' + walletDiag());
  try {
    // Already-authorized fast path: eth_accounts returns instantly
    // with no prompt when this site is already connected. A -32603
    // or hang here means wrong/locked wallet; fall through to the
    // prompting call, which surfaces the real error or unlock UI.
    let accounts = null;
    try { accounts = await requestWithTimeout(eth, 'eth_accounts', 5000); } catch { accounts = null; }
    if (!accounts || !accounts[0]) {
      // eth_requestAccounts is the call that prompts/unlocks. 30s
      // timeout: a pending-forever request must not kill the button.
      accounts = await requestWithTimeout(eth, 'eth_requestAccounts', 30000);
    }
    if (!accounts || !accounts[0]) throw new Error('wallet returned no account; unlock MetaMask and retry');
    state.account = accounts[0];
    bindEthereum(eth); // same object the live bundle will sign with
    let chainId = await eth.request({ method: 'eth_chainId' });
    if (chainId !== CONFIG.chainIdHex) {
      log('walletStatus', 'Wallet: connected ' + short(state.account) + ' - requesting switch to BSC testnet (97)…');
      try {
        await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CONFIG.chainIdHex }] });
      } catch (switchErr) {
        if (switchErr && switchErr.code === 4902) {
          await eth.request({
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
      chainId = await eth.request({ method: 'eth_chainId' });
      if (chainId !== CONFIG.chainIdHex) throw new Error('wallet is on chain ' + chainId + ', not BSC Testnet 97 (0x61); switch network in MetaMask and retry');
    }
    btn.textContent = short(state.account) + ' (BSC Testnet 97)';
    log('walletStatus', 'Wallet: connected ' + short(state.account) + ' on BSC testnet via ' + providerLabel(eth) + '. ' + (state.mode === 'live' ? 'Live mode signs with this same provider object.' : 'Use Live BSC Testnet with a bot API to sign real transactions; demo mode sends none.'));
    renderModeLabels();
  } catch (err) {
    btn.textContent = 'Connect wallet (BSC Testnet 97, optional)';
    log('walletStatus', 'Wallet: connection failed - ' + walletErrorText(err) + '. The guest demo is unaffected.');
  } finally {
    state.connecting = false;
    btn.disabled = false;
  }
}

const isLive = () => state.mode === 'live';
const MODE_LABELS = {
  demo: { badge: 'DEMO MODE - walletless simulation', flowTag: 'demo skeleton', peekTag: 'sample handles', tag: 'demo',
    buttons: { createBtn: 'Create my circle (demo)', faucetBtn: 'Faucet and post bond (demo)', bidBtn: 'Submit sealed bid (demo)', settleBtn: 'Settle round (demo)', decryptBtn: 'Decrypt my payout (demo)', resetBtn: 'Reset demo circle' } },
  live: { badge: 'LIVE BSC TESTNET · Chain 97', flowTag: 'live chain 97', peekTag: 'live KMS ACL', tag: 'live',
    buttons: { createBtn: 'Create my circle (live)', faucetBtn: 'Faucet and post bond (live)', bidBtn: 'Submit sealed bid (live)', settleBtn: 'Settle round (live)', decryptBtn: 'Decrypt my payout (live)', resetBtn: 'Start new live circle' } },
};
function renderModeLabels() {
  const L = MODE_LABELS[state.mode];
  document.querySelector('[data-testid="demo-mode-badge"]').textContent = L.badge;
  $('flowTag').textContent = L.flowTag;
  $('peekTag').textContent = L.peekTag;
  $('decryptTag').textContent = L.tag;
  $('potTag').textContent = L.tag;
  for (const [id, text] of Object.entries(L.buttons)) $(id).textContent = text;
  $('guestTag').textContent = isLive()
    ? 'Live member' + (state.account ? ' · ' + short(state.account) : ' · connect wallet')
    : 'Guest Member #4 · 0xDemo…0004';
  $('flowIntro').innerHTML = isLive()
    ? 'You are the <strong>live member</strong> in a fresh chain-97 circle with three bots, clean Round 0. Step 1 deploys through the factory and bonds the bots; your wallet signs faucet, deposit, bond, bid, verify and decrypt. Testnet only, small tBNB gas.'
    : 'No wallet needed. You are <strong>Guest Member #4</strong> in a fresh demo circle with three bots, clean Round 0. Click through in under a minute. Connecting a wallet is an optional upgrade for the live version later; it never blocks this demo.';
  $('flowCaption').textContent = isLive()
    ? 'Live mode: real FHE transactions on BSC Testnet (chain 97) via the connected bot API and your wallet. Winner stays sealed.'
    : 'Interactive simulation mirroring AjoShield.sol state transitions and ACL rules; switch to Live BSC Testnet to sign real FHE transactions through the hosted bot API.';
}
function stepError(step, err) {
  log('flowLog', (isLive() ? 'LIVE' : 'DEMO') + ' ' + step + ' failed: ' + (err && err.message ? err.message : err) + (isLive() ? ' No step was marked done and the circle state is preserved in this tab; do not reload and do not create a new circle. If MetaMask showed no prompt, unlock it, select the circle member account, click Connect wallet, then click the step again and approve each prompt.' : ''));
  render();
}

function isWarmupErr(err) {
  const msg = String(err && err.message ? err.message : err || '');
  return /\b(502|503|504)\b|bad gateway|service unavailable|gateway timeout|failed to fetch|networkerror|aborted|timed out|timeout/i.test(msg);
}

function warmupRetryError(stepLabel, btnLabel, err, extraLogId) {
  const detail = String(err && err.message ? err.message : err || 'gateway timeout').slice(0, 140);
  const msg = 'LIVE ' + stepLabel + ': bot runner warming up (' + detail + '). Your session is intact - wait a moment and click "' + btnLabel + '" again to retry this step.';
  log('flowLog', msg);
  if (extraLogId) log(extraLogId, msg);
  render();
}

async function createCircle() {
  if (isLive()) {
    $('createBtn').disabled = true;
    log('createStatus', 'LIVE: deploying a fresh Chain 97 circle via the bot runner...');
    log('flowLog', 'LIVE: no signature needed for Create. Bots deploy and bond, then you faucet and bond.');
  }
  try {
    const r = await state.client.createCircle();
    state.phase = 'created'; persistLive();
    if (isLive()) {
      log('createStatus', 'LIVE circle created on chain 97: ' + r.ajoAddress + ' members [' + r.members.map(short).join(', ') + '], Round 0, bots bonded by the runner. Next, faucet and post your bond.');
      log('flowLog', 'LIVE: circle ready at ' + r.ajoAddress + '. Next, faucet and post your bond (wallet prompts).');
    } else {
      log('createStatus', 'DEMO circle created: [' + r.members.join(', ') + '], Round 0, clean session #' + state.session + '. No chain transaction happened; live version deploys a fresh AjoShield per judge via the bot runner.');
      log('flowLog', 'DEMO: circle ready. Next, faucet and post your bond.');
    }
    log('potLog', (isLive() ? 'LIVE' : 'Idle') + ' - circle created. 0 of 4 sealed entries.');
    renderPeers(); render();
  } catch (err) {
    if (isLive() && isWarmupErr(err)) return warmupRetryError('create circle', 'Create my circle (live)', err, 'createStatus');
    stepError('create circle', err);
  }
}

async function faucetBond() {
  if (isLive()) {
    $('faucetBtn').disabled = true;
    log('flowLog', 'LIVE: encrypting deposit in browser and building Zama FHE input proof (~5-7s), then confirming faucetMint, deposit, and bond on Chain 97...');
  }
  try {
    await state.client.faucetBond();
    state.phase = 'bonded'; persistLive();
    log('flowLog', isLive()
      ? 'LIVE: faucetMint, encrypted deposit and postBondFromDeposit confirmed on chain 97. All 4 members bonded, circle Active, Round 0 open. Now slide your sealed bid.'
      : 'DEMO: faucetMint(guest, 450) → confidentialTransferAndCall deposit → postBondFromDeposit. All 4 members BONDED (sample), circle Active, Round 0 open. Now slide your sealed bid.');
    renderPeers(); render();
  } catch (err) {
    if (isLive() && isWarmupErr(err)) return warmupRetryError('faucet + bond', 'Faucet and post bond (live)', err);
    stepError('faucet + bond', err);
  }
}

async function submitBid() {
  if (isLive()) {
    $('bidBtn').disabled = true;
    log('flowLog', 'LIVE: encrypting your discount bid in browser and building Zama FHE input proof (~5-7s) - plaintext bid never leaves your browser...');
  }
  try {
    const bid = Number($('bidSlider').value);
    const r = await state.client.submitEntry(bid);
    state.phase = 'submitted'; persistLive();
    if (isLive()) {
      log('flowLog', 'LIVE: sealed bid submitted on chain 97. Peers see only encrypted handle ' + r.handle + '. Bots submitted their counter-bids; 4 of 4 sealed entries in, participation reveals nothing.');
      log('potLog', '4 of 4 sealed entries submitted (live). Settle to reveal the public pot-full proof - and nothing else.');
    } else {
      log('flowLog', 'DEMO: sealed bid submitted. Peers see only handle ' + r.handle + ' (sample handle, not a ciphertext). 4 of 4 sealed entries in; participation reveals nothing. ' +
        'Sample scenario (narrator view only): one member contributed short this round and their encrypted bond silently auto-covered the gap - peers see only PAID, pot stays full, nobody learns who had a rough month.');
      log('potLog', '4 of 4 sealed entries submitted (demo). Settle to reveal the public pot-full proof - and nothing else.');
    }
    renderPeers(); render();
  } catch (err) {
    if (isLive() && isWarmupErr(err)) return warmupRetryError('sealed bid', 'Submit sealed bid (live)', err);
    stepError('sealed bid', err);
  }
}

async function settle() {
  $('settleBtn').disabled = true;
  log('flowLog', isLive()
    ? 'LIVE: settleRound running on chain 97, then two-step public potFull decryption (13-actor KMS proof) and on-chain verifyPotFull anchoring...'
    : 'DEMO: settleRound running… simulated public potFull decryption only. Live v2 anchors it on-chain via verifyPotFull / FHE.checkSignatures.');
  try {
    const r = await state.client.settleRound();
    state.phase = 'settled'; persistLive();
    // Only roundSettled + potFull are revealed. No winner, ever.
    if (isLive()) {
      log('flowLog', 'LIVE: roundSettled = ' + r.roundSettled + ', potFull = ' + r.potFull + (r.settleTxHash ? ', settle tx ' + r.settleTxHash : '') + (r.alreadySettled ? ' (round ' + r.round + ' was already settled on chain; no duplicate settle tx)' : '') + '. That is all anyone sees. Every claimable balance updated obliviously; whose jumped stays sealed. Decrypt your own payout to learn your outcome.');
      log('potLog', 'ROUND SETTLED · POT FULL - LIVE potFull proof: pot filled = ' + r.potFull + (r.proofBytes ? ' (' + r.proofBytes + '-byte KMS proof)' : '') + (r.verifyTxHash ? ', anchored on-chain by verifyPotFull tx ' + r.verifyTxHash + '.' : r.potFullVerified ? ', already anchored on-chain.' : ', on-chain verify not anchored: ' + (r.verifyError || 'unknown') + '.') + ' Winner and amounts stay sealed.');
      log('decryptLog', 'Round settled (live). Decrypt your own payout in Step 5 via 0-gas EIP-712 permit - only your balance, only for you.');
    } else {
      log('flowLog', 'DEMO: roundSettled = ' + r.roundSettled + ', potFull = ' + r.potFull + '. That is all anyone sees. Every claimable balance updated obliviously; whose jumped stays sealed. Decrypt your own payout to learn your outcome.');
      log('potLog', 'ROUND SETTLED · POT FULL - DEMO potFull proof: pot filled = true (sample). Live v2 proved relayer public decryption potFull=true and anchored it on-chain with FHE.checkSignatures (verifyPotFull tx 0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b). Winner and amounts stay sealed.');
      log('decryptLog', 'Round settled (demo). Decrypt your own payout in Step 5 - only your balance, only for you.');
    }
    render();
  } catch (err) {
    if (isLive() && isWarmupErr(err)) return warmupRetryError('settle', 'Settle round (live)', err);
    stepError('settle', err);
  }
}

async function decryptPayout() {
  if (isLive()) {
    $('decryptBtn').disabled = true;
    log('decryptLog', 'LIVE: requesting 0-gas EIP-712 permit (cached in browser session - clear payout never touches the chain) and asking the 13-actor threshold KMS to re-encrypt for your key...');
    log('flowLog', 'LIVE: two-step decrypt in progress (0-gas EIP-712 permit -> 13-actor KMS re-encryption -> local browser unlock)...');
  }
  try {
    const r = await state.client.decryptOwn();
    state.phase = 'decrypted'; persistLive();
    const outcome = r.claimable > 0
      ? 'You took the pot this round; peers cannot see that, and your losing-bid privacy held either way.'
      : 'No jump this round; peers cannot tell whether you bid 0 or bid and lost. Your dividend share accrues encrypted and unlocks only after the final round.';
    log('decryptLog', (isLive() ? 'LIVE 0-gas EIP-712 user-decryption' : 'DEMO user-decryption') + ': your claimable payout is ' + r.claimable + (isLive() ? ' (decrypted locally via 13-actor KMS - clear payout never touched the chain). ' : ' (sample data). ') + outcome);
    log('flowLog', isLive()
      ? 'LIVE Round 0 complete. Peek at a peer below to verify live KMS ACL denial, or start a new live circle (Step 1 then spends bot tBNB again).'
      : 'DEMO round complete. Reset the demo circle and replay with a higher or lower urgency bid.');
    render();
  } catch (err) {
    if (isLive() && isWarmupErr(err)) return warmupRetryError('decrypt payout', 'Decrypt my payout (live)', err, 'decryptLog');
    stepError('decrypt payout', err);
  }
}

function resetDemo() {
  state.session += 1;
  state.phase = 'idle';
  if (isLive()) {
    clearSavedLive();
    // Stay live: fresh client, no spend until Step 1 is clicked again.
    state.client = new window.AjoLiveClient.LiveBscAjoClient({ apiBase: CONFIG.apiBase, onStatus: (m) => log('flowLog', m) });
    log('createStatus', 'Idle - ready for a new live circle. Step 1 deploys a fresh AjoShield through the factory and bonds the bots (spends bot tBNB).');
    log('flowLog', 'Idle - live circle reset. Step 1 is clickable now; nothing is spent until you click it.');
    log('potLog', 'Idle - no round settled yet in this live session. 0 of 4 sealed entries.');
  } else {
    state.client = new DemoAjoClient(state.session);
    log('createStatus', 'Idle - fresh circle [bot1, bot2, bot3, Guest Member #4], session #' + state.session + '. When live, the bot runner deploys a fresh AjoShield per judge so nobody inherits a used circle.');
    log('flowLog', 'Idle - demo circle reset (session #' + state.session + '). Step 1 is clickable now, no wallet needed.');
    log('potLog', 'Idle - no round settled yet in this demo session. 0 of 4 sealed entries.');
  }
  log('peekLog', 'Idle - no peek attempted yet. Pick a peer and try.');
  log('decryptLog', 'Idle - settle a round first, then decrypt only your own balance.');
  renderPeers(); renderModeLabels(); render();
}

async function setMode(mode) {
  if (mode === 'live') {
    if (!(await getEthereum())) { log('modeHint','Live mode needs MetaMask (BSC Testnet 97) installed and unlocked. Staying in demo.'); return; }
    if (!CONFIG.apiBase) { log('modeHint','Live needs the hosted site, or ?api=http://127.0.0.1:<port> locally. Staying in demo.'); return; }
    try {
      // Health can 503 on a flaky RPC read even with funded bots
      // (18 Dec); the server now caches/retries, and the client
      // retries too instead of bouncing the judge back to demo on
      // the first slow answer. 3 attempts, 12s each, 503/network only.
      let health = null, healthErr = null;
      for (let attempt = 1; attempt <= 3 && !health; attempt++) {
        log('modeHint', attempt === 1
          ? 'Checking bot runner health...'
          : 'Bot runner warming up (retrying ' + attempt + '/3)...');
        try {
          const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 12000);
          const r = await fetch(CONFIG.apiBase + '/api/health', { signal: ctl.signal }); clearTimeout(t);
          if (r.ok) health = r;
          else {
            let detail = '';
            try { const j = await r.json(); if (j && j.error) detail = ': ' + j.error; } catch (e) { /* non-JSON */ }
            const retryable = r.status === 502 || r.status === 503 || r.status === 504;
            healthErr = new Error((retryable ? 'bot runner warming up' : 'bot runner unavailable') + ' (' + r.status + detail + ') - retry Live in a few seconds');
            if (!retryable) break;
          }
        } catch (e) { healthErr = e; }
        if (!health && attempt < 3) await new Promise((res) => setTimeout(res, 1500 * attempt));
      }
      if (!health) throw healthErr || new Error('bot runner unavailable - retry Live in a few seconds');
      if (!window.AjoLiveClient) await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = 'live-sdk.bundle.js'; sc.onload = res; sc.onerror = () => rej(new Error('live bundle missing: run npm run build:live')); document.head.appendChild(sc); });
      state.mode = 'live'; state.phase = 'idle';
      state.client = new window.AjoLiveClient.LiveBscAjoClient({ apiBase: CONFIG.apiBase, onStatus: (m) => log('flowLog', m) });
      // Resume a saved circle (reload rescue) instead of forcing a
      // fresh Step 1 spend. Phase must be a real saved phase.
      const saved = readSavedLive();
      const resumed = !!(saved && state.client.restoreSession && state.client.restoreSession(saved)
        && PHASE_ORDER.includes(saved.phase) && saved.phase !== 'idle');
      if (resumed) state.phase = saved.phase;
      $('modeLiveBtn').classList.add('is-on'); $('modeLiveBtn').setAttribute('aria-pressed','true');
      $('modeDemoBtn').classList.remove('is-on'); $('modeDemoBtn').setAttribute('aria-pressed','false');
      log('modeHint', resumed
        ? 'Live connected - resumed saved circle ' + state.client.ajoAddress + ' at phase ' + state.phase + '. Do not create a new circle; continue at the highlighted step and approve MetaMask prompts.'
        : 'Live connected. Step 1 deploys a fresh AjoShield for your wallet.');
      log('createStatus', resumed
        ? 'LIVE circle resumed: ' + state.client.ajoAddress + ' members [' + [saved.signerAddress, ...(state.client.botAddresses || [])].map(short).join(', ') + '], phase ' + state.phase + '.'
        : 'Idle - live mode. Step 1 deploys a fresh AjoShield through the factory and bonds the three bots on chain 97.');
      log('flowLog', resumed
        ? 'LIVE: circle ' + state.client.ajoAddress + ' restored after reload. Click Connect wallet (member account), then continue at the highlighted step.'
        : 'Idle - LIVE BSC Testnet connected. Step 1 creates your live circle; wallet prompts follow in Steps 2, 3 and 5.');
      log('potLog', 'Idle - no round settled yet in this live session. 0 of 4 sealed entries.');
      log('decryptLog', 'Idle - settle a live round first, then decrypt only your own balance.');
      log('peekLog', 'Idle - create a live circle and submit bids first, then try decrypting a peer.');
      renderModeLabels(); renderPeers(); render();
    } catch (err) { log('modeHint','Could not enter live mode (' + (err && err.message ? err.message : err) + '). Staying in demo.'); }
    return;
  }
  state.mode = 'demo'; state.phase = 'idle'; state.client = new DemoAjoClient(state.session);
  $('modeDemoBtn').classList.add('is-on'); $('modeDemoBtn').setAttribute('aria-pressed','true');
  $('modeLiveBtn').classList.remove('is-on'); $('modeLiveBtn').setAttribute('aria-pressed','false');
  log('modeHint','Demo mode. Live signing uses the hosted bot API plus MetaMask on chain 97.');
  renderModeLabels(); renderPeers(); render();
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
    ['v2.1 Factory (Sourcify exact_match)', '0x8A9D00936E2a55923A3E1C1d9b77f44382B4d4BC (WrappersRegistry verified)'],
    ['v2.1 Credit Passport (isolated v0.14)', '0x3Bc08e928fF8657b31161C1DC62B7da68677CC6f (zero AjoShield blast radius)'],
    ['v2.1 Canonical cUSDCMock circle (live)', '0xE0ec8Bf99007800800005A9E63393B2f4013E8F0, isCanonicalCircle = true, verifyPotFull tx 0xab720ebb995606aae03edc5b9c9838627cfcf9cd68965111c255bd4a279167fa, blind withdraw(361) tx 0xe9143e913d2e31be82cff108248cc7b1976a7d4b2b12cf3c8f9457e1a9a72d8e'],
    ['Circle (live v2 factory session)', '0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A'],
    ['Factory (v2 baseline)', '0x467453E2B7193A0eb0537477F1C7899C83E58c88'],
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
    ['v2.1 Canonical payout + tie-break (live)', 'claimableOf 361 -> 0 after blind withdraw(361); FHE.randEuint16() uniform tie-breaking active'],
    ['v2.1 Delegated Credit Passport (v0.14)', 'AjoCreditPassport 0x3Bc0…CC6f isolates cleanStanding for time-bounded revocable IACL delegation'],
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
  const bots = isLive() && state.client && state.client.botAddresses ? state.client.botAddresses : [];
  const paid = ['submitted', 'settled', 'decrypted'].includes(state.phase);
  $('peerHandles').innerHTML = names.map((n, i) => {
    const who = isLive() ? n + (bots[i] ? ' · ' + short(bots[i]) : '') : n;
    const handleLine = isLive()
      ? 'sealed bid handle (live, read from chain on peek)'
      : 'sealed bid handle (sample)<code>' + sampleHandle(n + '-session-' + state.session) + '</code>';
    return '<li><strong>' + who + '</strong> <span class="tag" data-testid="status-badge" data-badge>' + (paid ? 'PAID' : 'MEMBER') + '</span> ' + handleLine +
      '<button class="btn btn-ghost" type="button" data-peek="' + n + '" data-peek-index="' + i + '" data-testid="peek-peer-' + (i + 1) + '">Try decrypt</button>' +
      '<p class="small" data-testid="peek-peer-' + (i + 1) + '-result">Idle - not attempted yet.</p></li>';
  }).join('');
  document.querySelectorAll('[data-peek]').forEach((b) => {
    b.addEventListener('click', async () => {
      const result = b.parentElement.querySelector('[data-testid$="-result"]');
      if (!isLive()) {
        const msg = 'ACL DENIED (demo of the real rule): ' + b.dataset.peek + "'s bid has no member ACL - not for you, not for an outsider, not even for " + b.dataset.peek + ' later. Losing bids stay sealed forever.';
        log('peekLog', msg); if (result) result.textContent = msg; return;
      }
      if (!state.client.ajoAddress || !paid) {
        const msg = 'LIVE: create your circle and submit bids first (Steps 1-3), then peek reads the real peer handle from chain 97.';
        log('peekLog', msg); if (result) result.textContent = msg; return;
      }
      b.disabled = true;
      log('peekLog', 'LIVE: reading ' + b.dataset.peek + "'s raw slot-13 handle from chain and asking the KMS to decrypt it…");
      try {
        const r = await state.client.tryPeerDecrypt(Number(b.dataset.peekIndex));
        const msg = r.error + ' Handle ' + r.handle + '. Losing bids stay sealed forever.';
        log('peekLog', msg); if (result) result.textContent = msg;
      } catch (err) {
        const msg = 'LIVE peek failed: ' + (err && err.message ? err.message : err);
        log('peekLog', msg); if (result) result.textContent = msg;
      } finally { b.disabled = false; }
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
  renderModeLabels();
  renderPeers();
  renderXray();
  wireV21Panels();
  render(); // auto-start: Guest Member #4, Step 1 clickable on arrival
  // Reload rescue: a saved live circle in this tab re-enters Live
  // automatically (health + bundle), restoring phase and session.
  if (CONFIG.apiBase && readSavedLive()) void setMode('live');
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  bindAccountsChanged(pickEthereum());
}

function wireV21Panels() {
  const demos = {
    'peer-bid': 'ACL DENIED (demo): bot1 raw slot-13 _roundBid handle has zero member ACL - peers and outsiders cannot decrypt losing bids.',
    'own-bid': 'ACL DENIED (demo): even your own slot-13 _roundBid handle carries zero ACL - receipt-free coercion resistance prevents proving a bid.',
    'peer-claimable': 'ACL DENIED (demo): bot1 claimableOf handle is private to bot1 only - winner stays sealed after settleRound().',
    'verify-pot': 'ON-CHAIN VERIFIED (demo mirror of v2.1 live circle 0xE0ec…E8F0): potFullVerified[0]=true, outcome=true, isCanonicalCircle=true.',
  };
  document.querySelectorAll('[data-attack]').forEach((btn) => btn.addEventListener('click', async () => {
    const kind = btn.dataset.attack;
    if (!isLive()) return log('attackLog', demos[kind] || 'Checked.');
    if (!state.client?.ajoAddress || !state.client?.runXrayAttack) return log('attackLog', 'LIVE: create a live circle and submit Step 3 first.');
    btn.disabled = true; log('attackLog', 'LIVE: running Chain 97 threat-model check (' + kind + ')…');
    try { const r = await state.client.runXrayAttack(kind); log('attackLog', r.error + (r.handle ? ' Handle ' + r.handle : '')); }
    catch (e) { log('attackLog', 'LIVE check failed: ' + (e?.message || e)); }
    finally { btn.disabled = false; }
  }));
  const runPassport = async (mode) => {
    const v = ($('verifierInput')?.value || '').trim();
    const ttl = Number($('ttlSelect')?.value || 24);
    if (!/^0x[a-fA-F0-9]{40}$/.test(v)) return log('passportLog', 'Enter a valid 0x lender/verifier address first.');
    if (!isLive()) return log('passportLog', mode === 'del'
      ? 'DEMO v0.14 delegation: published cleanStanding to AjoCreditPassport (0x3Bc0…CC6f) for ' + short(v) + ' (' + ttl + 'h). Blast radius on AjoShield = 0 handles.'
      : 'DEMO v0.14 revocation: revoked ' + short(v) + ' on AjoCreditPassport (expiry -> 0).');
    const fn = mode === 'del' ? state.client?.publishAndDelegatePassport : state.client?.revokePassportDelegation;
    if (!fn || (mode === 'del' && !state.client?.ajoAddress)) return log('passportLog', 'LIVE: connect Live BSC Testnet and complete a circle first.');
    const btn = $(mode === 'del' ? 'delegatePassportBtn' : 'revokePassportBtn');
    btn.disabled = true;
    try {
      const r = mode === 'del' ? await state.client.publishAndDelegatePassport(v, ttl) : await state.client.revokePassportDelegation(v);
      log('passportLog', mode === 'del'
        ? 'LIVE v0.14 delegated on AjoCreditPassport to ' + short(v) + ' for ' + ttl + 'h (tx ' + short(r.delegateTx) + '). AjoShield handles remain sealed.'
        : 'LIVE v0.14 delegation revoked for ' + short(v) + ' (tx ' + short(r.txHash) + ').');
    } catch (e) { log('passportLog', 'LIVE passport action failed: ' + (e?.message || e)); }
    finally { btn.disabled = false; }
  };
  $('delegatePassportBtn')?.addEventListener('click', () => runPassport('del'));
  $('revokePassportBtn')?.addEventListener('click', () => runPassport('rev'));
  $('shieldUsdcBtn')?.addEventListener('click', async () => {
    const amt = Number($('wrapAmountInput')?.value || 450);
    if (!isLive()) return log('wrapperLog', 'DEMO ERC-7984 wrap: simulated USDCMock.mint(' + amt + ') -> approve -> cUSDCMock.wrap(' + amt + ') (rate 1:1).');
    if (!state.client?.shieldCanonicalUsdc) return log('wrapperLog', 'LIVE: switch to Live BSC Testnet with MetaMask connected first.');
    const btn = $('shieldUsdcBtn'); btn.disabled = true;
    try { const r = await state.client.shieldCanonicalUsdc(amt); log('wrapperLog', 'LIVE wrapped ' + r.amount + ' USDCMock -> cUSDCMock (wrap tx ' + short(r.wrapTx) + ').'); }
    catch (e) { log('wrapperLog', 'LIVE wrap failed: ' + (e?.message || e)); }
    finally { btn.disabled = false; }
  });
}

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', wire);

// Exported for local logic simulation under Node; unused in browser.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { resolveApiBase, DemoAjoClient, LiveBscAjoClient, sampleHandle, CONFIG, LIVE_PROOF, MODE_LABELS, pickEthereum, getEthereum, bindEthereum, providerId, providerLabel, walletErrorText, announcedWallets, walletDiag, isRealMetaMask, LIVE_SAVE_KEY, persistLive, readSavedLive, clearSavedLive, state };
}
