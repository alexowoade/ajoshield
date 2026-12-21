// Try to spy on Round 0: inspect the real Chain 97 receipts of a settled
// v3 hardened circle, then read its current state live. No wallet, no
// transaction. Probes 1 to 4 inspect recorded receipts; only the verify
// button reads live state. Nothing here attacks in the browser, and no
// live value is hardcoded: phase, round and nonces are read on click.
const CHAIN97 = {
  rpcUrls: [
    "https://bsc-testnet-rpc.publicnode.com",
    "https://data-seed-prebsc-2-s2.binance.org:8545",
    "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
  ],
  explorer: "https://testnet.bscscan.com",
  // Settled v3 hardened proof circle. This is not the live interactive
  // demo circle above, which stays pinned to the proven v2.1 wiring
  // until an explicit cutover.
  circle: "0xb3830C2cCBc788a7738305f8680441A905E49E61",
  relayer: "0x53E694340aAC062deB1003AF4Fe7252C98594188",
  member1: "0xf7cceC9Aa2B823398Bd650c7817Fd775B4168844",
  bot1: "0x5c6dA4F70fdBE0E265C382B123860e75757f72c8",
  bot2: "0x2271449e996f3eaF5277AdB1E8C2d6F264B91674",
  bot3: "0xe6FE2F4fCB8E6cbdfd8d2D3C5dF35E4a0D6EAC49",
  // Selectors verified against the contract signatures:
  // phase() currentRound() roundSettled(uint256) relayNonce(address,address)
  selectors: {
    phase: "0xb1c9fe6e",
    currentRound: "0x8a19c8bc",
    roundSettled: "0xb7d34d8e",
    relayNonce: "0xcc24dc50",
  },
};

const PROBES = {
  bidder: {
    title: "Attempt 1: Expose who bid highest for early cash",
    badge: "Ciphertext only",
    summary:
      "Every sealed bid enters as a Zama FHE euint64 handle. settleRound compares the bids and enforces the 20% discount cap (maxDiscountBps 2000) homomorphically, so the receipt shows no plaintext bid and no bidder ranking. Who needed emergency cash stays sealed.",
    facts: [
      { label: "Hardened circle", value: CHAIN97.circle, href: `${CHAIN97.explorer}/address/${CHAIN97.circle}` },
      { label: "settleRound tx", value: "0x9fea2ef3ed224126ce3834c1c39e072ca75c0a64ebf3732e4e9060ee13693d03", href: `${CHAIN97.explorer}/tx/0x9fea2ef3ed224126ce3834c1c39e072ca75c0a64ebf3732e4e9060ee13693d03` },
      { label: "Receipt", value: "Block 149713187, status success, 3,149,734 gas" },
    ],
    envelopes: false,
  },
  gas: {
    title: "Attempt 2: Trace who paid gas to submit a bid",
    badge: "Partly visible",
    summary:
      "Honest limit first: an observer can see bot1 paid for one atomic relayed batch, and when it landed. What the receipt does not show is bot2 or bot3 broadcasting a bid transaction of their own. They signed EIP-712 messages off-chain, spent no gas on bidding, and their relay nonces still advanced. Read the current nonces live with the verify button below.",
    facts: [
      { label: "AjoShieldRelayer", value: CHAIN97.relayer, href: `${CHAIN97.explorer}/address/${CHAIN97.relayer}` },
      { label: "Relayed batch tx", value: "0x3c2e2db19449b27d35c34ac4e1106aa37920b039fd20042765aa9aae6b829239", href: `${CHAIN97.explorer}/tx/0x3c2e2db19449b27d35c34ac4e1106aa37920b039fd20042765aa9aae6b829239` },
      { label: "Receipt", value: "Block 149713176, sender bot1, status success, 2,107,357 gas" },
    ],
    envelopes: false,
  },
  winner: {
    title: "Attempt 3: Catch the winner by watching payout timing",
    badge: "4 uniform envelopes",
    summary:
      "Nobody waits to withdraw alone. One permissionless distributeRoundBatch transaction sends four identical encrypted ERC-7984 transfers in the same block: three silent-zero envelopes and one payout, indistinguishable from outside.",
    facts: [
      { label: "distributeRoundBatch tx", value: "0xed24b00d90350712caf30561c85f8b221802acaed9d786bcaa717210b3629657", href: `${CHAIN97.explorer}/tx/0xed24b00d90350712caf30561c85f8b221802acaed9d786bcaa717210b3629657` },
      { label: "Receipt", value: "Block 149713200, status success, 1,713,919 gas, all 4 members in one transaction" },
    ],
    envelopes: true,
  },
  acl: {
    title: "Attempt 4: Decrypt a peer balance or claimable pot",
    badge: "Decrypt denied",
    summary:
      "The encrypted handle itself is public, anyone can read it. What fails is decryption: each bond, deposit and claimable handle is ACL-bound to its owner, so a peer or BscScan observer asking the Zama relayer to decrypt it is denied. That denial was proven in the live ACL matrix; this panel does not re-attempt decryption in your browser. Public state such as roundSettled(0) stays readable, and the verify button reads it live.",
    facts: [
      { label: "Public by design", value: "Membership, timing, roundSettled(0), encrypted handles" },
      { label: "Denied", value: "Decrypting a peer claimableOf or bondOf handle: Zama FHEVM ACL denied" },
      { label: "Circle create tx", value: "0xe9dde9286abf1d246c7a6aadf4ae88fd393a520c7ba6c0179b51528ef7f5c652", href: `${CHAIN97.explorer}/tx/0xe9dde9286abf1d246c7a6aadf4ae88fd393a520c7ba6c0179b51528ef7f5c652` },
    ],
    envelopes: false,
  },
};

const ENVELOPE_MEMBERS = [
  { name: "Member 1 (deployer)", addr: "0xf7cc...8844" },
  { name: "bot1", addr: "0x5c6d...72c8" },
  { name: "bot2", addr: "0x2271...1674" },
  { name: "bot3", addr: "0xe6FE...AC49" },
];

function padAddr(addr) {
  return addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

async function ethCall(to, data) {
  let lastErr = null;
  for (const url of CHAIN97.rpcUrls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_call",
          params: [{ to, data }, "latest"],
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || "RPC error");
      return json.result;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("RPC unavailable");
}

function renderProbe(key, root) {
  const probe = PROBES[key];
  if (!probe) return;

  root.querySelectorAll(".spy-btn").forEach((btn) => {
    btn.setAttribute("aria-pressed", btn.dataset.probe === key ? "true" : "false");
  });

  const readout = root.querySelector("#spy-readout");
  readout.replaceChildren();

  const head = document.createElement("div");
  head.className = "spy-readout-head";
  const title = document.createElement("h3");
  title.className = "spy-readout-title";
  title.textContent = probe.title;
  const badge = document.createElement("span");
  badge.className = "spy-badge";
  badge.textContent = probe.badge;
  head.append(title, badge);

  const summary = document.createElement("p");
  summary.className = "spy-summary";
  summary.textContent = probe.summary;

  const list = document.createElement("ul");
  list.className = "spy-facts";
  for (const fact of probe.facts) {
    const li = document.createElement("li");
    const strong = document.createElement("strong");
    strong.textContent = `${fact.label}: `;
    li.append(strong);
    if (fact.href) {
      const a = document.createElement("a");
      a.href = fact.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      const code = document.createElement("code");
      code.textContent = fact.value;
      a.append(code);
      li.append(a);
    } else {
      const span = document.createElement("span");
      span.textContent = fact.value;
      li.append(span);
    }
    list.append(li);
  }

  readout.append(head, summary, list);

  if (probe.envelopes) {
    const grid = document.createElement("div");
    grid.className = "spy-envelopes";
    for (const m of ENVELOPE_MEMBERS) {
      const card = document.createElement("div");
      card.className = "spy-envelope";
      const lbl = document.createElement("span");
      lbl.className = "spy-envelope-label";
      lbl.textContent = `${m.name} (${m.addr})`;
      const tag = document.createElement("span");
      tag.className = "spy-envelope-tag";
      tag.textContent = "ERC-7984 euint64, sealed";
      card.append(lbl, tag);
      grid.append(card);
    }
    readout.append(grid);
  }
}

function initSpyRound0() {
  const root = document.getElementById("spy-round0");
  if (!root) return;

  root.querySelectorAll(".spy-btn").forEach((btn) => {
    btn.addEventListener("click", () => renderProbe(btn.dataset.probe, root));
  });

  const verifyBtn = root.querySelector("#spy-verify-live");
  const rpcStatus = root.querySelector("#spy-rpc-status");
  if (verifyBtn && rpcStatus) {
    verifyBtn.addEventListener("click", async () => {
      verifyBtn.disabled = true;
      rpcStatus.textContent = "Querying BSC Testnet (Chain 97) RPC...";
      try {
        const settledData = CHAIN97.selectors.roundSettled + "0".repeat(64);
        const nonceData = (member) =>
          CHAIN97.selectors.relayNonce + padAddr(CHAIN97.circle) + padAddr(member);
        const [phaseHex, roundHex, settledHex, bot2NonceHex, bot3NonceHex] =
          await Promise.all([
            ethCall(CHAIN97.circle, CHAIN97.selectors.phase),
            ethCall(CHAIN97.circle, CHAIN97.selectors.currentRound),
            ethCall(CHAIN97.circle, settledData),
            ethCall(CHAIN97.relayer, nonceData(CHAIN97.bot2)),
            ethCall(CHAIN97.relayer, nonceData(CHAIN97.bot3)),
          ]);
        const phases = ["Uninit", "Bonding", "Active", "Complete", "Aborted"];
        const phaseNum = Number(BigInt(phaseHex));
        const phaseName = phases[phaseNum] ?? String(phaseNum);
        rpcStatus.textContent =
          `Live Chain 97 OK: phase=${phaseName}, currentRound=${BigInt(roundHex)}, ` +
          `roundSettled(0)=${BigInt(settledHex) !== 0n}, ` +
          `bot2 relayNonce=${BigInt(bot2NonceHex)}, bot3 relayNonce=${BigInt(bot3NonceHex)}`;
      } catch (err) {
        rpcStatus.textContent =
          `RPC check unavailable (${err.message}). Inspect the linked BscScan Testnet receipts above.`;
      } finally {
        verifyBtn.disabled = false;
      }
    });
  }

  renderProbe("bidder", root);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initSpyRound0);
} else {
  initSpyRound0();
}
