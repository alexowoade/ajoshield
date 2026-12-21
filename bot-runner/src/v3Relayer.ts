import {
  Contract,
  Signature,
  TypedDataEncoder,
  getAddress,
  hexlify,
  verifyTypedData,
  type ContractTransactionResponse,
  type Signer,
  type TypedDataDomain,
  type TypedDataField,
} from "ethers";

export const V3_CHAIN97_ADDRESSES = {
  factory: "0xc37A7B8DB950537Eae87e615E7BfeE155d1Bb728",
  passport: "0xd0DB3E45277D61573279414e71A859329f0A79F4",
  relayer: "0x53E694340aAC062deB1003AF4Fe7252C98594188",
  hardenedCircle: "0x49aF841d1E200b18B608287a3128d1045F839174",
  cUSDCMock: "0xbD875FBC6048461f703691793049Da082CeF9e78",
  relayerDomainSeparator:
    "0x290681b701e91b011fb65e46ebd43d286fe117e5f22ec5aca431a35174097f62",
} as const;

export const V3_GAS_LIMITS = {
  submitRelayedBidsBatch: 5_000_000n,
  distributeRoundBatch: 4_500_000n,
  sweepReserve: 1_200_000n,
} as const;

export const AJO_SHIELD_RELAYER_ABI = [
  "function domainSeparator() view returns (bytes32)",
  "function relayNonce(address ajo, address member) view returns (uint256)",
  "function zkVerifierOf(address ajo) view returns (address)",
  "function membershipRootOf(address ajo) view returns (bytes32)",
  "function zkNullifierUsed(address ajo, uint256 nullifierHash) view returns (bool)",
  "function configureZk(address ajo, address verifier, bytes32 root)",
  "function submitRelayedBidsBatch(address ajo, (address member, bytes32 encryptedBid, bytes bidProof, uint256 deadline, uint8 v, bytes32 r, bytes32 s)[] bids)",
  "function submitWithZkMembership(address ajo, address member, bytes32 encryptedBid, bytes bidProof, uint256 nullifierHash, bytes zkProof)",
  "event RelayedBatchSubmitted(address indexed ajo, uint256 indexed round, uint256 count)",
  "event ZkBidSubmitted(address indexed ajo, uint256 indexed round, uint256 indexed nullifierHash)",
] as const;

export const AJO_SHIELD_V3_ACTIONS_ABI = [
  "function currentRound() view returns (uint256)",
  "function phase() view returns (uint8)",
  "function authorizedRelayer() view returns (address)",
  "function maxDiscountBps() view returns (uint16)",
  "function reserveShift() view returns (uint8)",
  "function holdbackShift() view returns (uint8)",
  "function reserveRecipient() view returns (address)",
  "function distributeRoundBatch()",
  "function sweepReserve() returns (bytes32)",
] as const;

export const RELAYED_BID_TYPES: Record<string, TypedDataField[]> = {
  RelayedBid: [
    { name: "ajo", type: "address" },
    { name: "member", type: "address" },
    { name: "round", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "bidHandle", type: "bytes32" },
    { name: "deadline", type: "uint256" },
  ],
};

export interface RelayedBidMessage {
  ajo: string;
  member: string;
  round: bigint;
  nonce: bigint;
  bidHandle: string;
  deadline: bigint;
}

export interface SignedRelayedBid {
  member: string;
  encryptedBid: string;
  bidProof: string;
  deadline: bigint;
  v: number;
  r: string;
  s: string;
}

export interface TypedDataSigner {
  getAddress(): Promise<string>;
  signTypedData(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string>;
}

export interface BidEncryptor {
  encryptUint64(params: {
    contractAddress: string;
    userAddress: string;
    value: bigint;
  }): Promise<{ handle: string | Uint8Array; inputProof: string | Uint8Array }>;
}

export interface RelayedBidRequest {
  memberSigner: TypedDataSigner;
  bid: bigint;
  nonce: bigint;
  deadline: bigint;
}

export interface V3TxOverrides {
  nonce?: number;
  gasLimit?: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
}

const UINT64_MAX = (1n << 64n) - 1n;

function assertBytes32(value: string | Uint8Array, label: string): string {
  const hex = typeof value === "string" ? value : hexlify(value);
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`${label} must be 32-byte hex, got ${hex}`);
  }
  return hex;
}

function asHexBytes(value: string | Uint8Array): string {
  return typeof value === "string" ? value : hexlify(value);
}

export function buildRelayerDomain(
  chainId: bigint,
  relayerAddress: string = V3_CHAIN97_ADDRESSES.relayer,
): TypedDataDomain {
  return {
    name: "AjoShieldRelayer",
    version: "3",
    chainId,
    verifyingContract: getAddress(relayerAddress),
  };
}

export function computeRelayerDomainSeparator(
  chainId: bigint,
  relayerAddress: string = V3_CHAIN97_ADDRESSES.relayer,
): string {
  return TypedDataEncoder.hashDomain(buildRelayerDomain(chainId, relayerAddress));
}

export async function buildSignedRelayedBatch(params: {
  chainId: bigint;
  relayerAddress: string;
  ajoAddress: string;
  round: bigint;
  batchSubmitterAddress: string;
  fhe: BidEncryptor;
  requests: readonly RelayedBidRequest[];
  nowSec?: bigint;
}): Promise<SignedRelayedBid[]> {
  if (params.requests.length === 0) {
    throw new Error("Relayed bid batch must not be empty");
  }
  const relayer = getAddress(params.relayerAddress);
  const ajo = getAddress(params.ajoAddress);
  const submitter = getAddress(params.batchSubmitterAddress);
  const domain = buildRelayerDomain(params.chainId, relayer);
  const nowSec = params.nowSec ?? BigInt(Math.floor(Date.now() / 1000));
  const seenMembers = new Set<string>();
  const signed: SignedRelayedBid[] = [];

  for (let i = 0; i < params.requests.length; i++) {
    const req = params.requests[i];
    if (req.bid < 0n || req.bid > UINT64_MAX) {
      throw new Error(`requests[${i}].bid out of uint64 bounds: ${req.bid}`);
    }
    if (req.deadline <= nowSec) {
      throw new Error(`requests[${i}].deadline (${req.deadline}) must exceed now (${nowSec})`);
    }
    const member = getAddress(await req.memberSigner.getAddress());
    if (seenMembers.has(member)) {
      throw new Error(`Duplicate member ${member} in relayed bid batch`);
    }
    seenMembers.add(member);

    const enc = await params.fhe.encryptUint64({
      contractAddress: relayer,
      userAddress: submitter,
      value: req.bid,
    });
    const bidHandle = assertBytes32(enc.handle, `requests[${i}].handle`);
    const bidProof = asHexBytes(enc.inputProof);

    const message: RelayedBidMessage = {
      ajo,
      member,
      round: params.round,
      nonce: req.nonce,
      bidHandle,
      deadline: req.deadline,
    };

    const rawSig = await req.memberSigner.signTypedData(
      domain,
      RELAYED_BID_TYPES,
      message as unknown as Record<string, unknown>,
    );
    const sig = Signature.from(rawSig);
    const recovered = getAddress(
      verifyTypedData(domain, RELAYED_BID_TYPES, message, {
        v: sig.v,
        r: sig.r,
        s: sig.s,
      }),
    );
    if (recovered !== member) {
      throw new Error(`Signature recovery mismatch: expected ${member}, got ${recovered}`);
    }

    signed.push({
      member,
      encryptedBid: bidHandle,
      bidProof,
      deadline: req.deadline,
      v: sig.v,
      r: sig.r,
      s: sig.s,
    });
  }

  return signed;
}

export async function submitRelayedBidsBatch(params: {
  relayerAddress: string;
  ajoAddress: string;
  bids: readonly SignedRelayedBid[];
  submitter: Signer;
  overrides?: V3TxOverrides;
}): Promise<ContractTransactionResponse> {
  if (params.bids.length === 0) {
    throw new Error("Relayed bid batch must not be empty");
  }
  const relayer = new Contract(
    getAddress(params.relayerAddress),
    AJO_SHIELD_RELAYER_ABI,
    params.submitter,
  );
  return relayer.submitRelayedBidsBatch(getAddress(params.ajoAddress), params.bids, {
    gasLimit: V3_GAS_LIMITS.submitRelayedBidsBatch,
    ...params.overrides,
  });
}

export async function distributeRoundBatch(params: {
  ajoAddress: string;
  caller: Signer;
  overrides?: V3TxOverrides;
}): Promise<ContractTransactionResponse> {
  const ajo = new Contract(
    getAddress(params.ajoAddress),
    AJO_SHIELD_V3_ACTIONS_ABI,
    params.caller,
  );
  return ajo.distributeRoundBatch({
    gasLimit: V3_GAS_LIMITS.distributeRoundBatch,
    ...params.overrides,
  });
}

export async function sweepReserve(params: {
  ajoAddress: string;
  caller: Signer;
  overrides?: V3TxOverrides;
}): Promise<ContractTransactionResponse> {
  const ajo = new Contract(
    getAddress(params.ajoAddress),
    AJO_SHIELD_V3_ACTIONS_ABI,
    params.caller,
  );
  return ajo.sweepReserve({
    gasLimit: V3_GAS_LIMITS.sweepReserve,
    ...params.overrides,
  });
}
