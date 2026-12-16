'use strict';
/*
 * AjoShield judge demo UI skeleton (16 Dec 2026).
 * DEMO MODE: no contract is deployed yet (target BSC testnet 21 Dec),
 * the @fhevm/sdk adapter is wired after the 22 Dec Zama workshop, and
 * the bot-runner backend endpoint below is a placeholder. Wallet
 * detection/connection is real; every circle action after that runs a
 * local state machine with sample data, labelled demo in the UI.
 * Nothing here presents sample data as a live chain result.
 */
const CONFIG = {
  chainIdHex: '0x61', // 97 BSC testnet
  chainName: 'BNB Smart Chain Testnet',
  rpcUrl: 'https://data-seed-prebsc-1-s1.binance.org:8545',
  // Placeholder: January long-lived Node service hosting bot-runner.
  backendUrl: '/api/create-judge-session',
  pot: 400,
  contribution: 100,
};

const state = {
  account: null,
  step: 'connect', // connect -> create -> faucet -> bid -> settle -> done
  myBid: 40,
  settled: false,
  // Sample bot bids for the demo state machine only. Labelled sample in UI.
  sampleBotBids: [10, 0, 30],
};

const $ = (id) => document.getElementById(id);
const log = (id, msg) => { $(id).textContent = msg; };

function sampleHandle(seed) {
  // Deterministic sample handle for display only. NOT a ciphertext.
  let h = 0x811c9dc5;
  const s = 'sample-' + seed;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  const part = (h >>> 0).toString(16).padStart(8, '0');
  return '0x' + (part + part + part + part + part + part + part + part).slice(0, 64);
}

function renderSteps() {
  const order = ['connect', 'create', 'faucet', 'bid', 'settle'];
  const idx = state.step === 'done' ? order.length : order.indexOf(state.step);
  document.querySelectorAll('#steps li').forEach((li) => {
    const i = order.indexOf(li.dataset.step);
    li.classList.toggle('done', i < idx);
    li.classList.toggle('active', i === idx);
  });
  $('createBtn').disabled = state.step !== 'create';
  $('faucetBtn').disabled = state.step !== 'faucet';
  $('bidBtn').disabled = state.step !== 'bid';
  $('settleBtn').disabled = state.step !== 'settle';
  $('decryptBtn').disabled = !state.settled;
}

async function connectWallet() {
  if (!window.ethereum) {
    log('connectStatus', 'No wallet found in this browser. Install MetaMask (or open in a wallet browser), then try again. Nothing was faked.');
    return;
  }
  try {
    const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
    state.account = accounts[0];
    const chainId = await window.ethereum.request({ method: 'eth_chainId' });
    if (chainId !== CONFIG.chainIdHex) {
      log('connectStatus', 'Connected ' + short(state.account) + ' — requesting switch to BSC testnet (97)…');
      try {
        await window.ethereum.request({
          method: 'wallet_switchEthereumChain',
          params: [{ chainId: CONFIG.chainIdHex }],
        });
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
    $('connectBtn').textContent = short(state.account);
    log('connectStatus', 'Connected ' + short(state.account) + ' on BSC testnet. Demo mode: no transaction will be sent from this skeleton.');
    if (state.step === 'connect') state.step = 'create';
  } catch (err) {
    log('connectStatus', 'Wallet connection failed or was rejected: ' + (err && err.message ? err.message : err));
  }
  renderSteps();
}

function short(addr) { return addr ? addr.slice(0, 6) + '…' + addr.slice(-4) : ''; }

async function createCircle() {
  log('createStatus', 'Requesting a fresh circle from the bot runner…');
  try {
    // Placeholder endpoint. Until the January backend exists this fails
    // honestly and we fall through to the labelled demo state machine.
    const res = await fetch(CONFIG.backendUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ judge: state.account }),
    });
    if (!res.ok) throw new Error('backend returned ' + res.status);
    const data = await res.json();
    log('createStatus', 'Circle created at ' + data.ajoAddress + ' (live backend response).');
  } catch (err) {
    log('createStatus', 'Backend not hosted yet (' + err.message + '). Continuing in DEMO MODE with sample data: fresh circle [you, bot1, bot2, bot3], bots bonded. No chain transaction happened.');
  }
  state.step = 'faucet';
  renderSteps();
}

function faucetBond() {
  log('flowLog', 'DEMO: faucetMint(you, 450) → confidentialTransferAndCall deposit → postBondFromDeposit. Bond posted (sample). Circle active, Round 0 open.');
  state.step = 'bid';
  renderPeers();
  renderSteps();
}

function submitBid() {
  state.myBid = Number($('bidSlider').value);
  log('flowLog', 'DEMO: sealed bid submitted. Peers see only handle ' + sampleHandle('you') + ' (sample handle, not a ciphertext). Bots submit their sealed bids too; participation reveals nothing.');
  state.step = 'settle';
  renderSteps();
}

function settle() {
  const bids = [state.myBid, ...state.sampleBotBids];
  const winBid = Math.max(...bids);
  const iWon = state.myBid === winBid && state.myBid > 0;
  const remainder = winBid % 3;
  const payout = CONFIG.pot - winBid + remainder;
  state.settled = true;
  state.demoPayout = iWon ? payout : 0;
  state.step = 'done';
  log('flowLog', 'DEMO settleRound complete. Sample outcome: winning discount ' + winBid + ', payout ' + payout + ' credited obliviously. On chain, outsiders would see only roundSettled + potFull proof; winner identity stays sealed.');
  log('potLog', 'DEMO potFull proof: pot filled = true (sample). Live version verifies the relayer cleartext signature on-chain with FHE.checkSignatures.');
  log('decryptLog', 'Round settled (demo). You can decrypt your own payout now.');
  renderSteps();
}

function decryptPayout() {
  log('decryptLog', 'DEMO user-decryption: your claimable payout is ' + state.demoPayout + ' (sample data). ' +
    (state.demoPayout > 0 ? 'You took the pot this round; peers cannot see that.' : 'No jump this round; peers cannot tell whether you bid 0 or bid and lost.'));
}

function renderPeers() {
  const names = ['bot1', 'bot2', 'bot3'];
  $('peerHandles').innerHTML = names.map((n) =>
    '<li><strong>' + n + '</strong> sealed bid handle (sample)<code>' + sampleHandle(n) + '</code>' +
    '<button class="btn btn-ghost" type="button" data-peek="' + n + '">Try decrypt</button></li>'
  ).join('');
  document.querySelectorAll('[data-peek]').forEach((b) => {
    b.addEventListener('click', () => {
      log('peekLog', 'ACL DENIED (demo of the real rule): ' + b.dataset.peek + "'s bid has no member ACL — not for you, not for an outsider, not even for " + b.dataset.peek + ' later. Losing bids stay sealed forever.');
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
  const slider = $('bidSlider');
  const sync = () => {
    $('bidOut').textContent = slider.value;
    $('receiveOut').textContent = CONFIG.pot - Number(slider.value);
  };
  slider.addEventListener('input', sync);
  sync();
  renderPeers();
  renderSteps();
  if (window.ethereum) {
    window.ethereum.on && window.ethereum.on('accountsChanged', (a) => {
      state.account = a && a[0] ? a[0] : null;
      $('connectBtn').textContent = state.account ? short(state.account) : 'Connect wallet';
    });
  }
}

document.addEventListener('DOMContentLoaded', wire);
