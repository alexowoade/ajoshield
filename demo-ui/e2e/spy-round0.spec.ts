import { expect, test } from "@playwright/test";

/**
 * Try to spy on Round 0 panel.
 * 1. All four probes render their honest verdict.
 * 2. Verify button reads live state; RPC is mocked here so the test
 *    proves rendering of dynamic values, not network availability.
 * 3. No horizontal overflow at phone width with the longest hashes shown.
 */
test.describe("AjoShield spy Round 0 panel", () => {
  test("four probes render, live verify shows dynamic values, no mobile overflow", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    page.on("pageerror", (err) => errors.push(err.message));

    // Mock Chain 97 RPC: answer by selector with known dynamic values.
    await page.route(/bsc-testnet-rpc\.publicnode\.com|binance\.org|bnbchain\.org/, async (route) => {
      const body = route.request().postDataJSON() as {
        params?: Array<{ data?: string }>;
      };
      const data = body.params?.[0]?.data ?? "";
      const word = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");
      let result = word(0n);
      if (data.startsWith("0xb1c9fe6e")) result = word(3n); // phase Complete
      else if (data.startsWith("0x8a19c8bc")) result = word(4n); // currentRound
      else if (data.startsWith("0xb7d34d8e")) result = word(1n); // roundSettled(0)
      else if (data.startsWith("0xcc24dc50")) result = word(4n); // relayNonce
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, result }),
      });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    const panel = page.getByTestId("spy-round0-panel");
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(/Try to spy on Round 0/i);

    const readout = page.locator("#spy-readout");
    await expect(readout).toContainText(/Ciphertext only/i);

    await panel.locator('[data-probe="gas"]').click();
    await expect(readout).toContainText(/Partly visible/i);
    await expect(readout).toContainText(/bot1 paid/i);

    await panel.locator('[data-probe="winner"]').click();
    await expect(readout).toContainText(/4 uniform envelopes/i);
    await expect(readout).toContainText(/Member 1 \(deployer\)/i);
    await expect(readout).not.toContainText(/Judge \(0xf7cc/i);

    await panel.locator('[data-probe="acl"]').click();
    await expect(readout).toContainText(/Decrypt denied/i);
    await expect(readout).toContainText(/handle itself is public/i);

    await page.locator("#spy-verify-live").click();
    const status = page.locator("#spy-rpc-status");
    await expect(status).toContainText(/phase=Complete/i);
    await expect(status).toContainText(/currentRound=4/i);
    await expect(status).toContainText(/roundSettled\(0\)=true/i);
    await expect(status).toContainText(/bot2 relayNonce=4/i);

    const overflow = await page.evaluate(() => {
      const doc = document.documentElement;
      return doc.scrollWidth - doc.clientWidth;
    });
    expect(overflow, `Page has ${overflow}px horizontal overflow at 390px`).toBeLessThanOrEqual(0);
    expect(errors, `Console/page errors: ${errors.join(" | ")}`).toEqual([]);
  });
});
