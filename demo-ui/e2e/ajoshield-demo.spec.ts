import { expect, Page, test } from "@playwright/test";

/**
 * Semantic data-testid hooks, decoupled from step numbers and copy.
 * Invariants enforced on every run:
 * 1. Strictly walletless: no window.ethereum, full flow still clicks.
 * 2. Sealed winner: settlement reveals only ROUND SETTLED + POT FULL,
 *    winner stays SEALED, no winner identity anywhere in the panel.
 * 3. Peer privacy: all three Peek at Peers buttons give ACL DENIED,
 *    before and after settlement.
 * 4. Clean runtime/layout: zero console/page errors, no horizontal
 *    overflow, no wrapped/clipped status badge, desktop to mobile.
 */
const ID = {
  demoBadge: "demo-mode-badge",
  statusBadge: "status-badge",
  statusBar: "status-bar",
  bidSlider: "urgency-bid-slider",
  bidReadout: "urgency-bid-value",
  peekPeerBtn: (n: 1 | 2 | 3) => `peek-peer-${n}`,
  peekPeerResult: (n: 1 | 2 | 3) => `peek-peer-${n}-result`,
  createCircleBtn: "action-create-circle",
  bondBtn: "action-bond",
  submitEntryBtn: "action-submit-entry",
  settleRoundBtn: "action-settle-round",
  settlementPanel: "settlement-panel",
  winnerStatus: "settlement-winner-status",
  decryptOwnBtn: "action-decrypt-own",
  ownOutcomePanel: "own-outcome-panel",
  resetDemoBtn: "action-reset-demo",
  xrayPanel: "xray-panel",
  xrayPublic: "xray-public",
  xrayMember: "xray-member",
} as const;

interface ErrorTracker {
  consoleErrors: string[];
  pageErrors: string[];
}

async function prepareWalletlessPage(page: Page): Promise<ErrorTracker> {
  const tracker: ErrorTracker = { consoleErrors: [], pageErrors: [] };

  // Guarantee zero injected EIP-1193 wallet provider before app scripts boot.
  await page.addInitScript(() => {
    try {
      delete (window as unknown as Record<string, unknown>).ethereum;
    } catch {
      Object.defineProperty(window, "ethereum", {
        value: undefined,
        configurable: true,
      });
    }
  });

  page.on("console", (msg) => {
    if (msg.type() === "error") tracker.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    tracker.pageErrors.push(err.stack ?? err.message);
  });
  return tracker;
}

async function assertNoLayoutOrBadgeOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate((badgeTestId) => {
    const doc = document.documentElement;
    const horizontalOverflowPx = doc.scrollWidth - doc.clientWidth;

    const badges = Array.from(
      document.querySelectorAll<HTMLElement>(
        `[data-testid="${badgeTestId}"], [data-badge]`,
      ),
    ).filter((el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0;
    });

    const badBadges: Array<{ text: string; reason: string }> = [];
    for (const el of badges) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const fontSize = parseFloat(style.fontSize) || 14;
      const lineHeight =
        style.lineHeight === "normal" ? fontSize * 1.35 : parseFloat(style.lineHeight);
      const padY =
        (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      const borderY =
        (parseFloat(style.borderTopWidth) || 0) +
        (parseFloat(style.borderBottomWidth) || 0);
      const contentHeight = rect.height - padY - borderY;

      if (contentHeight > lineHeight * 1.6) {
        badBadges.push({
          text: (el.textContent ?? "").trim(),
          reason: `wrapped (${Math.round(contentHeight)}px > ${Math.round(lineHeight * 1.6)}px)`,
        });
      } else if (el.scrollWidth > el.clientWidth + 1) {
        badBadges.push({
          text: (el.textContent ?? "").trim(),
          reason: `clipped (${el.scrollWidth}px > ${el.clientWidth}px)`,
        });
      } else if (rect.right > window.innerWidth + 1 || rect.left < -1) {
        badBadges.push({
          text: (el.textContent ?? "").trim(),
          reason: `outside viewport (left=${Math.round(rect.left)}, right=${Math.round(rect.right)}, vw=${window.innerWidth})`,
        });
      }
    }
    return { horizontalOverflowPx, badgeCount: badges.length, badBadges };
  }, ID.statusBadge);

  expect(
    metrics.horizontalOverflowPx,
    `Page has ${metrics.horizontalOverflowPx}px horizontal overflow`,
  ).toBeLessThanOrEqual(0);
  expect(metrics.badgeCount, "Expected at least one status badge to audit").toBeGreaterThan(0);
  expect(
    metrics.badBadges,
    `Badge overflow/wrap issues: ${JSON.stringify(metrics.badBadges)}`,
  ).toEqual([]);
}

async function assertAllPeeksDenied(page: Page): Promise<void> {
  for (const peerIdx of [1, 2, 3] as const) {
    const peekBtn = page.getByTestId(ID.peekPeerBtn(peerIdx));
    await expect(peekBtn).toBeEnabled();
    await peekBtn.click();
    const result = page.getByTestId(ID.peekPeerResult(peerIdx));
    await expect(result).toBeVisible();
    await expect(result).toContainText(/ACL DENIED/i);
  }
}

test.describe("AjoShield walletless demo mode", () => {
  test("completes full round without wallet, preserves sealed winner, enforces peer ACL DENIED, and logs zero errors", async ({
    page,
  }) => {
    const errors = await prepareWalletlessPage(page);

    await page.goto("/");
    await page.waitForLoadState("networkidle");

    // 1. Strictly walletless environment, DEMO MODE visible.
    const hasEthereum = await page.evaluate(
      () => Boolean((window as { ethereum?: unknown }).ethereum),
    );
    expect(hasEthereum).toBe(false);
    await expect(page.getByTestId(ID.demoBadge)).toBeVisible();
    await expect(page.getByTestId(ID.demoBadge)).toContainText(/DEMO MODE/i);
    await expect(page.getByTestId(ID.createCircleBtn)).toContainText("(demo)");

    // 2. Status bars render explicit idle labels, never blank boxes.
    const statusBars = page.getByTestId(ID.statusBar);
    const barCount = await statusBars.count();
    expect(barCount).toBeGreaterThan(0);
    for (let i = 0; i < barCount; i++) {
      const text = (await statusBars.nth(i).innerText()).trim();
      expect(text.length, `Status bar #${i} should show an idle label`).toBeGreaterThan(0);
    }

    // 3. Initial gating: create clickable on arrival, bond locked
    //    until the circle exists. Session state gates, never wallet.
    await expect(page.getByTestId(ID.createCircleBtn)).toBeEnabled();
    await expect(page.getByTestId(ID.bondBtn)).toBeDisabled();

    // 4. Peer privacy before the round.
    await assertAllPeeksDenied(page);

    // 4. Full round, walletless, in contract order:
    //    create circle -> faucet+bond -> sealed bid -> settle.
    const createBtn = page.getByTestId(ID.createCircleBtn);
    await expect(createBtn).toBeEnabled();
    await createBtn.click();

    const bondBtn = page.getByTestId(ID.bondBtn);
    await expect(bondBtn).toBeEnabled();
    await bondBtn.click();

    const slider = page.getByTestId(ID.bidSlider);
    await expect(slider).toBeEnabled();
    const initialBidText = (await page.getByTestId(ID.bidReadout).innerText()).trim();
    await slider.fill("18");
    await expect(page.getByTestId(ID.bidReadout)).not.toHaveText(initialBidText);
    await expect(page.getByTestId(ID.bidReadout)).toHaveText("18");

    const submitBtn = page.getByTestId(ID.submitEntryBtn);
    await expect(submitBtn).toBeEnabled();
    await submitBtn.click();

    const settleBtn = page.getByTestId(ID.settleRoundBtn);
    await expect(settleBtn).toBeEnabled();
    await settleBtn.click();

    // 5. Critical privacy invariant: settlement reveals ONLY settled +
    //    pot full, NEVER the winner or winning discount.
    const settlementPanel = page.getByTestId(ID.settlementPanel);
    await expect(settlementPanel).toBeVisible();
    // Both halves must come from the settled proof output, not the
    // static "Public proof: pot full" heading that exists pre-settle.
    await expect(settlementPanel).toContainText(/ROUND SETTLED\s*·\s*POT FULL/i);
    await expect(page.getByTestId(ID.winnerStatus)).toContainText(/SEALED|ENCRYPTED/i);

    const settlementText = await settlementPanel.innerText();
    expect(settlementText).not.toMatch(/winner\s*[:\-]\s*(bot|member|guest|0x[a-f0-9]{4,})/i);
    expect(settlementText).not.toMatch(/winnerIdx\s*[:=]\s*\d+/i);
    expect(settlementText).not.toMatch(/\b(bot\s*[1-3]|member\s*[1-4])\s+won\b/i);

    // 6. Peer peeks still ACL DENIED after settlement.
    await assertAllPeeksDenied(page);

    // 7. Self-decrypt reveals only the guest's own balance/outcome.
    const decryptBtn = page.getByTestId(ID.decryptOwnBtn);
    await expect(decryptBtn).toBeEnabled();
    await decryptBtn.click();
    const ownOutcome = page.getByTestId(ID.ownOutcomePanel);
    await expect(ownOutcome).toBeVisible();
    // Exact post-decrypt text: the pre-click idle/settled copy already
    // contains "payout", so a loose regex would pass if decrypt no-ops.
    await expect(ownOutcome).toContainText(
      /DEMO user-decryption: your claimable payout is \d+/i,
    );

    // 8. Layout/badge audit at settled state.
    await assertNoLayoutOrBadgeOverflow(page);

    // 9. Reset returns to a fresh circle: create enabled again.
    const resetBtn = page.getByTestId(ID.resetDemoBtn);
    await expect(resetBtn).toBeEnabled();
    await resetBtn.click();
    await expect(page.getByTestId(ID.createCircleBtn)).toBeEnabled();
    await expect(page.getByTestId(ID.bondBtn)).toBeDisabled();

    // 10. Zero console or uncaught runtime errors across the whole flow.
    expect(errors.consoleErrors, `Console errors: ${errors.consoleErrors.join("\n")}`).toEqual([]);
    expect(errors.pageErrors, `Uncaught page errors: ${errors.pageErrors.join("\n")}`).toEqual([]);
  });

  test("maintains zero badge wrap and zero horizontal overflow on desktop, tablet and mobile widths", async ({
    page,
  }) => {
    const errors = await prepareWalletlessPage(page);

    for (const vp of [
      { width: 1280, height: 800 },
      { width: 768, height: 1024 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp);
      await page.goto("/");
      await page.waitForLoadState("networkidle");
      await assertNoLayoutOrBadgeOverflow(page);
    }

    expect(errors.consoleErrors).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  });

  test("X-Ray vs Member View shows live v2 proof, completed cycle and bonding-expiry abort, no Sepolia address", async ({
    page,
  }) => {
    const errors = await prepareWalletlessPage(page);
    await page.setViewportSize({ width: 390, height: 844 });
    const response = await page.goto("/");
    await page.waitForLoadState("networkidle");
    // Live Mode load-test precondition: the static server (and the
    // deployed _headers) must cross-origin-isolate the page so the
    // Zama WASM can use SharedArrayBuffer/workers.
    const headers = response?.headers() ?? {};
    expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
    expect(headers["cross-origin-embedder-policy"]).toBe("credentialless");
    expect(headers["content-security-policy"]).toContain("wasm-unsafe-eval");
    expect(
      await page.evaluate(
        () => (window as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated,
      ),
    ).toBe(true);

    const xray = page.getByTestId(ID.xrayPanel);
    await expect(xray).toBeVisible();
    await expect(page.getByTestId(ID.xrayPublic)).toContainText(
      "0xC4e94B22a6EB2Fa95E866D2DA6A1cfD0DE1B100A",
    );
    await expect(page.getByTestId(ID.xrayPublic)).toContainText(/potFull = true/i);
    await expect(page.getByTestId(ID.xrayPublic)).toContainText(/ACL DENIED/i);
    await expect(page.getByTestId(ID.xrayPublic)).toContainText(
      "0x8e3aee1ae45eab4e5aed23c7dd107e332ef5fafc1f1c4f1d67b3eca64ebb763b",
    );
    await expect(page.getByTestId(ID.xrayMember)).toContainText(/claimable/i);
    await expect(page.getByTestId(ID.xrayMember)).toContainText(/bond/i);
    await expect(page.getByTestId(ID.xrayPublic)).toContainText(
      "0x2dd18E625df5FeD7bC16500aDaD382DaB57E2937",
    );
    await expect(page.getByTestId(ID.xrayPublic)).toContainText(
      "0x472206c7fccf98da9b8c7960883c7abd1b9a436ca9004cd8dbd91ac156679913",
    );
    await expect(page.getByTestId(ID.xrayPublic)).toContainText(
      "0x9EB697497Fd79815F9Ebe3CdE0b747D68c473299",
    );
    await expect(page.getByTestId(ID.xrayPublic)).toContainText(
      "0xf142594bfecf7f8879910c0cfab6c1a0f42128cf803c9111f655ffab6f802210",
    );
    await expect(page.getByTestId(ID.xrayPublic)).toContainText(
      /bonding-expiry abort \(live/i,
    );
    await expect(page.getByTestId(ID.xrayMember)).toContainText(
      /cleanStanding.*live/i,
    );
    await expect(page.getByTestId(ID.xrayMember)).toContainText(
      "0x137375688396235ea32df78632b7d87bc7c0f2f541dcb9cb1adfc4e5a5744667",
    );
    // Sepolia cUSDCMock must never appear as a usable address.
    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain("0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639");
    // Walletless default untouched: demo badge + step 1 clickable.
    await expect(page.getByTestId(ID.demoBadge)).toBeVisible();
    await expect(page.getByTestId(ID.createCircleBtn)).toBeEnabled();
    await assertNoLayoutOrBadgeOverflow(page);
    expect(errors.consoleErrors).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  });
});
