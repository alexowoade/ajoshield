import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { decodeEventLog, encodeAbiParameters, keccak256, zeroAddress } from 'viem';

void describe('AjoShield', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const wallets = await viem.getWalletClients();
  const [a, b, c, d, outsider] = wallets;
  const members = [a, b, c, d];
  const memberAddrs = members.map((w) => w.account.address);
  // Long durations: dec() advances chain time 1h per decrypt, and
  // these v1-behaviour tests must never trip a v2 deadline.
  const ROUND_SECS = 2592000n; // 30 days
  const BOND_SECS = 2592000n; // 30 days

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

  async function advanceTime(secs: number) {
    const publicClient = await viem.getPublicClient();
    await publicClient.request({ method: 'evm_increaseTime', params: [secs] } as never);
    await publicClient.request({ method: 'evm_mine', params: [] } as never);
  }

  async function decBool(
    contract: { address: `0x${string}` },
    wallet: (typeof wallets)[number],
    handle: `0x${string}`,
  ) {
    await advanceTime(3600); // same wall-clock guard as dec()
    return fhevm.helpers.decryptBool({
      ebool: handle,
      contractAddress: contract.address,
      userAddress: wallet.account.address,
    });
  }

  async function setupCircle() {
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, ROUND_SECS, BOND_SECS]);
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
    await assert.rejects(ajo.write.createCircle([[a.account.address, b.account.address, c.account.address], 100n, 50n, zeroAddress, ROUND_SECS, BOND_SECS]));
    const nine = wallets.slice(0, 9).map((w) => w.account.address);
    await assert.rejects(ajo.write.createCircle([nine, 100n, 50n, zeroAddress, ROUND_SECS, BOND_SECS]));
  });

  void it('rejects duplicate members and double creation', async function () {
    const ajo = await deploy();
    await assert.rejects(
      ajo.write.createCircle([[a.account.address, a.account.address, b.account.address, c.account.address], 100n, 50n, zeroAddress, ROUND_SECS, BOND_SECS]),
    );
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, ROUND_SECS, BOND_SECS]);
    await assert.rejects(ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, ROUND_SECS, BOND_SECS]));
  });

  void it('guards phases: no submit before bonding, no settle before all submit, no double submit', async function () {
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, ROUND_SECS, BOND_SECS]);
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
    await ajo.write.createCircle([memberAddrs, 100n, 50n, token.address, ROUND_SECS, BOND_SECS]);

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
    await ajo.write.createCircle([memberAddrs, 100n, 50n, token.address, ROUND_SECS, BOND_SECS]);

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
    await ajo.write.createCircle([memberAddrs, 100n, 50n, token.address, ROUND_SECS, BOND_SECS]);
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
  // ---------------- v2: liveness, verifyPotFull, cleanStanding,
  // mock-token seam, factory ----------------

  void it('v2: zero round/bond duration is rejected, never means no deadline', async function () {
    const ajo = await deploy();
    await assert.rejects(ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, 0n, BOND_SECS]));
    await assert.rejects(ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, ROUND_SECS, 0n]));
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, 120n, 120n]);
    assert.equal(await ajo.read.roundDuration(), 120n);
    assert.equal(await ajo.read.bondDuration(), 120n);
    assert.ok((await ajo.read.bondDeadline()) > 0n);
  });

  void it('v2 bonding expiry: abort unlocks bond + surplus deposit reclaim and withdraw', async function () {
    const token = await viem.deployContract('AjoTestToken');
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, token.address, ROUND_SECS, 120n]);
    // A and B deposit 450 and bond. C deposits 200 but never bonds.
    // D does nothing: bonding can never complete.
    const deposits = [450, 450, 200];
    for (let i = 0; i < 3; i++) {
      const w = members[i];
      await token.write.faucetMint([w.account.address, 500n]);
      const dep = await fhevm.helpers.encryptUint64({
        value: deposits[i],
        contractAddress: token.address,
        userAddress: w.account.address,
      });
      await token.write.confidentialTransferAndCall([ajo.address, dep.externalEuint64, dep.inputProof, '0x'], {
        account: w.account,
      });
      if (i < 2) await ajo.write.postBondFromDeposit({ account: w.account });
    }
    assert.equal(Number(await ajo.read.phase()), 1); // Bonding
    await assert.rejects(ajo.write.expireBonding()); // deadline not reached
    await assert.rejects(ajo.write.reclaimBond({ account: a.account })); // still Bonding

    await advanceTime(121);
    // Late bonding is closed even before anyone calls expireBonding.
    await assert.rejects(ajo.write.postBondFromDeposit({ account: c.account }));
    // Permissionless: an outsider aborts the circle.
    await ajo.write.expireBonding({ account: outsider.account });
    assert.equal(Number(await ajo.read.phase()), 4); // Aborted
    await assert.rejects(ajo.write.expireBonding()); // no double-abort
    await assert.rejects(ajo.write.settleRound()); // no rounds in Aborted

    // A reclaims bond 50 + surplus deposit 400, withdraws all to token.
    await ajo.write.reclaimBond({ account: a.account });
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 450n);
    assert.equal(await dec(ajo, a, await ajo.read.bondOf([a.account.address])), 0n);
    assert.equal(await dec(ajo, a, await ajo.read.depositOf([a.account.address])), 0n);
    const wA = await enc(ajo, a, 450);
    await ajo.write.withdraw([wA.externalEuint64, wA.inputProof], { account: a.account });
    assert.equal(await dec(token, a, await token.read.confidentialBalanceOf([a.account.address])), 500n);

    // C never bonded: whole 200 deposit comes back the same way.
    await ajo.write.reclaimBond({ account: c.account });
    assert.equal(await dec(ajo, c, await ajo.read.claimableOf([c.account.address])), 200n);
    const wC = await enc(ajo, c, 200);
    await ajo.write.withdraw([wC.externalEuint64, wC.inputProof], { account: c.account });
    assert.equal(await dec(token, c, await token.read.confidentialBalanceOf([c.account.address])), 500n);

    // D put nothing in, gets nothing out, and does not revert.
    await ajo.write.reclaimBond({ account: d.account });
    assert.equal(await dec(ajo, d, await ajo.read.claimableOf([d.account.address])), 0n);
  });

  void it('v2 round deadline: early settle reverts, autoFill + settle auto-fill exhaust bonds, pot short', async function () {
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, 120n, BOND_SECS]);
    for (const w of members) {
      const bond = await enc(ajo, w, 50);
      await ajo.write.postBond([bond.externalEuint64, bond.inputProof], { account: w.account });
    }
    assert.ok((await ajo.read.roundDeadline()) > 0n);
    // A and B submit; C and D go silent.
    await submit(ajo, a, 100, 60);
    await submit(ajo, b, 100, 10);
    await assert.rejects(ajo.write.settleRound()); // early: before deadline
    await assert.rejects(ajo.write.autoFill([c.account.address])); // early fill
    await assert.rejects(ajo.write.autoFill([a.account.address])); // already submitted
    await assert.rejects(ajo.write.autoFill([outsider.account.address])); // not a member

    await advanceTime(121);
    // Permissionless single fill: C has no deposit, so paid 0 and the
    // bond auto-covers 50 (bond exhausted), bid forced 0.
    await ajo.write.autoFill([c.account.address], { account: outsider.account });
    assert.equal(await ajo.read.submittedThisRound([c.account.address]), true);
    // settleRound auto-fills the remaining non-submitter D the same way.
    const settleHash = await ajo.write.settleRound();
    const publicClient = await viem.getPublicClient();
    const receipt = await publicClient.getTransactionReceipt({ hash: settleHash });
    const autoFilled = receipt.logs
      .map((log) => {
        try {
          return decodeEventLog({ abi: ajo.abi, data: log.data, topics: log.topics });
        } catch {
          return null;
        }
      })
      .filter((e) => e?.eventName === 'RoundAutoFilled');
    assert.equal(autoFilled.length, 1);
    assert.equal((autoFilled[0]!.args as { round: bigint; count: bigint }).round, 0n);
    assert.equal((autoFilled[0]!.args as { round: bigint; count: bigint }).count, 1n); // D only; C was pre-filled
    assert.equal(await ajo.read.roundSettled([0n]), true);
    // Round 1 deadline restarted at settle: immediate settle reverts.
    // (Checked before any dec(), which advances chain time 1h.)
    await assert.rejects(ajo.write.settleRound());

    // Pot = 100+100+50+50 = 300, short of 400: potFull false.
    const potFull = await fhevm.helpers.decryptPublicBool({ ebool: await ajo.read.potFullProof([0n]) });
    assert.equal(potFull, false);
    // A wins at 60: payout 240, dividend 20 to each non-winner.
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 240n);
    assert.equal(await dec(ajo, c, await ajo.read.bondOf([c.account.address])), 0n); // exhausted
    assert.equal(await dec(ajo, d, await ajo.read.bondOf([d.account.address])), 0n); // exhausted
    assert.equal(await dec(ajo, b, await ajo.read.bondOf([b.account.address])), 50n); // untouched
  });

  void it('v2 griefing: round-0 winner stops submitting, all-but-one miss, circle still settles', async function () {
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, 120n, BOND_SECS]);
    for (const w of members) {
      const bond = await enc(ajo, w, 50);
      await ajo.write.postBond([bond.externalEuint64, bond.inputProof], { account: w.account });
    }
    // Round 0: everyone in, A wins at 60.
    await submit(ajo, a, 100, 60);
    await submit(ajo, b, 100, 10);
    await submit(ajo, c, 100, 0);
    await submit(ajo, d, 100, 30);
    await ajo.write.settleRound();
    // Round 1: only B submits. Winner A and C, D all go silent.
    await submit(ajo, b, 100, 10);
    await assert.rejects(ajo.write.settleRound());
    await advanceTime(121);
    await ajo.write.settleRound(); // auto-fills A, C, D: 50 from each bond
    assert.equal(await ajo.read.roundSettled([1n]), true);
    // Pot = 100 + 50*3 = 250. B wins at 10: share 3, remainder 1,
    // payout 250-10+1 = 241.
    assert.equal(await dec(ajo, b, await ajo.read.claimableOf([b.account.address])), 241n);
    const potFull = await fhevm.helpers.decryptPublicBool({ ebool: await ajo.read.potFullProof([1n]) });
    assert.equal(potFull, false);
  });

  void it('v2 verifyPotFull: valid KMS proof verifies on-chain, tampered/wrong-round/unsettled revert, idempotent', async function () {
    const ajo = await setupCircle();
    for (const w of members) await submit(ajo, w, 100, 0);
    await ajo.write.settleRound(); // round 0, pot full
    // Unsettled round reverts before any signature check.
    await assert.rejects(ajo.write.verifyPotFull([1n, '0x', '0x']));
    await assert.rejects(ajo.write.verifyPotFull([99n, '0x', '0x']));

    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: await ajo.read.potFullProof([0n]),
    });
    assert.equal(clearValue, true);
    // Tampered cleartext (false) with the genuine proof: KMS check fails.
    const tampered = encodeAbiParameters([{ type: 'bool' }], [false]);
    await assert.rejects(ajo.write.verifyPotFull([0n, tampered, checkSignaturesArgs.decryptionProof]));
    assert.equal(await ajo.read.potFullVerified([0n]), false);

    // Settle round 1, then replay round 0's proof against round 1:
    // handle mismatch, KMS check fails.
    for (const w of members) await submit(ajo, w, 100, 0);
    await ajo.write.settleRound();
    await assert.rejects(
      ajo.write.verifyPotFull([1n, checkSignaturesArgs.abiEncodedCleartexts, checkSignaturesArgs.decryptionProof]),
    );

    // Genuine verification, called by an outsider (anyone may).
    await ajo.write.verifyPotFull(
      [0n, checkSignaturesArgs.abiEncodedCleartexts, checkSignaturesArgs.decryptionProof],
      { account: outsider.account },
    );
    assert.equal(await ajo.read.potFullVerified([0n]), true);
    assert.equal(await ajo.read.potFullOutcome([0n]), true);
    // Idempotent: second call returns silently, outcome locked, even
    // with garbage arguments.
    await ajo.write.verifyPotFull([0n, '0x', '0x']);
    assert.equal(await ajo.read.potFullOutcome([0n]), true);

    // False outcome verifies too: bonds of 10 cannot cover a zero
    // contribution, pot = 310, potFull = false.
    const ajo2 = await deploy();
    await ajo2.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, ROUND_SECS, BOND_SECS]);
    for (const w of members) {
      const bond = await enc(ajo2, w, 10);
      await ajo2.write.postBond([bond.externalEuint64, bond.inputProof], { account: w.account });
    }
    await submit(ajo2, a, 100, 0);
    await submit(ajo2, b, 100, 0);
    await submit(ajo2, c, 100, 0);
    await submit(ajo2, d, 0, 0);
    await ajo2.write.settleRound();
    const res2 = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: await ajo2.read.potFullProof([0n]),
    });
    assert.equal(res2.clearValue, false);
    await ajo2.write.verifyPotFull([0n, res2.checkSignaturesArgs.abiEncodedCleartexts, res2.checkSignaturesArgs.decryptionProof]);
    assert.equal(await ajo2.read.potFullVerified([0n]), true);
    assert.equal(await ajo2.read.potFullOutcome([0n]), false);
  });

  void it('v2 cleanStanding: depleted or below-target bond is not clean; grant is one permanent bit', async function () {
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, ROUND_SECS, BOND_SECS]);
    // A, B, D post full 50. C posts only 20 (below target).
    const bonds = [50, 50, 20, 50];
    for (let i = 0; i < 4; i++) {
      const bond = await enc(ajo, members[i], bonds[i]);
      await ajo.write.postBond([bond.externalEuint64, bond.inputProof], { account: members[i].account });
    }
    // Granting before Complete reverts.
    await assert.rejects(ajo.write.grantStandingProof([outsider.account.address], { account: b.account }));
    // Round 0: A pays short (60), bond auto-covers 40, A wins at 60.
    await submit(ajo, a, 60, 60);
    await submit(ajo, b, 100, 10);
    await submit(ajo, c, 100, 0);
    await submit(ajo, d, 100, 30);
    await ajo.write.settleRound();
    // Rounds 1-3: everyone pays in full; B, D, then C win.
    const bids = [
      [0, 30, 0, 0],
      [0, 0, 0, 45],
      [0, 0, 0, 0],
    ];
    for (const roundBids of bids) {
      for (let i = 0; i < 4; i++) await submit(ajo, members[i], 100, roundBids[i]);
      await ajo.write.settleRound();
    }
    assert.equal(Number(await ajo.read.phase()), 3); // Complete

    // A: bond depleted 50 -> 10, not clean. B: untouched full bond,
    // clean. C: untouched but initial 20 < target 50, not clean.
    // D: untouched full bond, clean.
    assert.equal(await decBool(ajo, a, await ajo.read.cleanStandingOf([a.account.address])), false);
    assert.equal(await decBool(ajo, b, await ajo.read.cleanStandingOf([b.account.address])), true);
    assert.equal(await decBool(ajo, c, await ajo.read.cleanStandingOf([c.account.address])), false);
    assert.equal(await decBool(ajo, d, await ajo.read.cleanStandingOf([d.account.address])), true);
    // Peer cannot read another member's bit before a grant.
    await assert.rejects(decBool(ajo, outsider, await ajo.read.cleanStandingOf([b.account.address])));

    await assert.rejects(ajo.write.grantStandingProof([zeroAddress], { account: b.account }));
    await assert.rejects(ajo.write.grantStandingProof([outsider.account.address], { account: outsider.account }));
    // B grants the outsider (verifier): exactly one bit becomes readable.
    await ajo.write.grantStandingProof([outsider.account.address], { account: b.account });
    assert.equal(await decBool(ajo, outsider, await ajo.read.cleanStandingOf([b.account.address])), true);
    // A's bit stays sealed until A grants; then it reads false.
    await assert.rejects(decBool(ajo, outsider, await ajo.read.cleanStandingOf([a.account.address])));
    await ajo.write.grantStandingProof([outsider.account.address], { account: a.account });
    assert.equal(await decBool(ajo, outsider, await ajo.read.cleanStandingOf([a.account.address])), false);

    // Reclaim zeroes the bond but must not touch cleanStanding.
    await ajo.write.reclaimBond({ account: b.account });
    assert.equal(await dec(ajo, b, await ajo.read.bondOf([b.account.address])), 0n);
    assert.equal(await decBool(ajo, b, await ajo.read.cleanStandingOf([b.account.address])), true);
  });

  void it('v2 mock-token seam: second token instance, silent-zero deposit and withdraw keep ledger exact', async function () {
    // Token-agnostic seam proof ONLY. This is a second local mock, not
    // live canonical cUSDCMock (0xbD875FBC6048461f703691793049Da082CeF9e78
    // on BSC testnet); live compatibility stays unclaimed until a real
    // chain-97 circle runs against it.
    const token = await viem.deployContract('AjoTestToken');
    const ajo = await deploy();
    await ajo.write.createCircle([memberAddrs, 100n, 50n, token.address, ROUND_SECS, BOND_SECS]);
    await token.write.faucetMint([a.account.address, 105n]);
    // Over-balance transferAndCall silently moves zero; the receiver
    // credits the ACTUAL amount (0), not the requested 1000.
    const over = await fhevm.helpers.encryptUint64({
      value: 1000,
      contractAddress: token.address,
      userAddress: a.account.address,
    });
    await token.write.confidentialTransferAndCall([ajo.address, over.externalEuint64, over.inputProof, '0x'], {
      account: a.account,
    });
    assert.equal(await dec(ajo, a, await ajo.read.depositOf([a.account.address])), 0n);
    assert.equal(await dec(token, a, await token.read.confidentialBalanceOf([a.account.address])), 105n);
    // Real deposit of 5 credits exactly 5.
    const dep5 = await fhevm.helpers.encryptUint64({
      value: 5,
      contractAddress: token.address,
      userAddress: a.account.address,
    });
    await token.write.confidentialTransferAndCall([ajo.address, dep5.externalEuint64, dep5.inputProof, '0x'], {
      account: a.account,
    });
    assert.equal(await dec(ajo, a, await ajo.read.depositOf([a.account.address])), 5n);

    // Ledger-funded round (encrypted bonds/contributions, token holds
    // only A's 5): A wins 340 of claimable the token cannot back.
    for (const w of members) {
      const bond = await enc(ajo, w, 50);
      await ajo.write.postBond([bond.externalEuint64, bond.inputProof], { account: w.account });
    }
    await submit(ajo, a, 100, 60);
    await submit(ajo, b, 100, 10);
    await submit(ajo, c, 100, 0);
    await submit(ajo, d, 100, 30);
    await ajo.write.settleRound();
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 340n);
    // Withdraw 100: token silently transfers 0 (AjoShield holds only
    // 5, and silent-zero is all-or-nothing), ledger debits the ACTUAL
    // 0, claimable and wallet unchanged. No desync, no leak via revert.
    const w100 = await enc(ajo, a, 100);
    await ajo.write.withdraw([w100.externalEuint64, w100.inputProof], { account: a.account });
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 340n);
    assert.equal(await dec(token, a, await token.read.confidentialBalanceOf([a.account.address])), 100n);
    // Withdraw within the token's actual balance moves exactly that.
    const w5 = await enc(ajo, a, 5);
    await ajo.write.withdraw([w5.externalEuint64, w5.inputProof], { account: a.account });
    assert.equal(await dec(ajo, a, await ajo.read.claimableOf([a.account.address])), 335n);
    assert.equal(await dec(token, a, await token.read.confidentialBalanceOf([a.account.address])), 105n);
  });

  void it('v2 factory: fresh circle per call, registry, event, size and gas', async function () {
    const factory = await viem.deployContract('AjoShieldFactory');
    const publicClient = await viem.getPublicClient();
    const factoryCode = await publicClient.getCode({ address: factory.address });
    const factorySize = (factoryCode!.length - 2) / 2;
    console.log(`    factory deployed size: ${factorySize} B`);
    assert.ok(factorySize < 24576, 'factory under EIP-170 limit');

    const hash = await factory.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, 120n, 120n]);
    const receipt = await publicClient.getTransactionReceipt({ hash });
    console.log(`    factory createCircle gas: ${receipt.gasUsed}`);
    assert.ok(receipt.gasUsed < 6000000n);
    const created = receipt.logs
      .map((log) => {
        try {
          return decodeEventLog({ abi: factory.abi, data: log.data, topics: log.topics });
        } catch {
          return null;
        }
      })
      .filter((e) => e?.eventName === 'CircleCreated');
    assert.equal(created.length, 1);
    const args = created[0]!.args as { id: bigint; ajo: `0x${string}`; token: `0x${string}`; members: string[] };
    assert.equal(args.id, 0n);
    assert.equal(args.token, zeroAddress);
    assert.deepEqual(args.members.map((m) => m.toLowerCase()), memberAddrs.map((m) => m.toLowerCase()));

    assert.equal(await factory.read.circleCount(), 1n);
    assert.equal(await factory.read.circleAt([0n]), args.ajo);
    assert.equal(await factory.read.isCircle([args.ajo]), true);
    assert.equal(await factory.read.isCircle([factory.address]), false);

    // Child is a live, independent AjoShield already in Bonding.
    const child = await viem.getContractAt('AjoShield', args.ajo);
    const childCode = await publicClient.getCode({ address: args.ajo });
    const childSize = (childCode!.length - 2) / 2;
    console.log(`    AjoShield deployed size: ${childSize} B`);
    assert.ok(childSize < 24576, 'AjoShield under EIP-170 limit');
    assert.equal(Number(await child.read.phase()), 1); // Bonding
    assert.equal(await child.read.memberCount(), 4n);
    assert.equal(await child.read.roundDuration(), 120n);
    const bond = await enc(child, a, 50);
    await child.write.postBond([bond.externalEuint64, bond.inputProof], { account: a.account });
    assert.equal(await child.read.bondsPosted(), 1n);

    // Second circle gets the next id; a reverting create (zero
    // duration) registers nothing.
    await factory.write.createCircle([memberAddrs, 200n, 80n, zeroAddress, ROUND_SECS, BOND_SECS]);
    assert.equal(await factory.read.circleCount(), 2n);
    assert.notEqual(await factory.read.circleAt([1n]), args.ajo);
    await assert.rejects(factory.write.createCircle([memberAddrs, 100n, 50n, zeroAddress, 0n, BOND_SECS]));
    assert.equal(await factory.read.circleCount(), 2n);
  });

  void it('v2 HCU guard: >3 missing reverts TooManyAutoFills until pre-filled via autoFill', async function () {
    const eight = wallets.slice(0, 8);
    const eightAddrs = eight.map((w) => w.account.address);
    const ajo = await deploy();
    await ajo.write.createCircle([eightAddrs, 100n, 50n, zeroAddress, 120n, BOND_SECS]);
    for (const w of eight) {
      const bond = await enc(ajo, w, 50);
      await ajo.write.postBond([bond.externalEuint64, bond.inputProof], { account: w.account });
    }
    await submit(ajo, eight[0], 100, 10); // 7 missing
    await advanceTime(121);
    // Inline fills capped at 3 for HCU (final-round N=8 + 7 fills
    // exceeds the 20M HCU tx cap; measured in test-forge).
    await assert.rejects(ajo.write.settleRound());
    for (let i = 1; i <= 4; i++) {
      await ajo.write.autoFill([eight[i].account.address], { account: wallets[8].account }); // true outsider
    }
    await ajo.write.settleRound(); // remaining 3 filled inline
    assert.equal(await ajo.read.roundSettled([0n]), true);
  });

});
