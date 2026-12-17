/**
 * Create bot1/bot2/bot3 V3 keystores safely.
 * Random wallets are generated and encrypted in memory; only the
 * encrypted JSON files (mode 600) and public addresses ever leave
 * this process. No mnemonic or private key is printed, ever.
 * Refuses to overwrite an existing keystore.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { Wallet } from "ethers";
import { fileURLToPath } from "node:url";
import { defaultKeystoreDir, promptHidden } from "./keystore.js";

export async function createBotKeystores(params: {
  dir: string;
  password: string;
  names?: readonly string[];
}): Promise<{ name: string; address: string }[]> {
  const names = params.names ?? ["bot1", "bot2", "bot3"];
  if (params.password.length < 8) throw new Error("bot keystore password must be at least 8 characters");
  await fs.mkdir(params.dir, { recursive: true, mode: 0o700 });
  for (const name of names) {
    try {
      await fs.access(path.join(params.dir, name));
      throw new Error(`keystore already exists: ${path.join(params.dir, name)} (refusing to overwrite)`);
    } catch (e) {
      if (e instanceof Error && e.message.includes("refusing")) throw e;
    }
  }
  const out: { name: string; address: string }[] = [];
  for (const name of names) {
    const wallet = Wallet.createRandom();
    const json = await wallet.encrypt(params.password);
    await fs.writeFile(path.join(params.dir, name), json, { mode: 0o600, flag: "wx" });
    out.push({ name, address: wallet.address });
  }
  return out;
}

async function main(): Promise<void> {
  const dir = process.env.BOT_KEYSTORE_DIR || defaultKeystoreDir();
  console.log(`Creating bot1/bot2/bot3 keystores in ${dir}`);
  console.log("Choose ONE shared bot password (not your deployer password). It will not echo.");
  const password = await promptHidden("New shared bot password: ");
  const confirm = await promptHidden("Repeat shared bot password: ");
  if (password !== confirm) throw new Error("passwords do not match; nothing created");
  const bots = await createBotKeystores({ dir, password });
  for (const b of bots) console.log(`${b.name} ${b.address}`);
  console.log("\nFund each bot with 0.03 tBNB from ajoshield_deployer (PC terminal, one line each):");
  for (const b of bots) {
    console.log(
      `export PATH="$HOME/.config/.foundry/bin:$PATH" && cast send ${b.address} --value 0.03ether --rpc-url bsc_testnet --account ajoshield_deployer --gas-price 3000000000 --priority-gas-price 1000000000`,
    );
  }
  console.log("\nThen, in bot-runner: BOT_SHARED_PASSWORD=1 npm run live-round");
  console.log("Never paste the password, keystore files, or any private key in chat.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
