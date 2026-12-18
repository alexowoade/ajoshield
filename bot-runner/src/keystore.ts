/**
 * Keystore-only bot wallet loading.
 *
 * Bot private keys live exclusively inside encrypted Ethereum V3 JSON
 * keystore files (Foundry's ~/.foundry/keystores/<name> by default).
 * Locally, passwords are prompted on a masked TTY. On a hosted bot API
 * (Render), the shared bot password may instead come from the host's
 * secret environment variable BOT_KEYSTORE_PASSWORD; it is read only
 * by loadBotKeystores, never for a judge/deployer keystore, and never
 * logged. Wallets are decrypted in process memory only.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Wallet, type HDNodeWallet, type JsonRpcProvider } from "ethers";

export type BotSigner = Wallet | HDNodeWallet;

export interface LoadedBot {
  name: string;
  address: string;
  signer: BotSigner;
}

export type PasswordPrompt = (label: string) => Promise<string>;

/**
 * Prompt for a password on a TTY without echoing characters.
 * Rejects when stdin is not a TTY, so local unlock stays interactive;
 * hosted unlock uses BOT_KEYSTORE_PASSWORD explicitly (below).
 */
export function promptHidden(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return Promise.reject(
      new Error("Interactive TTY required to unlock encrypted keystores."),
    );
  }
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let buffer = "";
    process.stdout.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(buffer);
          return;
        }
        if (ch === "\u0003" || ch === "\u0004") {
          // Ctrl+C / Ctrl+D
          cleanup();
          process.stdout.write("\n");
          reject(new Error("Keystore unlock cancelled by user."));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          buffer = buffer.slice(0, -1);
        } else {
          buffer += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

export function defaultKeystoreDir(): string {
  return path.join(os.homedir(), ".foundry", "keystores");
}

export function defaultKeystorePath(name: string): string {
  return path.join(defaultKeystoreDir(), name);
}

export interface LoadBotKeystoresOptions {
  /** Directory holding the V3 keystore files. Default ~/.foundry/keystores. */
  keystoreDir?: string;
  /** Prompt once and reuse for all three keystores. */
  sharedPassword?: boolean;
  /**
   * Explicit shared password (hosted bot API / tests). When set, no
   * TTY prompt happens. loadBotKeystores fills this from the
   * BOT_KEYSTORE_PASSWORD secret env var when present; plain
   * loadKeystores (judge/deployer) never reads that env var.
   */
  password?: string;
  /** Injectable for tests; defaults to the masked TTY prompt. */
  prompt?: PasswordPrompt;
}

/**
 * Decrypt the three bot keystores into memory and connect them to the
 * provider. Throws unless all three resolve to distinct addresses, so a
 * copied keystore file can never silently make two "bots" one member
 * (createCircle would revert on the duplicate anyway).
 */
export async function loadKeystores(
  provider: JsonRpcProvider,
  names: readonly string[],
  options: LoadBotKeystoresOptions = {},
): Promise<LoadedBot[]> {
  const dir = options.keystoreDir ?? defaultKeystoreDir();
  const prompt = options.prompt ?? promptHidden;
  const sharedPwd =
    options.password ??
    (options.sharedPassword
      ? await prompt("Enter shared password for bot keystores: ")
      : null);

  const loaded: LoadedBot[] = [];
  for (const name of names) {
    const json = await fs.readFile(path.join(dir, name), "utf8");
    const password = sharedPwd ?? (await prompt(`Unlock keystore "${name}": `));
    const wallet = (await Wallet.fromEncryptedJson(json, password)).connect(provider);
    loaded.push({ name, address: wallet.address, signer: wallet });
  }

  const unique = new Set(loaded.map((b) => b.address.toLowerCase()));
  if (unique.size !== loaded.length) {
    throw new Error("All keystores must have distinct Ethereum addresses.");
  }
  return loaded;
}

export async function loadBotKeystores(
  provider: JsonRpcProvider,
  botNames: readonly [string, string, string] = ["bot1", "bot2", "bot3"],
  options: LoadBotKeystoresOptions = {},
): Promise<[LoadedBot, LoadedBot, LoadedBot]> {
  // Hosted fallback (Render secret env). Empty string counts as unset,
  // so local runs keep the masked TTY prompt exactly as before.
  const envPassword = process.env.BOT_KEYSTORE_PASSWORD;
  const password = options.password ?? (envPassword ? envPassword : undefined);
  return (await loadKeystores(provider, botNames, { ...options, password })) as [
    LoadedBot,
    LoadedBot,
    LoadedBot,
  ];
}
