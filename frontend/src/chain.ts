import {
  BaseError, ContractFunctionRevertedError, InsufficientFundsError, UserRejectedRequestError,
  createClient, erc20Abi, fallback, http, parseAbi,
} from "viem";
import { readContract, simulateContract, waitForTransactionReceipt } from "viem/actions";
import type { Abi, Account, Address, Chain, Hash, Hex, Transport, WalletClient } from "viem";
import { sepolia } from "viem/chains";
import { toast } from "react-hot-toast";

const env = import.meta.env;

// Independent Sepolia endpoints: if one fails, the next answers.
// A local chain gets no fallback: mixing it with real Sepolia would blend two different chains.
const PUBLIC_RPCS = ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.gateway.tenderly.co"];
const CONFIGURED_RPC = String(env.VITE_SEPOLIA_RPC_URL || "").trim();
export const LOCAL_CHAIN = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(CONFIGURED_RPC);
const RPC_URLS = LOCAL_CHAIN ? [CONFIGURED_RPC] : [...new Set([CONFIGURED_RPC, ...PUBLIC_RPCS].filter(Boolean))];
export const transport = fallback(RPC_URLS.map((url) => http(url, { timeout: 6_000 })));

// Reads made in the same tick travel as one Multicall3 request, so a whole page of campaigns costs
// one round trip and every figure on it comes from the same block. viem starts a new request once
// the calldata passes batchSize bytes (0 would split every call), and a page needs about 2 KB.
// A bare client with actions imported one by one: createPublicClient would bundle every action viem
// has (ENS, signature checks, blobs…) into the first page load.
export const reader = createClient({
  chain: sepolia,
  transport,
  batch: LOCAL_CHAIN ? undefined : { multicall: { batchSize: 16_384 } }, // a bare local chain has no Multicall3
});

export interface Registry { address: Address; block: number; version: number }
const registry = (address: unknown, block: unknown, version: number): Registry | null =>
  String(address || "").trim() ? { address: String(address).trim() as Address, block: Number(block || 0), version } : null;
export const V2_FACTORY = registry(env.VITE_FACTORY_V2_ADDRESS, env.VITE_FACTORY_V2_DEPLOY_BLOCK, 2);
export const LEGACY_FACTORY = registry(env.VITE_FACTORY_ADDRESS, env.VITE_FACTORY_DEPLOY_BLOCK, 1);
export const REGISTRIES = [V2_FACTORY, LEGACY_FACTORY].filter((r) => r !== null);
const USDC_ADDRESS = String(env.VITE_USDC_ADDRESS || "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238").trim() as Address;
export const EXPLORER = "https://sepolia.etherscan.io";

export const FACTORY_ABI = parseAbi([
  "struct Config { string metadataCid; bytes32 metadataHash; uint256 goal; uint256 minimum; uint256 fundingDeadline; }",
  "struct MilestoneInput { uint256 shareBps; uint256 deadline; }",
  "function isCampaign(address) view returns (bool)",
  "function getCampaigns() view returns (address[])",
  "function campaignCount() view returns (uint256)",
  "function campaignsPage(uint256 offset, uint256 limit) view returns (address[])",
  "function createCampaign(Config config, MilestoneInput[] milestones) returns (address)",
  "event CampaignCreated(address indexed campaign, address indexed creator)",
  "error InvalidConfig()",
]);

export const CAMPAIGN_ABI = parseAbi([
  "struct Milestone { uint256 shareBps; uint256 deadline; uint256 reviewEndsAt; uint8 step; string proofCid; bytes32 proofHash; }",
  "function creator() view returns (address)",
  "function metadataCid() view returns (string)",
  "function metadataHash() view returns (bytes32)",
  "function goal() view returns (uint256)",
  "function minimum() view returns (uint256)",
  "function fundingDeadline() view returns (uint256)",
  "function status() view returns (uint8)",
  "function current() view returns (uint256)",
  "function raised() view returns (uint256)",
  "function activeRaised() view returns (uint256)",
  "function releasedBps() view returns (uint256)",
  "function creatorOwed() view returns (uint256)",
  "function contributionOf(address) view returns (uint256)",
  "function exited(address) view returns (bool)",
  "function claimOf(address) view returns (uint256)",
  "function canExit() view returns (bool)",
  "function isStalled() view returns (bool)",
  "function getMilestones() view returns (Milestone[])",
  "function donate(uint256 amount)",
  "function donateWithPermit(uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function start()",
  "function submitProof(string cid, bytes32 hash)",
  "function exit()",
  "function release()",
  "function withdraw()",
  "function cancel()",
  "event Donated(address indexed donor, uint256 amount)",
  "event Started()",
  "event ProofSubmitted(uint256 indexed milestone, string cid, bytes32 hash, uint256 reviewEndsAt)",
  "event Exited(address indexed donor, uint256 amount)",
  "event Released(uint256 indexed milestone, uint256 amount)",
  "event Withdrawn(uint256 amount)",
  "event Cancelled()",
  "error NotCreator()",
  "error WrongStatus()",
  "error FundingClosed()",
  "error GoalExceeded()",
  "error CreatorCannotDonate()",
  "error AmountMismatch()",
  "error BelowMinimum()",
  "error NotSubmittable()",
  "error InvalidProof()",
  "error ReviewOpen()",
  "error CannotExit()",
  "error NothingToClaim()",
  "error NotCancellable()",
  "error TransferFailed()",
]);

const PERMIT_ABI = parseAbi([
  "function nonces(address) view returns (uint256)",
  "function name() view returns (string)",
  "function version() view returns (string)",
]);

export const usdcBalance = (account: Address) =>
  readContract(reader, { address: USDC_ADDRESS, abi: erc20Abi, functionName: "balanceOf", args: [account] });

// ------------------------------------------------------------------ wallet

export type Signer = WalletClient<Transport, Chain | undefined, Account>;

export interface Wallet {
  account: Address | null;
  signer: Signer | null;
  wrongNetwork: boolean;
  connect: () => void;
  switchToSepolia: () => void;
}

/** What the app sees until the wallet code, which loads after the page, reports in. */
export const NO_WALLET: Wallet = {
  account: null, signer: null, wrongNetwork: false,
  connect: () => toast("Wallet options are still loading. Try again in a moment."),
  switchToSepolia: () => {},
};

/** The signer, if it can sign on Sepolia now. Otherwise asks the user for whatever is missing. */
export function readySigner(wallet: Wallet) {
  if (!wallet.account) wallet.connect();
  else if (wallet.wrongNetwork) wallet.switchToSepolia();
  else if (!wallet.signer) toast("Your wallet is still connecting. Try again in a moment.");
  else return wallet.signer;
  return null;
}

// ------------------------------------------------------------------ transactions

interface Call { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] }

// Dry-runs a call. A reason the contracts give is thrown, so the user reads it before paying for a
// failure. Anything else (a node lagging behind an approval, an outage) only reports false.
async function dryRun(signer: Signer, call: Call) {
  try {
    await simulateContract(reader, { ...call, account: signer.account });
    return true;
  } catch (err) {
    if (revertName(err)) throw err;
    return false;
  }
}

export async function write(signer: Signer, call: Call): Promise<Hash> {
  await dryRun(signer, call); // the wallet has the last word when the dry run could not tell
  return signer.writeContract({ ...call, chain: sepolia });
}

/** Waits for a transaction to be mined, and fails if it reverted. */
export async function mined(hash: Hash) {
  const receipt = await waitForTransactionReceipt(reader, { hash });
  if (receipt.status !== "success") throw new Error("The transaction failed on Sepolia. Nothing was changed.");
  return receipt;
}

// Donates with one signature where the wallet and token allow it (an EIP-2612 permit), and falls
// back to an exact approval followed by the donation where they do not.
export async function donate(signer: Signer, campaign: Address, amount: bigint, say: (step: string) => void): Promise<Hash> {
  const call = { address: campaign, abi: CAMPAIGN_ABI };
  const permit = await signPermit(signer, campaign, amount);
  if (permit) {
    const args = [amount, permit.deadline, permit.v, permit.r, permit.s] as const;
    // A wallet can sign a permit the token still refuses, for example a smart account whose
    // ERC-1271 check fails, so it is tried before it is sent.
    if (await dryRun(signer, { ...call, functionName: "donateWithPermit", args })) {
      return signer.writeContract({ ...call, functionName: "donateWithPermit", args, chain: sepolia });
    }
  }
  say("Approve the exact amount in your wallet…");
  await mined(await signer.writeContract({ address: USDC_ADDRESS, abi: erc20Abi, functionName: "approve", args: [campaign, amount], chain: sepolia }));
  say("Now confirm the donation…");
  return write(signer, { ...call, functionName: "donate", args: [amount] });
}

async function signPermit(signer: Signer, spender: Address, value: bigint) {
  const owner = signer.account.address;
  const usdc = { address: USDC_ADDRESS, abi: PERMIT_ABI };
  try {
    const [name, version, nonce] = await Promise.all([
      readContract(reader, { ...usdc, functionName: "name" }),
      readContract(reader, { ...usdc, functionName: "version" }).catch(() => "2"),
      readContract(reader, { ...usdc, functionName: "nonces", args: [owner] }),
    ]);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 30 * 60);
    const signature = await signer.signTypedData({
      domain: { name, version, chainId: sepolia.id, verifyingContract: USDC_ADDRESS },
      types: {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "Permit",
      message: { owner, spender, value, nonce, deadline },
    });
    // A plain 65-byte signature is r, s, v. Split by hand: viem's parser brings in a whole curve library.
    // Anything else (a smart account's signature) cannot be a permit, so the donation is approved instead.
    if (!/^0x[0-9a-f]{130}$/i.test(signature)) return null;
    const v = parseInt(signature.slice(130), 16);
    return { deadline, v: v < 27 ? v + 27 : v, r: `0x${signature.slice(2, 66)}` as Hex, s: `0x${signature.slice(66, 130)}` as Hex };
  } catch (err) {
    if (rejected(err)) throw err;
    return null; // this wallet cannot sign permits
  }
}

// ------------------------------------------------------------------ errors

const ERROR_MESSAGES: Record<string, string> = {
  InvalidConfig: "Check the form: milestone shares must add up to 100% and deadlines must follow each other.",
  NotCreator: "Only the campaign's creator can do this.",
  WrongStatus: "The campaign is not at that stage.",
  FundingClosed: "Donations are closed for this campaign.",
  GoalExceeded: "That would take the campaign past its goal. Give only what is left.",
  CreatorCannotDonate: "The creator wallet cannot donate to its own campaign.",
  AmountMismatch: "The token did not deliver the full amount, so the donation was refused.",
  BelowMinimum: "The campaign has not reached its minimum yet.",
  NotSubmittable: "This milestone is not waiting for proof, or its deadline has passed.",
  InvalidProof: "The proof upload is incomplete. Try again.",
  ReviewOpen: "The review window is still open.",
  CannotExit: "Money can be taken back only during a review window, after a cancellation or a missed deadline, or (on newer campaigns) while funding is open.",
  NothingToClaim: "There is nothing left to claim.",
  NotCancellable: "The campaign is on track, so only its creator can cancel it.",
  TransferFailed: "The USDC transfer failed.",
};

const rejected = (err: unknown) => err instanceof BaseError && !!err.walk((e) => e instanceof UserRejectedRequestError);

function revertName(err: unknown) {
  const revert = err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError);
  const name = revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
  return name && name in ERROR_MESSAGES ? name : null;
}

export function errorMessage(err: unknown, fallbackText = "Something went wrong.") {
  if (rejected(err)) return "You cancelled in your wallet.";
  const name = revertName(err);
  if (name) return ERROR_MESSAGES[name];
  if (err instanceof BaseError) {
    return err.walk((e) => e instanceof InsufficientFundsError) ? "This wallet needs a little Sepolia ETH for gas." : fallbackText;
  }
  return err instanceof Error && err.message.length < 160 ? err.message : fallbackText;
}
