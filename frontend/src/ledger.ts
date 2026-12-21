import { decodeEventLog } from "viem";
import { getBlockNumber, getLogs } from "viem/actions";
import type { Address, Hash, Hex } from "viem";
import { CAMPAIGN_ABI, LOCAL_CHAIN, reader } from "./chain";
import { shortAddress, usd } from "./format";
import type { CampaignDocument } from "./proof";

// A campaign's history. Public RPC nodes prune old events or refuse wide block ranges, so the record
// comes from Blockscout's index, topped up with the last few hours from the RPC in case the index is
// behind. It is only ever displayed: balances, claims and deadlines are always read from the contract.
const INDEXER = "https://eth-sepolia.blockscout.com/api/v2/addresses";
const RECENT_BLOCKS = 1_000n;

interface IndexedPage {
  items: { transaction_hash: Hash; block_number: number; index: number; block_timestamp: string; topics: (Hex | null)[]; data: Hex }[];
  next_page_params: Record<string, string> | null;
}

interface RawLog { hash: Hash; block: number; index: number; timestamp: number; topics: Hex[]; data: Hex }

type CampaignEvent = ReturnType<typeof decodeEventLog<typeof CAMPAIGN_ABI>>;
export interface Entry { hash: Hash; block: number; index: number; timestamp: number; event: CampaignEvent }

export interface Ledger {
  /** Newest first. */
  entries: Entry[];
  released: Record<number, bigint>;
  /** Money donors took back after the work began or the campaign was cancelled. */
  returned: bigint;
}

async function indexedLogs(address: Address): Promise<RawLog[]> {
  const logs: RawLog[] = [];
  let page: Record<string, string> | null = {};
  while (page) {
    const response: Response = await fetch(`${INDEXER}/${address}/logs?${new URLSearchParams(page)}`, { signal: AbortSignal.timeout(12_000) });
    if (response.status === 404) return logs; // not indexed yet: a campaign created moments ago
    if (!response.ok) throw new Error(`The event index responded ${response.status}`);
    const body: IndexedPage = await response.json();
    for (const item of body.items) {
      logs.push({
        hash: item.transaction_hash, block: item.block_number, index: item.index,
        timestamp: Math.floor(Date.parse(item.block_timestamp) / 1000) || 0,
        topics: item.topics.filter((t): t is Hex => !!t), data: item.data,
      });
    }
    page = body.next_page_params;
  }
  return logs;
}

async function chainLogs(address: Address, fromBlock: bigint): Promise<RawLog[]> {
  return (await getLogs(reader, { address, fromBlock })).map((log) => ({
    hash: log.transactionHash, block: Number(log.blockNumber), index: log.logIndex,
    timestamp: Number(log.blockTimestamp ?? 0), topics: log.topics, data: log.data,
  }));
}

async function allLogs(address: Address, firstBlock: number) {
  if (LOCAL_CHAIN) return chainLogs(address, BigInt(firstBlock));
  const [indexed, recent] = await Promise.all([
    indexedLogs(address),
    // Only a top-up: if the node refuses, the index alone still gives the history.
    getBlockNumber(reader).then((head) => chainLogs(address, head > RECENT_BLOCKS ? head - RECENT_BLOCKS : 0n)).catch(() => []),
  ]);
  return [...recent, ...indexed];
}

export async function readLedger(address: Address, firstBlock: number): Promise<Ledger> {
  const entries = new Map<string, Entry>();
  for (const { topics, data, ...log } of await allLogs(address, firstBlock)) {
    try {
      const event = decodeEventLog({ abi: CAMPAIGN_ABI, topics: topics as [Hex, ...Hex[]], data });
      entries.set(`${log.block}:${log.index}`, { ...log, event });
    } catch {
      // Not one of the campaign's own events.
    }
  }
  const ordered = [...entries.values()].sort((a, b) => a.block - b.block || a.index - b.index);

  const released: Record<number, bigint> = {};
  let returned = 0n;
  let begun = false;
  for (const { event } of ordered) {
    if (event.eventName === "Started" || event.eventName === "Cancelled") begun = true;
    if (event.eventName === "Released") released[Number(event.args.milestone)] = event.args.amount;
    // Leaving while funds are still being raised lowers the raised total, so it is not counted here too.
    if (event.eventName === "Exited" && begun) returned += event.args.amount;
  }
  return { entries: ordered.reverse(), released, returned };
}

export function describe(event: CampaignEvent, doc: CampaignDocument | undefined): string {
  const title = (index: bigint) => doc?.milestones[Number(index)]?.title || `milestone ${Number(index) + 1}`;
  switch (event.eventName) {
    case "Donated":
      return `${shortAddress(event.args.donor)} gave ${usd(event.args.amount)}`;
    case "Started":
      return "Funding closed and the work began";
    case "ProofSubmitted":
      return `Proof posted for ${title(event.args.milestone)}; donors have 72 hours to review it`;
    case "Exited":
      return `${shortAddress(event.args.donor)} took back ${usd(event.args.amount)} they had not yet spent`;
    case "Released":
      return `${usd(event.args.amount)} released for ${title(event.args.milestone)}`;
    case "Withdrawn":
      return `The organizer withdrew ${usd(event.args.amount)}`;
    case "Cancelled":
      return "Campaign cancelled; every donor can take back what is left";
  }
}
