# Registry Maintenance

Use Node 24.14.0 or later. Install the lockfile with `npm ci --ignore-scripts`, then run `npm test` and `npm run check:registry`.

## Read-only validation

Set `UV_THREADPOOL_SIZE=64` for local crawls, as the workflow does: Node resolves DNS on a pool of 4 threads by default, so slow lookups stall the crawl and are recorded as timeouts.

`node scripts/crawl.ts --dry-run --limit 90` checks a uniform sample of the local registry. Omit `--limit` for a full read-only manifest crawl. Dry runs never publish, discover additional domains, verify payment activity, or call the sync webhook. Partial runs are refused unless dry-run mode is explicit.

`node scripts/check-registry.ts --base <40-character-commit-sha> --live` validates changed rows and checks the manifests of newly verified listings. Unclaimed services need evidence of a live x402 service; `.github/workflows/listing-intake.yml` checks it automatically for one-row contributor PRs (rules in CONTRIBUTING.md, code in `scripts/intake-listings.ts` and `scripts/lib/listing-intake.ts`) and labels every other PR `needs-review`. The job runs main's code on a schedule, never checks out contributor code, commits through the same atomic, re-reading publisher as the nightly crawl, and commits nothing while a crawl run is queued or running. Its markers are its own comments, one per head commit, so it never repeats itself; a PR it closed that is reopened comes to you. Add the `hold` label to keep it away from a PR; run it by hand with `gh workflow run listing-intake.yml --repo ArcedeDev/open-402 -f dry_run=true` to see its decisions without writing. Manifest verification is not a security, payment, or service-quality endorsement.

## Publication

The nightly workflow uses a single publication concurrency group. It runs tests, crawls every target, verifies exact target coverage, atomically updates the registry and snapshot, then reads the published snapshot back. A registry addition/removal during a crawl aborts publication; rerun against the updated registry. Failed manifest observations preserve existing metadata, capabilities and payment evidence.

### Manifest Health

`manifest_health` describes the manifest observation, not runtime service availability or payment correctness. `healthy` means the latest observation validated successfully; a failed previously verified listing becomes `stale` immediately while retaining its listing status and metadata. Failed unclaimed listings with no known successful observation are `unavailable`. Legacy or incoherent observation data is `unknown`; neither old attempt counts nor `last_crawled` establish a successful validation time.

Readers apply a 48-hour freshness window: a stored healthy observation older than 48 hours is displayed as stale. This reader-side expiry is not a new failed observation, does not increment `failure_days`, and does not by itself demote a listing. Importing or replaying a snapshot must not reset the observation time or refresh this window.

The observation stores canonical UTC ISO timestamps: `checked_at`, `last_success_at`, `failure_since` and `demoted_at`, each nullable when unknown. `failure_days` counts distinct observed UTC failure dates since the last success. Same-day retries do not increment it, and unobserved dates do not count. Success resets the failure streak and error, but preserves `demoted_at` so recovery cannot replenish the day's allowance. `error` is a bounded category; provider bodies are never stored in it. The legacy `consecutive_failures` attempt counter remains for compatibility and never determines failure days or demotion eligibility. `STALE_DAYS` is superseded by immediate observed staleness.

After `DEMOTE_DAYS` observed failure dates (default 30), stale verified listings enter a queue ordered by oldest `failure_since`, then domain. At most `min(25, floor(target count * 0.01))` listings may be demoted per UTC date, including already-demoted listings even if they recover during that date. Excess candidates remain stale and queued; their metadata and evidence are retained. Fewer than 100 targets gives a zero allowance and holds demotions for explicit review without failing merely because the queue is nonempty. The independent 1% publication guard remains. Sample dry runs use the sample's target count and never persist observations or consume the real daily allowance.

The snapshot-level `manifest_demotion_budget` ledger stores `{date: "YYYY-MM-DD", used: integer}` independently of domain rows. Today's consumed allowance is the maximum of the persisted count and the distinct domains with visible same-day `demoted_at` markers; newly selected demotions are added before publication. Approved removal of a demoted row therefore cannot replenish quota on a subsequent run. Missing legacy ledgers derive usage from visible markers. A ledger from an earlier UTC date resets its count to zero; malformed dates, future dates, and non-integer or negative counts refuse the crawl. Counts already above a reduced registry's daily limit are preserved, with further demotions held rather than failed.

Before shipping a crawler change, test 1% and 10% read-only samples. Request-outcome logs distinguish freshly validated manifests, failures by reason, newly failing previously healthy verified entries, and deadline overruns from retained snapshot statuses. The health gate refuses zero fresh manifests, any request taking over nine seconds (eight-second deadline plus one-second scheduling tolerance), or more than 1% proposed demotions. Missing results fail independently. Investigate unexpected private-address attempts and newly failing verified services before proceeding. Confirm a full production run finishes inside the 60-minute workflow budget. Git publication and required downstream reconciliation are separate workflow steps; publication alone is not a successful full run. Address verification is capped at 5 per run; deferred evidence remains unchanged.

The workflow sets `MAX_ONCHAIN_ADDRESSES_PER_RUN=5` and `ONCHAIN_CONCURRENCY=1`. The crawler also uses five candidates when the limit is unset or zero; the scheduler accepts only integer limits from 1 to 5 and integer concurrency from 1 to 100. Scheduled verification scans candidates sequentially so completed addresses retain their results when later candidates exhaust the shared budget. Prefer the workflow for production publication.

Log queries cover at most 500 inclusive blocks, with 150ms default pacing between chunks. All candidates in one incremental verification invocation share a hard limit of 3,500 RPC requests and 15 minutes, including the head lookup, retries, and timestamp requests. The deadline also cancels in-flight requests, retry backoff, and pacing. A fresh 1,300,001-block lookback needs 2,601 log requests before retries and metadata; five fresh scans therefore cannot all finish in one invocation. Short incremental scans can allow several candidates to complete within the same budget. The first unrecoverable chunk stops that address. Incomplete candidates retain their prior totals, transaction timestamps, verification history, cursor, and completion time; only attempt/error metadata changes. Completed results become durable through the normal snapshot publication. Missing block timestamps remain unknown or retain prior observed values; they are never replaced with the current time.

**Recovery limit:** Fair five-candidate selection guarantees neither completion nor arbitrary outage catch-up. An individual backlog requiring more than the 3,500-request or 15-minute allowance may remain incomplete indefinitely because partial per-address coverage does not advance its cursor. Repeated `incomplete_scan` results require checking provider failures and the remaining range, then separately reviewing recovery work; do not fabricate progress or reset the historical cursor. Queue growth and slow providers can exceed available capacity. The verifier deadline leaves time for other phases inside the 60-minute workflow limit but does not guarantee the whole job finishes.

Every removal of an already-published domain requires an exact name in the manual workflow's `approved_removals` input (`APPROVED_REMOVALS` locally). Review the removal justification first. Bulk additions, edits and deletions all count toward the 100-change PR review limit.

### Payment Verification Queue

Supported, valid payout addresses share one queue across manifest and watcher claims. Records explicitly marked `last_scan_error=budget_deferred` are selected first; within that priority group and the normal group, selection orders by oldest `last_scan_attempt_at`, then oldest `last_scanned_block`, then address key. Missing, malformed or future attempt times count as never attempted; a missing cursor sorts first within an attempt-time tie. Unselected and unsupported records remain unchanged.

`budget_deferred` means invocation-budget exhaustion interrupted an address whose allocation was reduced by other candidates' work, including an address receiving no remaining requests. It receives priority for a fresh allocation on a subsequent invocation. An address that exhausts its own full available allowance stays `incomplete_scan`; permanent provider or malformed-response failures are not budget deferrals. Completion clears the marker, and a full-allocation or ordinary provider failure replaces it with its actual error. This prevents a permanently oversized first address from keeping deferral priority indefinitely. Every selected candidate still records its real current attempt time; the marker never falsifies attempt timestamps or advances a partial cursor.

### Nano Activity Verification

Claims for `x402` / `nano:mainnet` / `XNO` are verified by `scripts/watchers/nano-verifier.ts` (method `nano_account_receive_scan`) through the same queue and the same five-address limit as Base/USDC; both verifiers are passed to `runAddressVerificationQueue`, and a group whose verifier throws or answers something invalid fails alone. A Nano claim is not selected unless a Nano verifier is supplied.

What is reported is independently observed activity on the declared account, on the same basis as the Base scanner and with no more claim than that: the number of **confirmed receive blocks** (a receive/open block credits the account with a send from another account), the node's own first-seen time of the first and last of them, and the last receive's block hash. It is not proof that a particular API request was settled, and not proof that the operator controls the account beyond the manifest declaring it. Nothing is priced: `volume_usd` stays `0` because XNO is not converted here.

Reads only. `account_info` with `include_confirmed` gives the confirmation height that bounds what is counted; `account_history` with `reverse`, `raw` and `offset` (the cursor) reads the account chain from the first block not yet scanned; `raw` is what makes the node list change and epoch blocks too (without it they are left out and the heights skip), and a receive is a `state` block of subtype `receive` or a legacy `receive`/`open` block. `last_scanned_block` is the confirmed chain height already counted. A block the scan cannot place - subtype `unknown`, which a pruning node gives when it no longer holds the previous block, or a `state` entry with no subtype - is `unexpected_error` rather than skipped, since it may be a receive; so is an empty history page below the confirmation height. Use a non-pruning node. Each chunk must be the strictly next block of the chain (a gap or repeat is `unexpected_error`), blocks above the confirmation height are left for a later run, and an unopened account is `unverified` at height 0. A shape-valid address whose checksum the node refuses ("Bad account number") is `invalid`. At most 20 pages of 500 blocks are read per address per run and 400 requests per run; the cursor carries the rest. `NANO_RPC_URL` selects the node (https, or http on loopback only); the node's error text is never logged or stored.

The following optional address-verification fields distinguish scan freshness from historical payment evidence. Missing fields remain unknown until an actual attempt or completion; `last_verified_at` is not a substitute for scan completion.

| Field | Meaning |
| --- | --- |
| `last_scan_attempt_at` | UTC ISO batch-start time recorded before provider work, including attempts that throw or remain incomplete. |
| `last_scan_complete_at` | Time of an accepted complete result; must parse to a finite time at or after the attempt. Retained unchanged on failure. |
| `last_scan_error` | Failure category, or `null` after an accepted complete result. Raw provider error bodies are not stored here. |

Ordinary failed attempts rotate behind less recently attempted addresses; explicit budget deferrals retain the priority described above. Metadata becomes durable with the next successful snapshot publication; an aborted publication cannot persist rotation. Throws, incomplete scans and missing or mismatched results preserve prior evidence, cursor and completion time while recording the attempt and error. Unexpected result keys invalidate the batch. Complete results require a nonnegative safe-integer cursor and transaction count, finite nonnegative volume, and no regression from prior values; malformed results or invalid completion times produce `invalid_result` without replacing historical evidence. A cursor ahead of the actual provider head produces incomplete `cursor_ahead_of_head` until the head catches up, rather than falsely refreshing completion. A valid complete scan may find no new transfers.

## Required Reconciliation

After publication, `node scripts/sync.ts` reads the current published revision and requests reconciliation of that immutable commit. `SYNC_WEBHOOK_SECRET` is mandatory; absence fails the step. The webhook request and response body share a 90-second deadline. Timeout, failed HTTP, malformed or oversized receipt, or incomplete accounting fails the workflow.

The receipt must match the requested commit, snapshot generation timestamp and total entry count exactly. `synced`, `skipped`, `errors` and `unattempted` must be nonnegative integers whose sum equals the snapshot total; success additionally requires zero `errors` and zero `unattempted`. An HTTP 200 alone is insufficient. A skip must reflect the consumer's evidence-preservation policy, not a fresh successful manifest observation.

If reconciliation fails, Git publication may already be accepted. Do not roll it back automatically or infer that a timed-out server stopped writing. Diagnose the failure, fix its cause, and reconcile the current published revision with:

```sh
gh workflow run nightly-crawl.yml --repo ArcedeDev/open-402 -f mode=sync-only
```

This mode runs checks and required reconciliation without crawling providers, aging manifest failure days, consuming demotion allowance, scanning payment addresses or adding provider load. It resolves the current main revision when reconciliation begins, so verify the returned receipt against that revision rather than assuming the original failed run's commit is still current.

## Stop and Recovery

Run `node scripts/pause-publication.ts --confirm` to disable the workflow first, enumerate and cancel all active/queued publishers, and wait until every run is terminal. The command prints the actual main commit after cancellation. If it fails, do not restore data: inspect the remaining runs. Cancellation cannot undo a Git ref update or downstream sync that already completed; inspect the snapshot, commit history and sync logs before restoring anything. A cancelled run is not a successful refresh.

Record the pre-release code commit and last good snapshot commit before deployment. If code regresses, revert the maintenance commit through a reviewed PR. If a generated snapshot is wrong, pause the crawler, review a compensating commit based on the last good snapshot, and preserve any subsequent legitimate additions to `domains.txt`; never force-push or reset main. Validate the replacement snapshot and coverage before publishing. Re-enable with `gh workflow enable nightly-crawl.yml --repo ArcedeDev/open-402` only after a dry run passes.

After a full production run, check `registry/snapshot.json` on main: its generation time must belong to that crawl, its totals must match the entries, and expected listing upgrades must be present. Confirm the required reconciliation receipt matches the published revision and reports zero errors and unattempted entries. A sync-only retry preserves the original snapshot generation time. A green badge without matching publication and reconciliation evidence is not confirmation of recovery.

Registry PR checks run with read-only permissions and no secrets. Repository maintainers must require passing checks before merging; adding the workflow does not itself configure branch protection.
