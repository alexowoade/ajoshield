import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { encodeAbiParameters, keccak256, zeroAddress } from 'viem';

void describe('AjoShield', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const wallets = await viem.getWalletClients();
  const [a, b, c, d, outsider] = wallets;
  const members = [a, b, c, d];
  const memberAddrs = members.map((w) => w.account.address);

  async function deploy() {
    return viem.deployContract('AjoShield');
  }

  async function enc(contract: { address: `0x${string}` }, wallet: (typeof wallets)[number], value: number) {
    return fhevm.helpers.encryptUint64({
      value,
      contractAddress: contract.address,
      userAddress: wallet.account.address,
    });
  }

  async function dec(
    contract: { address: `0x${string}` },
    wallet: (typeof wallets)[number],
    handle: `0x${string}`,
  ) {
    // Mock chain time can lag wall clock on some machines; decrypt
    // requests carry a wall-clock startTimestamp and revert as
    // CleartextErrorStartTimestampInFuture if chain time is behind.
    const publicClient = await viem.getPublicClient();
    await publicClient.request({ method: 'evm_increaseTime', params: [3600] } as never);
    await publicClient.request({ method: 'evm_mine', params: [] } as never);
    return fhevm.helpers.decryptUint64({
      euint64: handle,
      contractAddress: contract.address,
      userAddress: wallet.account.address,
    });
  }

  async function setupCircle() {
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress]);
    for (const w of members) {
      const bond = await enc(ajo, w, 50);
      await ajo.write.postBond([bond.externalEuint64, bond.inputProof], { account: w.account });
    }
    return ajo;
  }

  async function submit(
    ajo: Awaited<ReturnType<typeof deploy>>,
    wallet: (typeof wallets)[number],
    contribution: number,
    bid: number,
  ) {
    const cEnc = await enc(ajo, wallet, contribution);
    const bEnc = await enc(ajo, wallet, bid);
    await ajo.write.submit(
      [cEnc.externalEuint64, cEnc.inputProof, bEnc.externalEuint64, bEnc.inputProof],
      { account: wallet.account },
    );
  }

  void it('rejects circles outside 4-8 members', async function () {
    const ajo = await deploy();
    await assert.rejects(ajo.write.createCircle([[a.account.address, b.account.address, c.account.address], 100n, 50n, zeroAddress]));
    const nine = wallets.slice(0, 9).map((w) => w.account.address);
    await assert.rejects(ajo.write.createCircle([nine, 100n, 50n, zeroAddress]));
  });

  void it('rejects duplicate members and double creation', async function () {
    const ajo = await deploy();
    await assert.rejects(
      ajo.write.createCircle([[a.account.address, a.account.address, b.account.address, c.account.address], 100n, 50n, zeroAddress]),
    );
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress]);
    await assert.rejects(ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress]));
  });

  void it('guards phases: no submit before bonding, no settle before all submit, no double submit', async function () {
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress]);
    await assert.rejects(submit(ajo, a, 100, 0)); // still Bonding
    for (const w of members) {
      const bond = await enc(ajo, w, 50);
      await ajo.write.postBond([bond.externalEuint64, bond.inputProof], { account: w.account });
    }
    await assert.rejects(ajo.write.settleRound()); // nobody submitted
    await submit(ajo, a, 100, 5);
    await assert.rejects(submit(ajo, a, 100, 5)); // double submit
    await assert.rejects(submit(ajo, outsider, 100, 5)); // not a member
    await assert.rejects(ajo.write.settleRound()); // only 1 of 4
  });

  void it('full cycle: auto-cover, sealed bids, oblivious payout, cycle-end dividend', async function () {
    const ajo = await setupCircle();

    // Round 0: A pays short (60 of 100, bond silently covers 40), bids 60.
    // B bids 10, C 0, D 30. A wins: payout 400-60=340, dividend 20 each.
    await submit(ajo, a, 60, 60);
    await submit(ajo, b, 100, 10);
    await submit(ajo, c, 100, 0);
    await submit(ajo, d, 100, 30);
    await ajo.write.settleRound();

    assert.equal(await ajo.read.roundSettled([0n]), true);
    // Oblivious crediting: only A's claimable jumped.
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 340n);
    assert.equal(await dec(ajo, b, await ajo.read.claimableOf([b.account.address])), 0n);
    assert.equal(await dec(ajo, c, await ajo.read.claimableOf([c.account.address])), 0n);
    // Auto-cover pulled exactly 40 from A's bond: 50-40=10, and pot was full.
    assert.equal(await dec(ajo, a, await ajo.read.bondOf([a.account.address])), 10n);
    const potFull = await fhevm.helpers.decryptPublicBool({
      ebool: await ajo.read.potFullProof([0n]),
    });
    assert.equal(potFull, true);
    // Dividend accrued but NOT member-decryptable mid-cycle.
    await assert.rejects(dec(ajo, b, await ajo.read.accruedDividendOf([b.account.address])));

    // Round 1: A bids 90 but already won, bid forced to zero. B wins at 30.
    await submit(ajo, a, 100, 90);
    await submit(ajo, b, 100, 30);
    await submit(ajo, c, 100, 0);
    await submit(ajo, d, 100, 0);
    await ajo.write.settleRound();
    assert.equal(await dec(ajo, b, await ajo.read.claimableOf([b.account.address])), 370n);
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 340n);

    // Round 2: D wins at 45. Payout 355, dividend 15.
    await submit(ajo, a, 100, 0);
    await submit(ajo, b, 100, 0);
    await submit(ajo, c, 100, 0);
    await submit(ajo, d, 100, 45);
    await ajo.write.settleRound();
    assert.equal(await dec(ajo, d, await ajo.read.claimableOf([d.account.address])), 355n);

    // Round 3: all zero bids, C is the only member who has not won.
    for (const w of members) await submit(ajo, w, 100, 0);
    await ajo.write.settleRound();
    assert.equal(Number(await ajo.read.phase()), 3); // Complete
    assert.equal(await dec(ajo, c, await ajo.read.claimableOf([c.account.address])), 400n);

    // Cycle-end dividend aggregates now decryptable:
    // A: 10+15+0=25, B: 20+15+0=35, C: 20+10+15=45, D: 20+10+0=30.
    assert.equal(await dec(ajo, a, await ajo.read.accruedDividendOf([a.account.address])), 25n);
    assert.equal(await dec(ajo, b, await ajo.read.accruedDividendOf([b.account.address])), 35n);
    assert.equal(await dec(ajo, c, await ajo.read.accruedDividendOf([c.account.address])), 45n);
    assert.equal(await dec(ajo, d, await ajo.read.accruedDividendOf([d.account.address])), 30n);

    // Withdraw 40 from A (claimable 340 + dividend 25): debit claimable first.
    const w40 = await enc(ajo, a, 40);
    await ajo.write.withdraw([w40.externalEuint64, w40.inputProof], { account: a.account });
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 300n);

    // Over-withdrawal silently moves zero (ERC-7984 semantics).
    const wBig = await enc(ajo, a, 100000);
    await ajo.write.withdraw([wBig.externalEuint64, wBig.inputProof], { account: a.account });
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 300n);

    // Bond reclaim: A's remaining 10 returns to claimable.
    await ajo.write.reclaimBond({ account: a.account });
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 310n);
    assert.equal(await dec(ajo, a, await ajo.read.bondOf([a.account.address])), 0n);
  });

  void it('ACL denial: peer cannot decrypt another member bid or bond; own dividend sealed mid-cycle', async function () {
    const ajo = await setupCircle();

    // Round 0 submissions (A bids 61). Do not settle yet.
    await submit(ajo, a, 100, 61);
    await submit(ajo, b, 100, 10);
    await submit(ajo, c, 100, 0);
    await submit(ajo, d, 100, 30);

    // There is deliberately no roundBid getter. Worst case: an attacker
    // who knows the storage layout reads the raw _roundBid handle
    // (mapping at slot 13) straight from chain storage. ACL must still
    // deny decryption to everyone, including the bid's own submitter.
    const publicClient = await viem.getPublicClient();
    const bidSlot = keccak256(
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }],
        [a.account.address, 13n],
      ),
    );
    const bidHandle = await publicClient.getStorageAt({ address: ajo.address, slot: bidSlot });
    assert.ok(bidHandle && bidHandle !== `0x${'0'.repeat(64)}`, 'bid handle should exist in storage');
    await assert.rejects(dec(ajo, b, bidHandle)); // peer
    await assert.rejects(dec(ajo, outsider, bidHandle)); // outsider
    await assert.rejects(dec(ajo, a, bidHandle)); // even the submitter: sealed forever

    // Bond: owner can decrypt own bond (positive control), peer cannot.
    const aBond = await ajo.read.bondOf([a.account.address]);
    assert.equal(await dec(ajo, a, aBond), 50n);
    await assert.rejects(dec(ajo, b, aBond));
    await assert.rejects(dec(ajo, outsider, aBond));

    // Settle round 0 (A wins at 61, dividend share 20). Mid-cycle, a
    // member cannot decrypt even their OWN accrued dividend, so nobody
    // can multiply a per-round share by N-1 to recover the winning bid.
    await ajo.write.settleRound();
    const bDividend = await ajo.read.accruedDividendOf([b.account.address]);
    await assert.rejects(dec(ajo, b, bDividend));
    await assert.rejects(dec(ajo, a, bDividend));
  });

  void it('zero-dust conservation invariant: minted == wallets after full cycle, auto-cover and remainder bids', async function () {
    const token = await viem.deployContract('AjoTestToken');
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, token.address]);

    // Each member faucets exactly 500 (total minted 2000). A deposits
    // only 410, so after the 50 bond A's deposit (360) runs short in
    // the final round and the bond silently covers the 40 shortfall.
    const deposits = [410, 450, 450, 450];
    for (let i = 0; i < 4; i++) {
      const w = members[i];
      await token.write.faucetMint([w.account.address, 500n]);
      const dep = await fhevm.helpers.encryptUint64({
        value: deposits[i],
        contractAddress: token.address,
        userAddress: w.account.address,
      });
      await token.write.confidentialTransferAndCall(
        [ajo.address, dep.externalEuint64, dep.inputProof, '0x'],
        { account: w.account },
      );
      await ajo.write.postBondFromDeposit({ account: w.account });
    }

    // Winning bids 61, 31, 47 are not divisible by N-1=3, exercising
    // the division remainder returned to each winner. Final round A
    // pays 60 from deposit + 40 silent bond auto-cover; C, the only
    // member who has not won, takes the pot at zero discount.
    const roundBids = [
      [61, 10, 0, 30],
      [90, 31, 0, 0], // A already won: bid clamped to zero
      [0, 0, 0, 47],
      [0, 0, 0, 0],
    ];
    for (const bids of roundBids) {
      for (let i = 0; i < 4; i++) {
        const bid = await enc(ajo, members[i], bids[i]);
        await ajo.write.submitFromDeposit([bid.externalEuint64, bid.inputProof], {
          account: members[i].account,
        });
      }
      await ajo.write.settleRound();
    }
    assert.equal(Number(await ajo.read.phase()), 3); // Complete
    const potFullFinal = await fhevm.helpers.decryptPublicBool({
      ebool: await ajo.read.potFullProof([3n]),
    });
    assert.equal(potFullFinal, true); // auto-cover filled the final pot

    // Exact expected ledger: claimable [340,370,400,355], dividend
    // [25,35,45,30], bond [10,50,50,50], deposit all zero.
    const expectedClaimable = [340n, 370n, 400n, 355n];
    const expectedDividend = [25n, 35n, 45n, 30n];
    const expectedBond = [10n, 50n, 50n, 50n];
    let ajoTotal = 0n;
    for (let i = 0; i < 4; i++) {
      const w = members[i];
      const claimable = await dec(ajo, w, await ajo.read.claimableOf([w.account.address]));
      const dividend = await dec(ajo, w, await ajo.read.accruedDividendOf([w.account.address]));
      const bond = await dec(ajo, w, await ajo.read.bondOf([w.account.address]));
      const deposit = await dec(ajo, w, await ajo.read.depositOf([w.account.address]));
      assert.equal(claimable, expectedClaimable[i]);
      assert.equal(dividend, expectedDividend[i]);
      assert.equal(bond, expectedBond[i]);
      assert.equal(deposit, 0n);
      ajoTotal += claimable + dividend + bond + deposit;
    }
    // Deposited 410+450*3 = 1760 must still be inside AjoShield, to
    // the exact base unit: no dust created or destroyed.
    assert.equal(ajoTotal, 1760n);

    // Reclaim bonds and withdraw everything to the token.
    const expectedWithdraw = [375n, 455n, 495n, 435n];
    for (let i = 0; i < 4; i++) {
      const w = members[i];
      await ajo.write.reclaimBond({ account: w.account });
      const amount = await enc(ajo, w, Number(expectedWithdraw[i]));
      await ajo.write.withdraw([amount.externalEuint64, amount.inputProof], { account: w.account });
      assert.equal(await dec(ajo, w, await ajo.read.claimableOf([w.account.address])), 0n);
      assert.equal(await dec(ajo, w, await ajo.read.accruedDividendOf([w.account.address])), 0n);
      assert.equal(await dec(ajo, w, await ajo.read.bondOf([w.account.address])), 0n);
    }

    // Conservation invariant: sum of all wallets == total minted.
    const expectedWallet = [465n, 505n, 545n, 485n];
    let walletTotal = 0n;
    for (let i = 0; i < 4; i++) {
      const w = members[i];
      const bal = await dec(token, w, await token.read.confidentialBalanceOf([w.account.address]));
      assert.equal(bal, expectedWallet[i]);
      walletTotal += bal;
    }
    assert.equal(walletTotal, 2000n);
  });

  void it('surplus deposit sweep: over-deposit beyond bond + n*contribution is returned by reclaimBond', async function () {
    const token = await viem.deployContract('AjoTestToken');
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, token.address]);

    // Exact need is bond 50 + 4 rounds * 100 = 450. A faucets 1000 and
    // deposits 700, i.e. 250 surplus that must not stay locked in
    // _deposit. Others faucet 500, deposit exact 450. Total minted 2500.
    const faucets = [1000, 500, 500, 500];
    const deposits = [700, 450, 450, 450];
    for (let i = 0; i < 4; i++) {
      const w = members[i];
      await token.write.faucetMint([w.account.address, BigInt(faucets[i])]);
      const dep = await fhevm.helpers.encryptUint64({
        value: deposits[i],
        contractAddress: token.address,
        userAddress: w.account.address,
      });
      await token.write.confidentialTransferAndCall(
        [ajo.address, dep.externalEuint64, dep.inputProof, '0x'],
        { account: w.account },
      );
      await ajo.write.postBondFromDeposit({ account: w.account });
    }

    // Four zero-bid rounds: pot rotates 400 to each member in order,
    // no dividends. A's deposit after bond+contributions: 700-50-400=250.
    for (let round = 0; round < 4; round++) {
      for (const w of members) {
        const bid = await enc(ajo, w, 0);
        await ajo.write.submitFromDeposit([bid.externalEuint64, bid.inputProof], {
          account: w.account,
        });
      }
      await ajo.write.settleRound();
    }
    assert.equal(Number(await ajo.read.phase()), 3); // Complete
    assert.equal(await dec(ajo, a, await ajo.read.depositOf([a.account.address])), 250n);
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 400n);

    // Reclaim sweeps bond (50) + surplus deposit (250) into claimable
    // and zeroes both sources; a second reclaim moves zero (no
    // double-spend).
    await ajo.write.reclaimBond({ account: a.account });
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 700n);
    assert.equal(await dec(ajo, a, await ajo.read.bondOf([a.account.address])), 0n);
    assert.equal(await dec(ajo, a, await ajo.read.depositOf([a.account.address])), 0n);
    await ajo.write.reclaimBond({ account: a.account });
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 700n);

    // Everyone reclaims and withdraws everything; conservation exact.
    const expectedWithdraw = [700n, 450n, 450n, 450n];
    for (let i = 0; i < 4; i++) {
      const w = members[i];
      if (i > 0) await ajo.write.reclaimBond({ account: w.account });
      const amount = await enc(ajo, w, Number(expectedWithdraw[i]));
      await ajo.write.withdraw([amount.externalEuint64, amount.inputProof], { account: w.account });
      assert.equal(await dec(ajo, w, await ajo.read.claimableOf([w.account.address])), 0n);
      assert.equal(await dec(ajo, w, await ajo.read.depositOf([w.account.address])), 0n);
      assert.equal(await dec(ajo, w, await ajo.read.bondOf([w.account.address])), 0n);
    }
    const expectedWallet = [1000n, 500n, 500n, 500n];
    let walletTotal = 0n;
    for (let i = 0; i < 4; i++) {
      const w = members[i];
      const bal = await dec(token, w, await token.read.confidentialBalanceOf([w.account.address]));
      assert.equal(bal, expectedWallet[i]);
      walletTotal += bal;
    }
    assert.equal(walletTotal, 2500n); // == total minted, surplus included
  });

  void it('token path: faucet, transferAndCall deposit, bond and submit from deposit, withdraw to token', async function () {
    const token = await viem.deployContract('AjoTestToken');
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, token.address]);
    // Each member faucets 500, deposits 450 into AjoShield.
    for (const w of members) {
      await token.write.faucetMint([w.account.address, 500n]);
      const dep = await fhevm.helpers.encryptUint64({
        value: 450,
        contractAddress: token.address,
        userAddress: w.account.address,
      });
      await token.write.confidentialTransferAndCall(
        [ajo.address, dep.externalEuint64, dep.inputProof, '0x'],
        { account: w.account },
      );
      assert.equal(await dec(ajo, w, await ajo.read.depositOf([w.account.address])), 450n);
      await ajo.write.postBondFromDeposit({ account: w.account });
      assert.equal(await dec(ajo, w, await ajo.read.bondOf([w.account.address])), 50n);
      assert.equal(await dec(ajo, w, await ajo.read.depositOf([w.account.address])), 400n);
    }
    // Round 0 from deposits: A bids 60 and wins 340.
    const bids = [60, 10, 0, 30];
    for (let i = 0; i < 4; i++) {
      const bid = await enc(ajo, members[i], bids[i]);
      await ajo.write.submitFromDeposit([bid.externalEuint64, bid.inputProof], { account: members[i].account });
    }
    await ajo.write.settleRound();
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 340n);
    // Withdraw 100 to token: token balance 50 (500-450) + 100 = 150.
    const w100 = await enc(ajo, a, 100);
    await ajo.write.withdraw([w100.externalEuint64, w100.inputProof], { account: a.account });
    const tokenBal = await dec(token, a, await token.read.confidentialBalanceOf([a.account.address]));
    assert.equal(tokenBal, 150n);
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 240n);
  });
});
