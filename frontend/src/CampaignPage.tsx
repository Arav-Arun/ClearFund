import { useState } from "react";
import type { FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { toast } from "react-hot-toast";
import type { Address } from "viem";
import { CAMPAIGN_ABI, EXPLORER, donate, write } from "./chain";
import type { Wallet } from "./chain";
import { date, dateTime, parseUsd, reviewCalendar, shortAddress, shortHash, timeLeft, usd } from "./format";
import {
  BPS, STATUS_TEXT, Status, Step, fundedPercent, milestoneAmount,
  useCampaign, useChainTime, useFileChecks, useLedger, useProof, useStory, useTx, useViewer,
} from "./campaigns";
import type { Campaign, Milestone, Tx, Viewer } from "./campaigns";
import { describe } from "./ledger";
import type { Ledger } from "./ledger";
import { InvalidDocument, gatewayUrl, uploadDocument, uploadFile } from "./proof";
import type { CampaignDocument } from "./proof";
import MoneyStrip, { campaignParts } from "./MoneyStrip";

// V2 lets anyone cancel a stage whose review closed more than a day ago without a release.
const RELEASE_GRACE = 86_400;

export default function CampaignPage({ wallet }: { wallet: Wallet }) {
  const { address = "" } = useParams();
  const { data: campaign, error } = useCampaign(address);
  const viewer = useViewer(campaign?.address, wallet.account);
  const story = useStory(campaign);
  const doc = story.data?.doc;
  const [cover] = useFileChecks(doc ? [doc.cover] : []);
  const { ledger, failed } = useLedger(campaign);
  const tx = useTx(wallet, campaign?.address);
  const now = useChainTime();

  if (!campaign) {
    return <main className="page"><p className={error ? "notice notice-warn" : "muted"}>{error ? error.message : "Reading the campaign from Sepolia…"}</p></main>;
  }

  const isCreator = wallet.account?.toLowerCase() === campaign.creator.toLowerCase();

  return (
    <main className="page campaign">
      <Link to="/#campaigns" className="back">All campaigns</Link>
      {error && <p className="notice notice-warn">Could not refresh the campaign. Showing the last successful read; retrying shortly.</p>}

      <header className="campaign-head">
        {doc && <img className="campaign-cover" src={gatewayUrl(doc.cover.cid)} alt="" />}
        <div className="campaign-intro">
          <span className={`chip chip-${campaign.status}`}>{STATUS_TEXT[campaign.status]}</span>
          <h1>{doc?.title || (story.isPending ? "\u00a0" : "Untitled campaign")}</h1>
          <p className="campaign-by">
            {doc?.organizer}{doc?.location && <span className="muted">, {doc.location}</span>}
          </p>
          <div className="raised">
            <span className="figure figure-big">{usd(campaign.raised, 0)}</span>
            <span className="muted">raised of {usd(campaign.goal, 0)}</span>
          </div>
          <span className="meter" aria-hidden="true"><span style={{ width: `${fundedPercent(campaign)}%` }} /></span>
          {story.isError && <p className="notice notice-warn">The campaign story could not be fetched from IPFS. The on-chain balances and deadlines are shown below; retrying shortly.</p>}
          {doc && !story.data?.ok && <p className="notice notice-warn">This campaign's story does not match the hash it was created with. Read it with caution.</p>}
          {story.data?.ok && cover === "changed" && <p className="notice notice-warn">The cover photo does not match the hash in the campaign's story.</p>}
          {story.data?.ok && cover === "unavailable" && <p className="notice notice-warn">The cover photo could not be checked against its hash. The IPFS gateway may be slow.</p>}
        </div>
      </header>

      {campaign.registry.version === 1 && <p className="notice">This campaign uses its original immutable rules. Funding-stage withdrawals and the newer payout and scheduling safeguards do not apply to this escrow.</p>}
      <p className="hint">Payments use a 72-hour opt-out review. Silence permits release even if proof is unavailable or misleading. Hashes verify the committed files, not whether the work is real. The creator wallet cannot donate; another wallet is not proof of an independent supporter.</p>
      <MoneyStrip parts={campaignParts(campaign, ledger, doc)} />

      <div className="campaign-body">
        <div className="campaign-main">
          {doc?.story && (
            <section className="story">
              <h2>The cause</h2>
              {doc.story.split(/\n{2,}/).map((p, i) => <p key={i}>{p}</p>)}
            </section>
          )}

          <section className="milestones" aria-labelledby="milestones-title">
            <h2 id="milestones-title">How the money is spent</h2>
            <ol>
              {campaign.milestones.map((m) => (
                <MilestoneItem key={m.index} campaign={campaign} doc={doc} milestone={m} ledger={ledger} viewer={viewer} isCreator={isCreator} now={now} tx={tx} />
              ))}
            </ol>
          </section>

          <Activity ledger={ledger} failed={failed} doc={doc} />
        </div>

        <aside className="panel">
          <MoneyPanel campaign={campaign} viewer={viewer} wallet={wallet} isCreator={isCreator} now={now} tx={tx} />
        </aside>
      </div>
    </main>
  );
}

interface ItemProps { campaign: Campaign; doc?: CampaignDocument; milestone: Milestone; ledger: Ledger | null; viewer: Viewer; isCreator: boolean; now: number; tx: Tx }

function MilestoneItem({ campaign, doc, milestone: m, ledger, viewer, isCreator, now, tx }: ItemProps) {
  const plan = doc?.milestones[m.index];
  const isCurrent = campaign.status === Status.Active && campaign.current === m.index;
  const reviewing = isCurrent && m.step === Step.InReview;
  const open = reviewing && now <= m.reviewEndsAt;
  const state = m.step === Step.Released ? "released" : reviewing ? "review" : isCurrent ? "current" : "waiting";
  const label = campaign.status === Status.Cancelled && m.step !== Step.Released
    ? "Cancelled"
    : { released: "Released", review: open ? "Donors reviewing" : "Ready to release", current: "In progress", waiting: "Not started" }[state];

  return (
    <li className={`milestone milestone-${state}`}>
      <div className="milestone-head">
        <span className="milestone-n" aria-hidden="true">{m.index + 1}</span>
        <h3>{plan?.title || `Milestone ${m.index + 1}`}</h3>
        <span className="figure">{usd(milestoneAmount(campaign, m, ledger), 0)}</span>
        <span className={`tag tag-${state}`}>{label}</span>
      </div>
      {plan?.plan && <p className="milestone-plan">{plan.plan}</p>}
      <p className="hint">{m.shareBps / 100}% of the money, proof due {date(m.deadline)}</p>

      {m.proofCid && <ProofView campaign={campaign.address} milestone={m} />}

      {reviewing && (
        <div className="review">
          <p>
            {open
              ? `Review window: ${timeLeft(m.reviewEndsAt - now)}. If you are not convinced, you can take back your unspent share before it closes.`
              : "The review window has closed. Anyone can now release this milestone."}
          </p>
          {open && viewer.claim > 0n && (
            <button className="button button-quiet" disabled={!!tx.pending} onClick={() => tx.call("exit", "Your unspent share is back in your wallet")}>
              {tx.pending === "exit" ? "Withdrawing…" : `Walk away with ${usd(viewer.claim)}`}
            </button>
          )}
          {open && (
            <a className="button" download={`clearfund-review-${m.index + 1}.ics`}
              href={`data:text/calendar;charset=utf-8,${encodeURIComponent(reviewCalendar(campaign.address, m.index, m.reviewEndsAt, window.location.href))}`}>
              Add review reminders to calendar
            </a>
          )}
          {!open && !campaign.stalled && (
            <button className="button button-primary" disabled={!!tx.pending} onClick={() => tx.call("release", "Milestone released")}>
              {tx.pending === "release" ? "Releasing…" : "Release this milestone"}
            </button>
          )}
        </div>
      )}

      {isCurrent && isCreator && m.step === Step.Pending && now <= m.deadline && (
        <ProofForm campaign={campaign.address} index={m.index} factory={campaign.registry.address} tx={tx} />
      )}
    </li>
  );
}

function MoneyPanel(props: { campaign: Campaign; viewer: Viewer; wallet: Wallet; isCreator: boolean; now: number; tx: Tx }) {
  const { campaign, viewer, wallet, isCreator, now, tx } = props;
  const [amount, setAmount] = useState("");
  const [consent, setConsent] = useState(false);
  const funding = campaign.status === Status.Funding && now <= campaign.fundingDeadline;
  const remaining = campaign.goal - campaign.raised;
  const stage = campaign.milestones[campaign.current];

  async function give(e: FormEvent) {
    e.preventDefault();
    const value = parseUsd(amount);
    if (!consent) return toast.error("Read and accept the 72-hour review rule.");
    if (value <= 0n) return toast.error("Enter an amount.");
    if (value > remaining) return toast.error("Give only what is left to reach the goal.");
    if (viewer.balance !== null && value > viewer.balance) return toast.error("Your wallet does not have enough USDC.");
    const done = await tx.run("donate", `Thank you. ${usd(value)} is held in escrow.`, (signer, say) => donate(signer, campaign.address, value, say));
    if (done) setAmount("");
  }

  // V2 also needs a day of work left before the first proof is due.
  const workLeft = campaign.registry.version === 2 ? 86_400 : 0;
  const canStart = campaign.raised >= campaign.minimum && !campaign.stalled && now + workLeft <= campaign.milestones[0].deadline;
  return (
    <>
      {funding && !isCreator && remaining > 0n && (
        <form className="give" onSubmit={give}>
          <h2>Give in USDC</h2>
          <div className="input-row">
            <span className="unit">$</span>
            <input inputMode="decimal" aria-label="Amount in USDC" placeholder="25" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <label className="review-consent"><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> I understand that I must review each proof within 72 hours. If I do nothing, that payment can be released.</label>
          <button className="button button-primary" disabled={!!tx.pending || !consent}>
            {tx.pending === "donate" ? "Giving…" : wallet.wrongNetwork ? "Switch to Sepolia" : wallet.account ? "Give" : "Connect a wallet to give"}
          </button>
          <p className="hint">
            Your money is held in escrow, not sent to the organizer. Funding closes {date(campaign.fundingDeadline)}, and if it does not reach {usd(campaign.minimum, 0)} you get everything back.
          </p>
          {wallet.account && <p className="hint">Wallet balance: {usd(viewer.balance)}. Test USDC is free at faucet.circle.com.</p>}
        </form>
      )}

      {viewer.contribution > 0n && (
        <section className="yours">
          <h2>Your money</h2>
          <dl className="ledger">
            <div><dt>You gave</dt><dd className="figure">{usd(viewer.contribution)}</dd></div>
            <div><dt>Spent on the cause</dt><dd className="figure">{viewer.exited ? "—" : usd((viewer.contribution * campaign.releasedBps) / BPS)}</dd></div>
            <div><dt>Still yours</dt><dd className="figure">{usd(viewer.claim)}</dd></div>
          </dl>
          {viewer.exited && <p className="hint">You walked away and took back your unspent share.</p>}
          {campaign.exitOpen && viewer.claim > 0n && (
            <button className="button button-primary" disabled={!!tx.pending} onClick={() => tx.call("exit", "Your money is back in your wallet")}>
              {tx.pending === "exit" ? "Withdrawing…" : `Take back ${usd(viewer.claim)}`}
            </button>
          )}
        </section>
      )}

      {isCreator && (
        <div className="organizer">
          <h2>Organizer</h2>
          {campaign.status === Status.Funding && (
            <>
              <button className="button button-primary" disabled={!canStart || !!tx.pending} onClick={() => tx.call("start", "Funding closed. Post proof for the first milestone when it is done.")}>
                {tx.pending === "start" ? "Starting…" : "Close funding and begin"}
              </button>
              <p className="hint">{campaign.raised < campaign.minimum ? `Starting needs ${usd(campaign.minimum, 0)}.` : "Donations close when you begin."}</p>
            </>
          )}
          {campaign.creatorOwed > 0n && (
            <button className="button button-primary" disabled={!!tx.pending} onClick={() => tx.call("withdraw", "Withdrawn to your wallet")}>
              {tx.pending === "withdraw" ? "Withdrawing…" : `Withdraw ${usd(campaign.creatorOwed)}`}
            </button>
          )}
          {(campaign.status === Status.Funding || campaign.status === Status.Active) && (
            <button className="button button-danger" disabled={!!tx.pending} onClick={() => tx.call("cancel", "Campaign cancelled. Donors can take back what is left.")}>
              {tx.pending === "cancel" ? "Cancelling…" : "Cancel and refund donors"}
            </button>
          )}
        </div>
      )}

      {campaign.stalled && !isCreator && (
        <div className="organizer">
          <p className="hint">This campaign missed a deadline. Anyone can cancel it so every donor can take back what is left.</p>
          <button className="button button-danger" disabled={!!tx.pending} onClick={() => tx.call("cancel", "Campaign cancelled")}>
            {tx.pending === "cancel" ? "Cancelling…" : "Cancel the stalled campaign"}
          </button>
        </div>
      )}

      <p className="hint">Refunds require a wallet transaction and gas. USDC issuer restrictions can prevent transfers. Future stage budgets shrink when donors leave.</p>
      <dl className="facts">
        <div><dt>Held in escrow</dt><dd className="figure">{usd(campaign.held)}</dd></div>
        <div><dt>Current exit policy</dt><dd>{campaign.exitOpen ? "Unspent funds can be claimed now" : campaign.status === Status.Completed ? "Completed" : `Next work deadline: ${dateTime(stage?.deadline || campaign.fundingDeadline)}`}</dd></div>
        {campaign.registry.version === 2 && campaign.status === Status.Active && (
          <div><dt>Refunds open if this stage stalls</dt><dd>{dateTime(stage.step === Step.InReview ? stage.reviewEndsAt + RELEASE_GRACE + 1 : stage.deadline + 1)}</dd></div>
        )}
        <div><dt>Spent so far</dt><dd className="figure">{Number(campaign.releasedBps) / 100}%</dd></div>
        <div><dt>Organizer</dt><dd><a href={`${EXPLORER}/address/${campaign.creator}`} target="_blank" rel="noreferrer"><code>{shortAddress(campaign.creator)}</code></a></dd></div>
        <div><dt>Escrow</dt><dd><a href={`${EXPLORER}/address/${campaign.address}`} target="_blank" rel="noreferrer"><code>{shortAddress(campaign.address)}</code></a></dd></div>
      </dl>
    </>
  );
}

function Activity({ ledger, failed, doc }: { ledger: Ledger | null; failed: boolean; doc?: CampaignDocument }) {
  return (
    <section className="activity" aria-labelledby="activity-title">
      <h2 id="activity-title">On-chain record</h2>
      {failed && <p className="muted">Couldn’t refresh the on-chain record. Retrying shortly.</p>}
      {!ledger && !failed && <p className="muted">Reading events…</p>}
      {ledger?.entries.length === 0 && <p className="muted">Nothing has happened yet.</p>}
      <ul>
        {ledger?.entries.map((entry) => (
          <li key={`${entry.block}:${entry.index}`}>
            <span>{describe(entry.event, doc)}</span>
            <a href={`${EXPLORER}/tx/${entry.hash}`} target="_blank" rel="noreferrer">{entry.timestamp ? dateTime(entry.timestamp) : "View"}</a>
          </li>
        ))}
      </ul>
    </section>
  );
}

// The creator's proof upload: photos, receipts and a short note. Every file is hashed in this browser
// before it leaves, and those hashes are what the contract commits to.
function ProofForm({ campaign, index, factory, tx }: { campaign: Address; index: number; factory: Address; tx: Tx }) {
  const [files, setFiles] = useState<File[]>([]);
  const [note, setNote] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (files.length > 6) return toast.error("Choose at most six files per proof.");
    if (!files.length) return toast.error("Add at least one photo or receipt.");
    await tx.run("proof", "Proof posted. Donors have 72 hours to review it.", async (signer, say) => {
      say("Sign to authorize each file upload…");
      const context = { signer, factory, purpose: "proof" as const, campaign, milestone: index };
      const refs = [];
      for (const file of files) refs.push(await uploadFile(file, context));
      const { cid, hash } = await uploadDocument({ kind: "clearfund/proof", campaign, milestone: index, note: note.trim(), files: refs }, context);
      say("Confirm in your wallet…");
      return write(signer, { address: campaign, abi: CAMPAIGN_ABI, functionName: "submitProof", args: [cid, hash] });
    });
  }

  return (
    <form className="proof-form" onSubmit={submit}>
      <label>
        Photos and receipts
        <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" multiple onChange={(e) => setFiles(Array.from(e.target.files || []))} />
      </label>
      <label>
        What was done
        <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Forty roof sheets bought and fitted. Receipts attached." />
      </label>
      <p className="hint">You can post proof once for this milestone. Donors then have 72 hours to review it, and any of them can take back their unspent share.</p>
      <button className="button button-primary" disabled={!!tx.pending}>{tx.pending === "proof" ? "Posting…" : "Post proof"}</button>
    </form>
  );
}

// Shows a milestone's proof and checks it in the browser: the document must match the hash the
// creator committed on-chain and name this campaign and milestone, and every file must match the
// hash the document lists for it.
function ProofView({ campaign, milestone }: { campaign: Address; milestone: Milestone }) {
  const proof = useProof(campaign, milestone);
  const checks = useFileChecks(proof.data?.doc.files ?? []);

  if (proof.isError) {
    return (
      <div className="notice notice-warn">
        <p>{proof.error instanceof InvalidDocument
          ? "This proof document is invalid. Treat it as unreliable."
          : "The proof could not be fetched from IPFS. The gateway may be slow; try again later."}</p>
        <button className="button" onClick={() => proof.refetch()}>Retry proof check</button>
      </div>
    );
  }
  if (!proof.data) return <p className="muted">Fetching the proof from IPFS and checking it…</p>;

  const { doc, ok: documentOk } = proof.data;
  const checking = checks.includes("checking");
  const filesOk = checks.every((c) => c === "ok");
  return (
    <div className="proof">
      {doc.note && <p className="proof-note">{doc.note}</p>}
      <ul className="proof-files">
        {doc.files.map((file, i) => (
          <li key={file.cid}>
            <a href={gatewayUrl(file.cid)} target="_blank" rel="noreferrer">
              {file.type.startsWith("image/") ? <img src={gatewayUrl(file.cid)} alt={file.name} loading="lazy" /> : <span className="proof-doc">{file.name}</span>}
            </a>
            {(checks[i] === "changed" || checks[i] === "unavailable") && <span className="proof-bad">{checks[i] === "changed" ? "Changed" : "Unavailable"}</span>}
          </li>
        ))}
      </ul>
      <p className="hint">Matching hashes establish document integrity, not truthful work or a newly taken photo. Reusing a photo in a new document can still pass. Review the evidence yourself.</p>
      <p className={`seal ${!documentOk || (!checking && !filesOk) ? "seal-bad" : checking ? "" : "seal-ok"}`}>
        {!documentOk
          ? "This proof does not match what was committed on-chain, or it was made for another milestone."
          : checking
            ? "Checking every file against the proof committed on-chain…"
            : filesOk
              ? <>Checked in your browser: every file matches the proof committed on-chain, <code>{shortHash(milestone.proofHash)}</code>.</>
              : "Some files are unavailable or no longer match what was posted. Treat this proof as unreliable."}
      </p>
    </div>
  );
}
