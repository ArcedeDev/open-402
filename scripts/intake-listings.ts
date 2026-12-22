/**
 * Listing intake: land contributor listings without a maintainer, from listing PRs and from
 * Add-a-domain issues.
 *
 * Usage:
 *   node scripts/intake-listings.ts            # land, comment and close
 *   node scripts/intake-listings.ts --dry-run  # print decisions only
 *
 * Environment:
 *   GITHUB_TOKEN          — publisher token, used only for the registry commit (as in crawl.ts)
 *   PR_TOKEN              — token for reading PRs and runs, and for comments, labels and closing
 *   GITHUB_REPO           — default "ArcedeDev/open-402"
 *   MAX_LISTINGS_PER_RUN  — default 10 (rows; the run's first submission may land all of its own)
 *
 * Safety: contributor code is never checked out or run. A submission is a contributor PR, judged
 * from its file list and patch text, or an open issue whose body is the Add-a-domain form, judged
 * from that body (scripts/lib/listing-intake.ts). Each proposed row is then judged on its own by
 * live evidence on the domain itself: a verified row needs a valid manifest (crawlDomain); an
 * unclaimed row needs a valid manifest or a live x402 challenge (probeX402Discovery). A new row
 * asked for as verified whose manifest fails, but whose domain answers with an x402 challenge,
 * lands as unclaimed. Rows land through the crawler's atomic commit, which re-applies them to the
 * newest main, refuses the batch if main no longer holds the row each one expects, and is a no-op
 * on retry. A submission is closed only once every row it proposes is on main. Nothing lands
 * while the nightly crawl is running, because the crawl refuses a registry that changed under it.
 *
 * Rows that cannot land are named in one `needs-review` comment per head commit (PR) or body
 * version (issue), edited rather than repeated; rows that can land do not wait for them. A failure
 * that may be temporary (a timeout, a 5xx, a duplicate open submission) is checked again a day
 * later, up to MAX_RETRIES times; any other failure waits for a push, an edit or a maintainer.
 * Only comments written by this job's own account count as its markers, and a submission with too
 * many comments to read them all is left alone.
 *
 * Fairness: submissions never checked come first, then the least recently checked. A submission is
 * admitted whole or waits whole for the next run: a run makes at most MAX_PROBES_PER_RUN evidence
 * checks and lands at most MAX_LISTINGS_PER_RUN rows, and an author gets at most
 * MAX_PROBES_PER_AUTHOR checks across PRs and issues, except that the run's first submission and
 * each author's first submission may use as many checks as they have rows (at most 20). The time
 * budget RUN_BUDGET_MS is checked before every probe; rows not reached in time are retried on a
 * later run. An error on one submission never stops the others.
 */
import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { githubCommitFilesAtomically } from "./crawl.ts";
import { crawlDomain, isTransientFetchError, pathsOnHost, probeX402Discovery } from "./lib/manifest.ts";
import { parseDomainsTxt, type DomainEntry } from "./lib/registry-utils.ts";
import { applyRows, classifyIssue, classifyPullRequest, coAuthorTrailer, CONTRIBUTOR_SOURCES, isAddDomainForm, REGISTRY_PATH, type Decision, type IntakeRow, type PullRequestFile } from "./lib/listing-intake.ts";

export const MAX_PROBES_PER_RUN = 25;
export const MAX_PROBES_PER_AUTHOR = 2;
export const RUN_BUDGET_MS = 8 * 60_000;
export const RETRY_AFTER_MS = 24 * 60 * 60_000;
/** Temporary failures are retried this many times, a day apart, before waiting for a push. */
export const MAX_RETRIES = 3;
const MAX_PR_PAGES = 5;
const MAX_COMMENT_PAGES = 3;
const REVIEW_LABEL = "needs-review";
const HOLD_LABEL = "hold";
const BOT_LOGIN = "github-actions[bot]";
const CRAWL_WORKFLOW = "nightly-crawl.yml";
const CRAWL_RUN_PAGE_SIZE = 100;
// Workflow run time includes waiting and approval: https://docs.github.com/en/actions/reference/limits
const MAX_WORKFLOW_AGE_MS = 35 * 24 * 60 * 60_000;

export interface PullRequest {
  number: number;
  draft: boolean;
  created_at: string;
  user: { login: string; id: number; type: string };
  head: { sha: string; repo: { full_name: string } | null };
  base: { ref: string };
  labels: { name: string }[];
  body?: string | null;
}

export interface Issue {
  number: number;
  created_at: string;
  user: { login: string; id: number; type: string };
  labels: { name: string }[];
  body?: string | null;
  /** Present when the "issue" is a PR: the issues API lists both. */
  pull_request?: unknown;
}

export interface IssueComment {
  id: number;
  body?: string;
  updated_at: string;
  user: { login: string; type: string } | null;
}

export type Evidence = { ok: true } | { ok: false; transient: boolean; reason: string };

/** Everything the intake does to the outside world, so the rules can be tested without it. */
export interface IntakeDeps {
  repo: string;
  registry: DomainEntry[];
  listPulls(): Promise<{ items: PullRequest[]; truncated: boolean }>;
  listIssues(): Promise<{ items: Issue[]; truncated: boolean }>;
  listFiles(pr: number): Promise<PullRequestFile[]>;
  /** Every comment on the PR or issue; `truncated` when there were too many to read them all. */
  listComments(number: number): Promise<{ items: IssueComment[]; truncated: boolean }>;
  postComment(number: number, body: string): Promise<void>;
  editComment(id: number, body: string): Promise<void>;
  addLabel(number: number, label: string): Promise<void>;
  closePull(pr: number): Promise<void>;
  closeIssue(issue: number): Promise<void>;
  crawlRunning(): Promise<boolean>;
  /** `named` holds the paths on this domain that the submission's own text names. */
  evidence(entry: DomainEntry, named: string[]): Promise<Evidence>;
  /** Commit the rows to main; true once they are on main. */
  commit(message: string, rows: IntakeRow[]): Promise<boolean>;
  now(): number;
  log(message: string): void;
}

export interface IntakeSummary {
  landed: number;
  closed: number;
  review: number;
  deferred: number;
  errors: number;
  probes: number;
  commitFailed: boolean;
}

/** A PR or an Add-a-domain issue. `key` is the PR's head commit or a hash of the issue body. */
interface Submission {
  kind: "pull" | "issue";
  number: number;
  created_at: string;
  user: { login: string; id: number };
  labels: { name: string }[];
  key: string;
  body: string;
}

const MARK = "open402-intake";
/** Bump when the live checks accept more, so submissions parked by the older checks are checked once more. */
const CHECKS = "v2";
const reviewPrefix = (key: string) => `<!-- ${MARK}:review:${CHECKS}:${key}:`;
const reviewMarker = (key: string, retries: number | null) => `${reviewPrefix(key)}${retries === null ? "final" : `retry:${retries}`} -->`;
const closeMarker = (key: string) => `<!-- ${MARK}:closed:${key} -->`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const bodyKey = (body: string) => `body-${createHash("sha256").update(body).digest("hex").slice(0, 16)}`;
const hasLabel = (s: { labels: { name: string }[] }, name: string) => s.labels.some((label) => label.name === name);

/** `retries` is how many temporary failures came before this one, or null for a final failure. */
interface Review { reason: string; retries: number | null }

/** One row's outcome in this run, in the words the contributor reads. */
interface RowOutcome { domain: string; text: string; failed?: { transient: boolean }; duplicate?: boolean; unchecked?: boolean }

/** What this run found for one submission. */
interface Plan { s: Submission; outcomes: RowOutcome[]; accepted: { row: IntakeRow; text: string }[] }

export async function runIntake(deps: IntakeDeps, options: { dryRun: boolean; maxListings: number }): Promise<IntakeSummary> {
  const { log } = deps;
  const started = deps.now();
  const summary: IntakeSummary = { landed: 0, closed: 0, review: 0, deferred: 0, errors: 0, probes: 0, commitFailed: false };

  const listedPulls = await deps.listPulls();
  if (listedPulls.truncated) log(`more than ${MAX_PR_PAGES * 100} open PRs; only the oldest ${listedPulls.items.length} are considered this run`);
  const pulls: Submission[] = listedPulls.items
    .filter((pr) => !pr.draft && pr.base.ref === "main" && pr.user.type !== "Bot"
      && pr.head.repo !== null && pr.head.repo.full_name !== deps.repo && !hasLabel(pr, HOLD_LABEL))
    .map((pr) => ({ kind: "pull", number: pr.number, created_at: pr.created_at, user: pr.user, labels: pr.labels, key: pr.head.sha, body: pr.body ?? "" }));
  let issues: Submission[] = [];
  try {
    const listedIssues = await deps.listIssues();
    if (listedIssues.truncated) log(`more than ${MAX_PR_PAGES * 100} open issues; only the oldest ${listedIssues.items.length} are considered this run`);
    issues = listedIssues.items
      .filter((issue) => !issue.pull_request && issue.user.type !== "Bot" && !hasLabel(issue, HOLD_LABEL) && isAddDomainForm(issue.body))
      .map((issue) => ({ kind: "issue", number: issue.number, created_at: issue.created_at, user: issue.user, labels: issue.labels, key: bodyKey(issue.body!), body: issue.body! }));
  } catch (error) {
    summary.errors++;
    log(`could not list issues (${message(error)}); PRs still go ahead`);
  }
  const submissions = [...pulls, ...issues];
  log(`${pulls.length} open contributor PRs, ${issues.length} Add-a-domain issues`);

  // Read this job's own comments on each submission first: they say what it has already done.
  const mine = new Map<number, IssueComment[]>();
  for (const s of submissions) {
    try {
      const { items, truncated } = await deps.listComments(s.number);
      // Too many comments to be sure of seeing this job's markers: leave it to a maintainer.
      if (truncated) {
        log(`#${s.number}: too many comments to read; left to a maintainer`);
        summary.deferred++;
        if (!options.dryRun && !hasLabel(s, REVIEW_LABEL)) await deps.addLabel(s.number, REVIEW_LABEL);
        continue;
      }
      mine.set(s.number, items.filter((c) => c.user?.login === BOT_LOGIN && c.user.type === "Bot"));
    } catch (error) {
      summary.errors++;
      log(`#${s.number}: could not read comments (${message(error)})`);
    }
  }
  const lastChecked = (s: Submission) => Math.max(0, ...(mine.get(s.number) ?? [])
    .filter((c) => c.body?.includes(`<!-- ${MARK}:`)).map((c) => Date.parse(c.updated_at) || 0));
  const queue = submissions.filter((s) => mine.has(s.number)).sort((a, b) => lastChecked(a) - lastChecked(b) || a.number - b.number);

  const plans: Plan[] = [];
  const reviews: { s: Submission; review: Review }[] = [];
  const acceptedDomains = new Set<string>();
  const probesByAuthor = new Map<number, number>();
  const retriesOf = new Map<number, number>();
  const noun = (s: Submission) => (s.kind === "pull" ? "PR" : "issue");

  for (const s of queue) {
    try {
      const comments = mine.get(s.number)!;
      const marked = (marker: string) => comments.find((c) => c.body?.includes(marker));
      if (marked(reviewMarker(s.key, null))) continue; // Told already; waits for a push, an edit or a maintainer.
      const retry = marked(`${reviewPrefix(s.key)}retry:`);
      const retries = retry ? Number((retry.body ?? "").match(/:retry:(\d+) -->/)?.[1] ?? MAX_RETRIES) : 0;
      if (retry && deps.now() - (Date.parse(retry.updated_at) || 0) < RETRY_AFTER_MS) continue;
      retriesOf.set(s.number, retries);
      if (comments.some((c) => c.body?.includes(`<!-- ${MARK}:closed:`))) {
        reviews.push({ s, review: { reason: "it was reopened after the intake job closed it", retries: null } });
        continue;
      }

      const submitted = s.created_at.slice(0, 10);
      const decision: Decision = s.kind === "pull"
        ? classifyPullRequest(await deps.listFiles(s.number), deps.registry, submitted)
        : classifyIssue(s.body, deps.registry, submitted);
      if (decision.kind === "review") {
        reviews.push({ s, review: { reason: decision.reason, retries: null } });
        continue;
      }

      // A submission is checked whole in one run, or waits whole for the next: a half-checked
      // submission would re-check the same rows every run and never reach the rest.
      const fresh = decision.rows.filter((row) => row.kind === "eligible" && !acceptedDomains.has(row.row.entry.domain.toLowerCase()));
      const need = fresh.length;
      const authorProbes = probesByAuthor.get(s.user.id) ?? 0;
      // The first submission of a run, and an author's first submission, may use as many probes as it has rows.
      const fits = (used: number, cap: number) => used === 0 || used + need <= cap;
      if (need && (!fits(summary.probes, MAX_PROBES_PER_RUN) || !fits(acceptedDomains.size, options.maxListings)
        || !fits(authorProbes, MAX_PROBES_PER_AUTHOR) || deps.now() - started > RUN_BUDGET_MS)) {
        log(`#${s.number}: ${need} eligible rows, deferred to the next run`);
        summary.deferred++;
        continue;
      }
      probesByAuthor.set(s.user.id, authorProbes + need);

      const plan: Plan = { s, outcomes: [], accepted: [] };
      for (const row of decision.rows) {
        if (row.kind === "landed") {
          plan.outcomes.push({ domain: row.entry.domain, text: `\`${row.entry.domain}\` is on main` });
          continue;
        }
        if (row.kind === "duplicate") {
          plan.outcomes.push({ domain: row.domain, text: `\`${row.domain}\` is already listed as \`${row.existing.status}\``, duplicate: true });
          continue;
        }
        if (row.kind === "review") {
          plan.outcomes.push({ domain: row.domain, text: `\`${row.domain}\` cannot be landed because ${row.reason}`, failed: { transient: false } });
          continue;
        }
        const { entry } = row.row;
        if (deps.now() - started > RUN_BUDGET_MS) {
          // Out of time part-way: the rest is checked on a later run, and this submission steps aside meanwhile.
          plan.outcomes.push({ domain: entry.domain, text: `\`${entry.domain}\` has not been checked yet`, failed: { transient: true }, unchecked: true });
          continue;
        }
        if (acceptedDomains.has(entry.domain.toLowerCase())) {
          plan.outcomes.push({ domain: entry.domain, text: `\`${entry.domain}\` cannot be landed yet because another open submission lists the same domain`, failed: { transient: true } });
          continue;
        }
        summary.probes++;
        const named = pathsOnHost(s.body, entry.domain);
        let evidence = await deps.evidence(entry, named);
        let accepted: IntakeRow | null = evidence.ok ? row.row : null;
        let text = `\`${entry.domain}\` passed the registry and live checks and is now on main`;
        if (!evidence.ok && !evidence.transient && entry.status === "verified") {
          if (row.mode === "add") {
            // It may take 402 payments without a valid manifest yet: list it as unclaimed rather than not at all.
            summary.probes++;
            evidence = await deps.evidence({ ...entry, status: "unclaimed" }, named);
            if (evidence.ok) {
              accepted = { entry: { ...entry, status: "unclaimed" }, prior: null };
              text = `\`${entry.domain}\` takes 402 payments and is now on main as \`unclaimed\`, because its \`/.well-known/agent.json\` did not validate`;
            }
          } else if (row.row.prior && CONTRIBUTOR_SOURCES.has(row.row.prior.source) && row.row.prior.added_date === submitted) {
            // This submission's own row, landed as unclaimed on an earlier run: it is listed.
            plan.outcomes.push({ domain: entry.domain, text: `\`${entry.domain}\` is listed as \`unclaimed\`; its \`/.well-known/agent.json\` does not validate yet` });
            continue;
          }
        }
        if (!accepted) {
          const failure = evidence as { reason: string; transient: boolean };
          plan.outcomes.push({ domain: entry.domain, text: `\`${entry.domain}\` cannot be landed yet because ${failure.reason}`, failed: { transient: failure.transient } });
          continue;
        }
        log(`#${s.number}: eligible ${row.mode} ${entry.domain} (${accepted.entry.status})`);
        plan.accepted.push({ row: accepted, text });
      }
      // Only a fully judged submission is acted on: an error part-way leaves it for the next run.
      plans.push(plan);
      for (const { row } of plan.accepted) acceptedDomains.add(row.entry.domain.toLowerCase());
    } catch (error) {
      summary.errors++;
      log(`#${s.number}: skipped after an error (${message(error)})`);
    }
  }

  // Land first. If that fails, submissions with accepted rows stay open and everything else goes ahead.
  const acceptedRows = plans.flatMap((plan) => plan.accepted.map((a) => ({ plan, ...a })));
  let landed = false;
  if (acceptedRows.length) {
    if (await deps.crawlRunning().catch(() => true)) {
      log(`the nightly crawl is running; ${acceptedRows.length} accepted listings wait for the next run`);
      summary.deferred += acceptedRows.length;
    } else {
      const numbers = [...new Set(acceptedRows.map(({ plan }) => `#${plan.s.number}`))];
      const trailers = [...new Set(acceptedRows.map(({ plan }) => coAuthorTrailer(plan.s.user.login, plan.s.user.id)).filter(Boolean))];
      const text = [
        `Add ${acceptedRows.length === 1 ? "a community listing" : "community listings"} (${numbers.join(", ")})`,
        "",
        ...acceptedRows.map(({ plan, row }) => `- #${plan.s.number} ${row.entry.domain} (${row.prior ? "upgraded to verified" : `${row.entry.status}, ${row.entry.source}`})`),
        "",
        "Landed by the listing intake job after the registry and live checks passed.",
        ...(trailers.length ? ["", ...trailers] : []),
      ].join("\n");
      if (options.dryRun) {
        log(`would commit:\n${text}`);
      } else {
        try { landed = await deps.commit(text, acceptedRows.map(({ row }) => row)); }
        catch (error) { log(`registry commit failed (${message(error)})`); }
        if (landed) summary.landed = acceptedRows.length;
        else {
          summary.commitFailed = true;
          log("registry commit failed; the accepted listings stay open for the next run");
        }
      }
    }
  }

  const closures: { s: Submission; body: string }[] = [];
  for (const plan of plans) {
    const { s } = plan;
    // Accepted rows that are not on main yet: say nothing until they are. A dry run shows what it would say.
    if (plan.accepted.length && !landed && !options.dryRun) continue;
    const outcomes: RowOutcome[] = [...plan.accepted.map(({ row, text }) => ({ domain: row.entry.domain, text })), ...plan.outcomes];
    const failed = outcomes.filter((o) => o.failed);
    if (failed.length === 0) {
      closures.push({ s, body: closeBody(s, outcomes, plan.accepted.length > 0) });
      continue;
    }
    const retries = retriesOf.get(s.number) ?? 0;
    // Rows not yet checked always earn a retry, so they are reached even beside a row that failed for good.
    const transient = (failed.every((o) => o.failed!.transient) || failed.some((o) => o.unchecked)) && retries < MAX_RETRIES;
    const reason = outcomes.length === 1
      ? failed[0].text.replace(/^`[^`]*` cannot be landed( yet)? because /, "")
      : `not every domain in it can be landed:\n\n${outcomes.map((o) => `- ${o.text}.`).join("\n")}${plan.accepted.length ? "\n\nThe rows landed now credit you as a co-author." : ""}\n\n`;
    reviews.push({ s, review: { reason, retries: transient ? retries + 1 : null } });
  }

  for (const { s, body } of closures) {
    log(`#${s.number}: ${options.dryRun ? "would close" : "closing"}`);
    if (options.dryRun) continue;
    try {
      // Close first: a close marker on an open submission then always means it was reopened.
      if (s.kind === "pull") await deps.closePull(s.number);
      else await deps.closeIssue(s.number);
      await deps.postComment(s.number, `${closeMarker(s.key)}\n${body}`);
      summary.closed++;
    } catch (error) {
      summary.errors++;
      log(`#${s.number}: close failed (${message(error)})`);
    }
  }

  for (const { s, review } of reviews) {
    log(`#${s.number}: needs review (${review.reason.split("\n")[0]})${review.retries !== null ? `, retry ${review.retries} of ${MAX_RETRIES} in a day` : ""}`);
    summary.review++;
    if (options.dryRun) continue;
    try {
      if (!hasLabel(s, REVIEW_LABEL)) await deps.addLabel(s.number, REVIEW_LABEL);
      const fix = s.kind === "pull" ? "Push a fix" : "Edit the issue";
      const next = review.retries !== null
        ? `This may be temporary, so it will be checked again automatically within a day (check ${review.retries} of ${MAX_RETRIES}).`
        : `${fix} to run the checks again, or a maintainer will review it.`;
      const lead = review.reason.includes("\n") ? review.reason : `${review.reason}. `;
      const body = `${reviewMarker(s.key, review.retries)}\nThanks for the contribution. This ${noun(s)} cannot be landed automatically yet because ${lead}${next} Listing PRs and Add-a-domain issues that pass the checks in CONTRIBUTING.md are landed automatically.`;
      // One comment per head commit or body version, edited on each retry so its time records the last check.
      const existing = mine.get(s.number)?.find((c) => c.body?.includes(reviewPrefix(s.key)));
      if (existing) await deps.editComment(existing.id, body);
      else await deps.postComment(s.number, body);
    } catch (error) {
      summary.errors++;
      log(`#${s.number}: review flag failed (${message(error)})`);
    }
  }
  return summary;
}

/** The closing comment: one sentence for one row, a list for several. */
function closeBody(s: Submission, outcomes: RowOutcome[], landedNow: boolean): string {
  const noun = s.kind === "pull" ? "PR" : "issue";
  const branch = s.kind === "pull" ? ` Your branch itself is not merged, because the nightly crawl rewrites \`${REGISTRY_PATH}\`.` : "";
  if (outcomes.length === 1) {
    const [only] = outcomes;
    if (landedNow) return `Thanks. ${only.text}, with you credited as a co-author.${branch}`;
    if (!only.duplicate) return `Thanks. ${only.text}, so this ${noun} is closed.`;
    return `Thanks. ${only.text}, so this ${noun} is closed as a duplicate. To upgrade an unclaimed listing, submit it as \`verified\` once \`/.well-known/agent.json\` validates. To correct an existing listing, open an issue.`;
  }
  return [
    `Thanks. Every domain in this ${noun} is now listed:`,
    "",
    ...outcomes.map((o) => `- ${o.text}.`),
    ...(landedNow ? ["", `The rows landed now credit you as a co-author.${branch}`] : []),
    ...(outcomes.some((o) => o.duplicate) ? ["", "To correct an existing listing, open an issue."] : []),
  ].join("\n");
}

/** Live evidence for one accepted row (see the header). */
export async function liveEvidence(entry: DomainEntry, named: string[] = []): Promise<Evidence> {
  const manifest = await crawlDomain(entry.domain);
  if (manifest.success) return { ok: true };
  if (entry.status === "verified") {
    return { ok: false, transient: isTransientFetchError(manifest.error), reason: `the live manifest check failed (${manifest.error}); use \`unclaimed\` until a valid manifest is served` };
  }
  const discovery = await probeX402Discovery(entry.domain, {}, named);
  if (discovery.success) return { ok: true };
  return {
    ok: false,
    transient: Boolean(discovery.transient) || isTransientFetchError(manifest.error),
    reason: `there is no live evidence of an x402 service on the domain itself: no paid resource answered with an x402 challenge (\`${discovery.error}\`), and \`/.well-known/agent.json\` did not validate (\`${manifest.error}\`)`,
  };
}

interface CrawlRunsPage {
  total_count: number;
  workflow_runs: {
    status: string;
    created_at: string;
    run_started_at?: string | null;
    updated_at: string;
  }[];
}

export async function crawlWorkflowActive(readRuns: (path: string) => Promise<CrawlRunsPage>, now: number): Promise<boolean> {
  const path = `/actions/workflows/${CRAWL_WORKFLOW}/runs`;
  const cutoff = now - MAX_WORKFLOW_AGE_MS;
  const queued = await readRuns(`${path}?status=queued&per_page=${CRAWL_RUN_PAGE_SIZE}`);
  if (!Array.isArray(queued.workflow_runs)
    || queued.workflow_runs.length !== queued.total_count
    || queued.workflow_runs.length > CRAWL_RUN_PAGE_SIZE) return true;
  for (const run of queued.workflow_runs) {
    if (run?.status !== "queued") return true;
    // A rerun keeps its old creation time. A fresh start or update still blocks the intake.
    const timestamps = [run.created_at, run.run_started_at, run.updated_at];
    if (!timestamps.every((value) => typeof value === "string" && Date.parse(value) < cutoff)) return true;
  }
  // Check running work last in case a crawl started while the queue was being read.
  const running = await readRuns(`${path}?status=in_progress&per_page=1`);
  return running.total_count !== 0 || !Array.isArray(running.workflow_runs) || running.workflow_runs.length !== 0;
}

function githubDeps(repo: string, token: string, registry: DomainEntry[]): IntakeDeps {
  const api = `https://api.github.com/repos/${repo}`;
  async function gh<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${api}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path}: HTTP ${res.status}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }
  async function listAll<T>(path: string, maxPages: number): Promise<{ items: T[]; truncated: boolean }> {
    const items: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await gh<T[]>(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      items.push(...batch);
      if (batch.length < 100) return { items, truncated: false };
    }
    return { items, truncated: true };
  }
  return {
    repo,
    registry,
    listPulls: () => listAll<PullRequest>("/pulls?state=open&base=main&sort=created&direction=asc", MAX_PR_PAGES),
    // The issues API also lists PRs; runIntake drops them by their `pull_request` field.
    listIssues: () => listAll<Issue>("/issues?state=open&sort=created&direction=asc", MAX_PR_PAGES),
    listFiles: async (pr) => (await listAll<PullRequestFile>(`/pulls/${pr}/files`, 1)).items,
    listComments: (n) => listAll<IssueComment>(`/issues/${n}/comments`, MAX_COMMENT_PAGES),
    postComment: async (n, body) => { await gh(`/issues/${n}/comments`, { method: "POST", body: JSON.stringify({ body }) }); },
    editComment: async (id, body) => { await gh(`/issues/comments/${id}`, { method: "PATCH", body: JSON.stringify({ body }) }); },
    addLabel: async (n, label) => { await gh(`/issues/${n}/labels`, { method: "POST", body: JSON.stringify({ labels: [label] }) }); },
    closePull: async (pr) => { await gh(`/pulls/${pr}`, { method: "PATCH", body: JSON.stringify({ state: "closed" }) }); },
    closeIssue: async (issue) => { await gh(`/issues/${issue}`, { method: "PATCH", body: JSON.stringify({ state: "closed", state_reason: "completed" }) }); },
    crawlRunning: () => crawlWorkflowActive(gh, Date.now()),
    evidence: liveEvidence,
    commit: (text, rows) => githubCommitFilesAtomically([REGISTRY_PATH], text, (remote) => {
      const current = remote.get(REGISTRY_PATH)?.content;
      if (!current) throw new Error("registry missing on main");
      return [{ path: REGISTRY_PATH, content: applyRows(current, rows) }];
    }),
    now: () => Date.now(),
    log: (text) => console.log(`[intake] ${text}`),
  };
}

export async function main(dryRun: boolean): Promise<IntakeSummary> {
  const repo = process.env.GITHUB_REPO || "ArcedeDev/open-402";
  const token = process.env.PR_TOKEN || "";
  const maxListings = Number(process.env.MAX_LISTINGS_PER_RUN || "10");
  if (!Number.isSafeInteger(maxListings) || maxListings < 1 || maxListings > 25) throw new Error("MAX_LISTINGS_PER_RUN must be 1..25");
  if (!dryRun && (!token || !process.env.GITHUB_TOKEN)) throw new Error("PR_TOKEN and GITHUB_TOKEN are required unless --dry-run");
  const registry = parseDomainsTxt(await readFile(new URL(`../${REGISTRY_PATH}`, import.meta.url), "utf8"));
  const started = Date.now();
  const s = await runIntake(githubDeps(repo, token, registry), { dryRun, maxListings });
  const line = `Listing intake${dryRun ? " (dry run)" : ""}: ${s.landed} landed, ${s.closed} closed, ${s.review} need review, ${s.deferred} deferred, ${s.errors} errors, ${s.probes} probes in ${Math.round((Date.now() - started) / 1000)} s.`;
  console.log(`[intake] ${line}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  return s;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--dry-run")) throw new Error("Unknown intake argument");
  try {
    // Only a failed landing turns the run red; per-PR errors are logged and retried next run.
    if ((await main(args.includes("--dry-run"))).commitFailed) process.exitCode = 1;
  } catch (error) {
    console.error(`[intake] FATAL: ${message(error)}`);
    process.exitCode = 1;
  }
}
