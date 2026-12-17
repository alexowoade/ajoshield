import fhevmPlugin from '@fhevm/hardhat-plugin-v3';
import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { defineConfig } from 'hardhat/config';

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin, fhevmPlugin],
  solidity: {
    profiles: {
      // Optimizer ON in default too: without it AjoShield artifact is
      // 22,661 B deployed / ~5.07M deploy gas vs 11,196 B / 2.55M optimized
      // (17 Dec live-round deploy OOG at a 3.2M limit).
      default: {
        version: '0.8.27',
        settings: { optimizer: { enabled: true, runs: 200 } },
      },
      production: {
        version: '0.8.27',
        settings: { optimizer: { enabled: true, runs: 200 } },
      },
    },
  },
  networks: {
    hardhatMainnet: { type: 'edr-simulated', chainType: 'l1' },
    localhost: {
      type: 'http',
      chainType: 'l1',
      chainId: 31337,
      url: 'http://127.0.0.1:8545',
    },
    // TODO(22 Dec workshop): confirm RPC + canonical wrapper/coprocessor
    // addresses, then add accounts via Hardhat keystore. No keys in repo.
    bscTestnet: {
      type: 'http',
      chainType: 'l1',
      chainId: 97,
      url: 'https://data-seed-prebsc-1-s1.binance.org:8545',
    },
  },
});
