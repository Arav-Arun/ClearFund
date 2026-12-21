import type { Address, Hex } from "viem";
import type { Signer } from "./chain";
import { uploadMessage } from "./uploadAuth.js";

// Campaign stories and milestone proofs are JSON documents on IPFS. The contract stores each
// document's CID to find it and its sha256 to trust it: a gateway can serve the bytes, but it cannot
// change them without the hash showing it. Each document lists its files with their own sha256, so
// one hash on-chain covers every photo and receipt.

export interface FileRef {
  name: string;
  type: string;
  size: number;
  sha256: Hex;
  cid: string;
}

export interface CampaignDocument {
  kind: "clearfund/campaign";
  title: string;
  organizer: string;
  location: string;
  story: string;
  cover: FileRef;
  milestones: { title: string; plan: string }[];
}

export interface ProofDocument {
  kind: "clearfund/proof";
  campaign: string;
  milestone: number;
  note: string;
  files: FileRef[];
}

/** A document and whether it is the one committed on-chain. Its files are checked separately. */
export interface Checked<T> { doc: T; ok: boolean }

const MAX_FILE = 3 * 1024 * 1024;
const MAX_DOCUMENT = 64 * 1024;

// Any gateway will do, because nothing it serves is trusted until it matches the on-chain hash.
// ipfs.io and dweb.link stopped serving files to web pages, so the default is Pinata's.
const DEFAULT_GATEWAY = "https://gateway.pinata.cloud/ipfs/";

const gateway = (() => {
  try {
    const url = new URL(String(import.meta.env.VITE_IPFS_GATEWAY || DEFAULT_GATEWAY).trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    url.pathname = `${url.pathname.replace(/\/+$/, "") || "/ipfs"}/`;
    return url.href;
  } catch {
    return DEFAULT_GATEWAY;
  }
})();

export const gatewayUrl = (cid: string) => gateway + encodeURIComponent(cid);

async function sha256(bytes: Uint8Array): Promise<Hex> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return `0x${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function download(cid: string, limit: number): Promise<Uint8Array> {
  const response = await fetch(gatewayUrl(cid), { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`IPFS gateway responded ${response.status}`);
  if (!response.body || Number(response.headers.get("content-length")) > limit) throw new Error("IPFS file is too large");
  // Read in chunks so a gateway that sends no length still cannot make the page download a huge file.
  const chunks: Uint8Array[] = [];
  let size = 0;
  const stream = response.body.getReader();
  for (let part = await stream.read(); !part.done; part = await stream.read()) {
    size += part.value.length;
    if (size > limit) {
      void stream.cancel();
      throw new Error("IPFS file is too large");
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  chunks.reduce((offset, chunk) => (bytes.set(chunk, offset), offset + chunk.length), 0);
  return bytes;
}

const text = (v: unknown) => typeof v === "string";

function isFileRef(f: unknown): f is FileRef {
  const r = f as Record<string, unknown> | null;
  return !!r && text(r.name) && text(r.type) && text(r.cid) && (r.cid as string).length > 0 &&
    /^0x[0-9a-f]{64}$/i.test(String(r.sha256)) && Number.isFinite(r.size) && (r.size as number) >= 0;
}

const isCampaignDocument = (d: Record<string, unknown>): boolean =>
  d.kind === "clearfund/campaign" && text(d.title) && text(d.organizer) && text(d.location) && text(d.story) &&
  isFileRef(d.cover) && Array.isArray(d.milestones) && d.milestones.length >= 2 && d.milestones.length <= 4 &&
  d.milestones.every((m) => m && text(m.title) && text(m.plan));

const isProofDocument = (d: Record<string, unknown>): boolean =>
  d.kind === "clearfund/proof" && text(d.campaign) && Number.isInteger(d.milestone) && (d.milestone as number) >= 0 &&
  text(d.note) && Array.isArray(d.files) && d.files.length > 0 && d.files.length <= 6 && d.files.every(isFileRef);

async function fetchDocument(cid: string, hash: Hex, valid: (d: Record<string, unknown>) => boolean) {
  const bytes = await download(cid, MAX_DOCUMENT);
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    doc = {};
  }
  if (!doc || !valid(doc)) throw new InvalidDocument();
  return { doc, hashOk: (await sha256(bytes)) === hash.toLowerCase() };
}

export class InvalidDocument extends Error {
  constructor() { super("Invalid ClearFund document"); }
}

export async function fetchStory(cid: string, hash: Hex): Promise<Checked<CampaignDocument>> {
  const { doc, hashOk } = await fetchDocument(cid, hash, isCampaignDocument);
  return { doc: doc as unknown as CampaignDocument, ok: hashOk };
}

// A proof must also name the campaign and milestone it was posted for, so an old proof cannot be
// replayed on another milestone.
export async function fetchProof(cid: string, hash: Hex, campaign: Address, milestone: number): Promise<Checked<ProofDocument>> {
  const { doc, hashOk } = await fetchDocument(cid, hash, isProofDocument);
  const proof = doc as unknown as ProofDocument;
  return { doc: proof, ok: hashOk && proof.campaign.toLowerCase() === campaign.toLowerCase() && proof.milestone === milestone };
}

/** Whether a file's bytes still match the hash its document lists. Throws if it cannot be fetched. */
export async function fileMatches(file: FileRef) {
  return (await sha256(await download(file.cid, MAX_FILE))) === file.sha256.toLowerCase();
}

// ------------------------------------------------------------------ uploads (browser)

export interface UploadContext {
  signer: Signer;
  factory: Address;
  purpose: "campaign" | "proof";
  campaign?: Address;
  milestone?: number;
}

const MAX_SIDE = 1600;

// Photos are re-encoded at a sane size before hashing, so what donors see is exactly what was hashed
// and uploads stay under the server's body limit. The server caps names at 120 characters.
async function prepareFile(file: File): Promise<{ name: string; type: string; bytes: Uint8Array }> {
  const name = file.name.replace(/[\r\n]/g, " ").slice(-100) || "file";
  if (!file.type.startsWith("image/") || file.type === "image/gif") {
    return { name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) };
  }
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  return { name: `${name.replace(/\.\w+$/, "")}.jpg`, type: "image/jpeg", bytes: new Uint8Array(await blob.arrayBuffer()) };
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function pin(name: string, type: string, bytes: Uint8Array, context: UploadContext): Promise<string> {
  if (bytes.length > MAX_FILE) throw new Error("Files must be at most 3 MB. Choose a smaller file.");
  const { signer, ...scope } = context;
  const auth = {
    ...scope, host: window.location.host.toLowerCase(), wallet: signer.account.address,
    hash: await sha256(bytes), type, name, issued: Date.now(),
    nonce: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""),
  };
  const signature = await signer.signMessage({ message: uploadMessage(auth) });
  const response = await fetch("/api/pin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, type, data: base64(bytes), auth, signature }),
    signal: AbortSignal.timeout(45_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "The upload failed.");
  return result.cid;
}

export async function uploadFile(file: File, context: UploadContext): Promise<FileRef> {
  const { name, type, bytes } = await prepareFile(file);
  const cid = await pin(name, type, bytes, context);
  return { name, type, size: bytes.length, sha256: await sha256(bytes), cid };
}

// Pins a document and returns what the contract stores for it. The exact bytes that are pinned are
// the ones hashed, which is what makes the on-chain hash checkable.
export async function uploadDocument(doc: CampaignDocument | ProofDocument, context: UploadContext): Promise<{ cid: string; hash: Hex }> {
  const bytes = new TextEncoder().encode(JSON.stringify(doc));
  const cid = await pin(`${doc.kind.replace("/", "-")}.json`, "application/json", bytes, context);
  return { cid, hash: await sha256(bytes) };
}
