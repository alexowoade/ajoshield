import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { JsonRpcProvider, Wallet } from "ethers";
import { loadBotKeystores } from "../src/keystore.js";

// Test-only throwaway wallets, generated in-process. No real keys.
async function makeKeystoreDir(password: string, duplicate = false) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ajo-keystores-"));
  const wallets = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()];
  if (duplicate) wallets[2] = wallets[0];
  const names = ["bot1", "bot2", "bot3"];
  for (let i = 0; i < 3; i++) {
    await fs.writeFile(path.join(dir, names[i]), await wallets[i].encrypt(password));
  }
  return { dir, wallets };
}

void describe("loadBotKeystores", () => {
  void it("decrypts three V3 keystores in memory with a shared password", async () => {
    const { dir, wallets } = await makeKeystoreDir("test-password");
    const provider = new JsonRpcProvider("http://127.0.0.1:9", 97, { staticNetwork: true });
    let prompts = 0;
    const bots = await loadBotKeystores(provider, ["bot1", "bot2", "bot3"], {
      keystoreDir: dir,
      sharedPassword: true,
      prompt: async () => {
        prompts++;
        return "test-password";
      },
    });
    assert.equal(prompts, 1);
    assert.deepEqual(
      bots.map((b) => b.address),
      wallets.map((w) => w.address),
    );
    assert.equal(new Set(bots.map((b) => b.address)).size, 3);
    await fs.rm(dir, { recursive: true, force: true });
  });

  void it("rejects duplicate bot addresses", async () => {
    const { dir } = await makeKeystoreDir("test-password", true);
    const provider = new JsonRpcProvider("http://127.0.0.1:9", 97, { staticNetwork: true });
    await assert.rejects(
      loadBotKeystores(provider, ["bot1", "bot2", "bot3"], {
        keystoreDir: dir,
        sharedPassword: true,
        prompt: async () => "test-password",
      }),
      /distinct Ethereum addresses/,
    );
    await fs.rm(dir, { recursive: true, force: true });
  });

  void it("rejects a wrong password", async () => {
    const { dir } = await makeKeystoreDir("right-password");
    const provider = new JsonRpcProvider("http://127.0.0.1:9", 97, { staticNetwork: true });
    await assert.rejects(
      loadBotKeystores(provider, ["bot1", "bot2", "bot3"], {
        keystoreDir: dir,
        sharedPassword: true,
        prompt: async () => "wrong-password",
      }),
    );
    await fs.rm(dir, { recursive: true, force: true });
  });
});
