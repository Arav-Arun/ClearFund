import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { getAddress, isAddress } from "viem";
import { getBlock, readContract } from "viem/actions";
import type { Address, Hash, Hex } from "viem";
import { toast } from "react-hot-toast";
import { CAMPAIGN_ABI, FACTORY_ABI, LEGACY_FACTORY, REGISTRIES, V2_FACTORY, errorMessage, mined, reader, readySigner, usdcBalance, write } from "./chain";
import type { Registry, Signer, Wallet } from "./chain";
import { readLedger } from "./ledger";
import type { Ledger } from "./ledger";
import { InvalidDocument, fetchProof, fetchStory, fileMatches } from "./proof";
import type { FileRef } from "./proof";

export const Status = { Funding: 0, Active: 1, Completed: 2, Cancelled: 3 } as const;
export const Step = { Pending: 0, InReview: 1, Released: 2 } as const;
export const BPS = 10_000n;
export const STATUS_TEXT = ["Raising funds", "Work in progress", "Completed", "Cancelled"];

export interface Milestone {
  index: number;
  shareBps: number;
  deadline: number;
  reviewEndsAt: number;
  step: number;
  proofCid: string;
  proofHash: Hex;
}

export interface Campaign {
  address: Address;
  registry: Registry;
  creator: Address;
  metadataCid: string;
  metadataHash: Hex;
  goal: bigint;
  minimum: bigint;
  fundingDeadline: number;
  status: number;
  current: number;
  raised: bigint;
  activeRaised: bigint;
  releasedBps: bigint;
  creatorOwed: bigint;
  held: bigint;
  stalled: boolean;
  exitOpen: boolean;
  milestones: Milestone[];
}

export interface Viewer {
  contribution: bigint;
  claim: bigint;
  exited: boolean;
  /** Null until it has been read. */
  balance: bigint | null;
}

const REFRESH = 20_000;
const PAGE_SIZE = 12;

// ------------------------------------------------------------------ reads

// A campaign-shaped contract is not enough: one of our factories must attest to it.
const registries = new Map<Address, Registry>();
async function registryOf(address: Address): Promise<Registry> {
  const known = registries.get(address);
  if (known) return known;
  const answers = await Promise.allSettled(REGISTRIES.map((r) =>
    readContract(reader, { address: r.address, abi: FACTORY_ABI, functionName: "isCampaign", args: [address] })));
  const index = answers.findIndex((a) => a.status === "fulfilled" && a.value);
  if (index >= 0) {
    registries.set(address, REGISTRIES[index]);
    return REGISTRIES[index];
  }
  throw new Error(answers.some((a) => a.status === "rejected")
    ? "Sepolia could not be reached to check this campaign. Retrying shortly."
    : "This address is not a registered ClearFund campaign.");
}

async function readCampaign(address: Address): Promise<Campaign> {
  const c = { address, abi: CAMPAIGN_ABI } as const;
  // Everything is asked for in one tick, so it is one request. An unregistered address fails these
  // reads too, but the registry's answer is the one worth reporting.
  const reads = Promise.all([
    readContract(reader, { ...c, functionName: "creator" }),
    readContract(reader, { ...c, functionName: "metadataCid" }),
    readContract(reader, { ...c, functionName: "metadataHash" }),
    readContract(reader, { ...c, functionName: "goal" }),
    readContract(reader, { ...c, functionName: "minimum" }),
    readContract(reader, { ...c, functionName: "fundingDeadline" }),
    readContract(reader, { ...c, functionName: "status" }),
    readContract(reader, { ...c, functionName: "current" }),
    readContract(reader, { ...c, functionName: "raised" }),
    readContract(reader, { ...c, functionName: "activeRaised" }),
    readContract(reader, { ...c, functionName: "releasedBps" }),
    readContract(reader, { ...c, functionName: "creatorOwed" }),
    readContract(reader, { ...c, functionName: "isStalled" }),
    readContract(reader, { ...c, functionName: "canExit" }),
    readContract(reader, { ...c, functionName: "getMilestones" }),
    usdcBalance(address),
  ]);
  reads.catch(() => {});
  const registry = await registryOf(address);
  const [creator, metadataCid, metadataHash, goal, minimum, fundingDeadline, status, current, raised, activeRaised, releasedBps, creatorOwed, stalled, exitOpen, rows, held] = await reads;
  return {
    address, registry, creator, metadataCid, metadataHash, goal, minimum, status, raised, activeRaised, releasedBps, creatorOwed, held, stalled, exitOpen,
    fundingDeadline: Number(fundingDeadline),
    current: Number(current),
    milestones: rows.map((m, index) => ({
      index,
      shareBps: Number(m.shareBps),
      deadline: Number(m.deadline),
      reviewEndsAt: Number(m.reviewEndsAt),
      step: m.step,
      proofCid: m.proofCid,
      proofHash: m.proofHash,
    })),
  };
}

/** The addresses still to be listed: V2 campaigns below an index, then the original factory's. */
interface Cursor { v2: number; legacy: Address[] }

async function openRegistries(): Promise<Cursor> {
  const [count, legacy] = await Promise.all([
    V2_FACTORY ? readContract(reader, { address: V2_FACTORY.address, abi: FACTORY_ABI, functionName: "campaignCount" }) : 0n,
    LEGACY_FACTORY ? readContract(reader, { address: LEGACY_FACTORY.address, abi: FACTORY_ABI, functionName: "getCampaigns" }) : [],
  ]);
  return { v2: Number(count), legacy: [...legacy].reverse() };
}

// One page of campaigns, newest first.
async function readPage(cursor: Cursor | null) {
  const left = cursor ?? await openRegistries();
  const offset = Math.max(0, left.v2 - PAGE_SIZE);
  const newest = V2_FACTORY && left.v2 > 0
    ? await readContract(reader, { address: V2_FACTORY.address, abi: FACTORY_ABI, functionName: "campaignsPage", args: [BigInt(offset), BigInt(left.v2 - offset)] })
    : [];
  const room = PAGE_SIZE - newest.length;
  const addresses = [...[...newest].reverse(), ...left.legacy.slice(0, room)];
  const next: Cursor = { v2: offset, legacy: left.legacy.slice(room) };

  const results = await Promise.allSettled(addresses.map(readCampaign));
  const campaigns = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (addresses.length > 0 && campaigns.length === 0) throw new Error("No campaign could be read");
  return { campaigns, missing: addresses.length - campaigns.length, next: next.v2 > 0 || next.legacy.length > 0 ? next : null };
}

// ------------------------------------------------------------------ hooks

const campaignKey = (address: string) => ["campaign", address.toLowerCase()];

export function useCampaigns() {
  const queryClient = useQueryClient();
  return useInfiniteQuery({
    queryKey: ["campaigns"],
    initialPageParam: null as Cursor | null,
    queryFn: async ({ pageParam }) => {
      const page = await readPage(pageParam);
      // Opening a campaign from the list shows these figures at once while it refreshes.
      for (const c of page.campaigns) queryClient.setQueryData(campaignKey(c.address), c);
      return page;
    },
    getNextPageParam: (page) => page.next,
    enabled: REGISTRIES.length > 0,
    retry: 2,
    staleTime: REFRESH,
  });
}

export function useCampaign(address: string) {
  return useQuery({
    queryKey: campaignKey(address),
    queryFn: () => {
      if (!isAddress(address, { strict: false })) throw new Error("This link does not contain a valid campaign address.");
      return readCampaign(getAddress(address.toLowerCase()));
    },
    retry: 1,
    refetchInterval: REFRESH,
  });
}

const NOTHING: Viewer = { contribution: 0n, claim: 0n, exited: false, balance: null };

/** What the connected wallet has in this campaign. */
export function useViewer(campaign: Address | undefined, account: Address | null): Viewer {
  const { data } = useQuery({
    queryKey: [...campaignKey(campaign ?? ""), "viewer", account],
    queryFn: async () => {
      const c = { address: campaign!, abi: CAMPAIGN_ABI, args: [account!] } as const;
      const [contribution, claim, exited, balance] = await Promise.all([
        readContract(reader, { ...c, functionName: "contributionOf" }),
        readContract(reader, { ...c, functionName: "claimOf" }),
        readContract(reader, { ...c, functionName: "exited" }),
        usdcBalance(account!),
      ]);
      return { contribution, claim, exited, balance };
    },
    enabled: !!campaign && !!account,
    refetchInterval: REFRESH,
  });
  return data ?? NOTHING;
}

/** The campaign's story from IPFS. It cannot change, so once verified it is never fetched again. */
export function useStory(campaign: Campaign | undefined) {
  return useQuery({
    queryKey: ["story", campaign?.metadataCid, campaign?.metadataHash],
    queryFn: () => fetchStory(campaign!.metadataCid, campaign!.metadataHash),
    enabled: !!campaign,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchInterval: (query) => (query.state.data?.ok ? false : REFRESH),
  });
}

/** A milestone's proof document, checked against its on-chain hash, campaign and milestone. */
export function useProof(campaign: Address, m: Milestone) {
  return useQuery({
    queryKey: ["proof", campaign, m.index, m.proofCid, m.proofHash],
    queryFn: () => fetchProof(m.proofCid, m.proofHash, campaign, m.index),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: (count, err) => !(err instanceof InvalidDocument) && count < 2,
  });
}

export type FileCheck = "checking" | "ok" | "changed" | "unavailable";

/** Downloads each file and compares it with the hash its document lists. */
export function useFileChecks(files: FileRef[]): FileCheck[] {
  return useQueries({
    queries: files.map((file) => ({
      queryKey: ["file", file.cid, file.sha256],
      queryFn: () => fileMatches(file),
      staleTime: Infinity,
      gcTime: Infinity,
      retry: 2,
    })),
  }).map((q) => (q.isSuccess ? (q.data ? "ok" : "changed") : q.isError ? "unavailable" : "checking"));
}

// The campaign's history. Every event changes one of these figures, so the history is only read
// again when one of them has moved.
export function useLedger(campaign: Campaign | undefined) {
  const state = campaign
    ? [campaign.status, campaign.current, campaign.milestones[campaign.current]?.step, campaign.raised, campaign.activeRaised, campaign.releasedBps, campaign.creatorOwed].join()
    : "";
  const query = useQuery({
    queryKey: ["ledger", campaign?.address],
    queryFn: async () => ({ ...(await readLedger(campaign!.address, campaign!.registry.block)), state }),
    enabled: !!campaign,
    staleTime: Infinity,
    retry: 1,
    refetchInterval: (q) => (q.state.status === "error" ? REFRESH : false),
  });
  const { refetch } = query;
  const read = query.data?.state;
  useEffect(() => {
    if (read !== undefined && read !== state) void refetch();
  }, [read, state, refetch]);
  return { ledger: query.data ?? null, failed: query.isError };
}

/** The chain's clock, which is what the contract judges every deadline by. */
export function useChainTime() {
  const [opened] = useState(() => Math.floor(Date.now() / 1000));
  const { data } = useQuery({
    queryKey: ["chain-time"],
    queryFn: async () => Number((await getBlock(reader)).timestamp),
    refetchInterval: REFRESH,
  });
  return data ?? opened;
}

// ------------------------------------------------------------------ figures

// What a milestone is worth to the creator right now: its share of the money donors still have in.
// A released amount is only known from its Released event, so it is null until the record loads.
export function milestoneAmount(campaign: Campaign, m: Milestone, ledger: Ledger | null): bigint | null {
  if (m.step === Step.Released) return ledger?.released[m.index] ?? null;
  const base = campaign.status === Status.Funding ? campaign.goal : campaign.activeRaised;
  return (base * BigInt(m.shareBps)) / BPS;
}

export function fundedPercent(campaign: Campaign) {
  return campaign.goal > 0n ? Math.min(100, Number((campaign.raised * 100n) / campaign.goal)) : 0;
}

// ------------------------------------------------------------------ transactions

type Work = (signer: Signer, say: (step: string) => void) => Promise<Hash>;
type Action = "start" | "exit" | "release" | "withdraw" | "cancel";

// Runs one wallet action at a time on a campaign, narrates it in a toast, and tracks which action is
// pending so its button can say so.
export function useTx(wallet: Wallet, address: Address | undefined) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState("");
  const busy = useRef(false);

  async function run(action: string, done: string, work: Work) {
    const signer = readySigner(wallet);
    if (!signer || !address || busy.current) return false;
    busy.current = true;
    setPending(action);
    const id = toast.loading("Confirm in your wallet…");
    try {
      await registryOf(address);
      const hash = await work(signer, (step) => toast.loading(step, { id }));
      toast.loading("Waiting for Sepolia…", { id });
      await mined(hash);
      toast.success(done, { id });
      void queryClient.invalidateQueries({ queryKey: campaignKey(address) });
      void queryClient.invalidateQueries({ queryKey: ["campaigns"] });
      return true;
    } catch (err) {
      toast.error(errorMessage(err), { id });
      return false;
    } finally {
      busy.current = false;
      setPending("");
    }
  }

  const call = (action: Action, done: string) =>
    run(action, done, (signer) => write(signer, { address: address!, abi: CAMPAIGN_ABI, functionName: action }));

  return { run, call, pending };
}

export type Tx = ReturnType<typeof useTx>;
