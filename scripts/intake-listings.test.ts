import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MAX_PROBES_PER_AUTHOR, MAX_RETRIES, RETRY_AFTER_MS, RUN_BUDGET_MS, crawlWorkflowActive, runIntake, type Evidence, type IntakeDeps, type Issue, type IssueComment, type PullRequest } from "./intake-listings.ts";
import { parseDomainsTxt } from "./lib/registry-utils.ts";
import type { PullRequestFile } from "./lib/listing-intake.ts";

const registry = parseDomainsTxt([
  "# Total domains: 1",
  "alpha.dev | verified | self | 2026-03-20",
].join("\n") + "\n");
const NOW = Date.parse("2026-11-27T12:00:00Z");
const BOT = { login: "github-actions[bot]", type: "Bot" };

function pr(number: number, domain: string, author = number, extra: Partial<PullRequest> = {}): PullRequest & { domain: string } {
  return {
    number, domain, draft: false, created_at: "2026-11-20T10:00:00Z",
    user: { login: `user${author}`, id: author, type: "User" },
    head: { sha: `sha${number}`, repo: { full_name: `user${author}/open-402` } },
    base: { ref: "main" }, labels: [], ...extra,
  };
}

function world(pulls: (PullRequest & { domain: string })[], options: {
  comments?: Record<number, IssueComment[]>;
  truncated?: number[];
  evidence?: (domain: string) => Evidence;
  commit?: () => Promise<boolean>;
  crawlRunning?: boolean;
  issues?: Issue[];
} = {}) {
  const effects: string[] = [];
  const probed: string[] = [];
  const committed: string[][] = [];
  const deps: IntakeDeps = {
    repo: "ArcedeDev/open-402",
    registry,
    listPulls: async () => ({ items: pulls, truncated: false }),
    listIssues: async () => ({ items: options.issues ?? [], truncated: false }),
    listFiles: async (n) => {
      // A PR's `domain` may name several, separated by spaces: one added row each.
      const added = pulls.find((p) => p.number === n)!.domain.split(" ").map((d) => `+${d} | unclaimed | self | 2026-11-20`).join("\n");
      return [{ filename: "registry/domains.txt", status: "modified", patch: `@@ -1 +1,2 @@\n alpha.dev | verified | self | 2026-03-20\n${added}` }] as PullRequestFile[];
    },
    listComments: async (n) => ({ items: options.comments?.[n] ?? [], truncated: options.truncated?.includes(n) ?? false }),
    postComment: async (n, body) => { effects.push(`comment #${n} ${body.split("\n")[0]}`); },
    editComment: async (id, body) => { effects.push(`edit ${id} ${body.split("\n")[0]}`); },
    addLabel: async (n, label) => { effects.push(`label #${n} ${label}`); },
    closePull: async (n) => { effects.push(`close #${n}`); },
    closeIssue: async (n) => { effects.push(`close issue #${n}`); },
    crawlRunning: async () => options.crawlRunning ?? false,
    evidence: async (entry) => { probed.push(entry.domain); return options.evidence?.(entry.domain) ?? { ok: true }; },
    commit: async (_text, rows) => { committed.push(rows.map((r) => r.entry.domain)); return options.commit ? options.commit() : true; },
    now: () => NOW,
    log: () => {},
  };
  return { deps, effects, probed, committed };
}

const run = (deps: IntakeDeps, dryRun = false) => runIntake(deps, { dryRun, maxListings: 10 });

test("an eligible listing lands first, then its PR is closed with a marked comment", async () => {
  const w = world([pr(1, "gamma.dev")]);
  const s = await run(w.deps);
  assert.deepEqual(w.committed, [["gamma.dev"]]);
  assert.deepEqual(w.effects, ["close #1", "comment #1 <!-- open402-intake:closed:sha1 -->"]);
  assert.equal(s.landed, 1);
});

test("a dry run probes and decides but writes nothing", async () => {
  const w = world([pr(1, "gamma.dev"), pr(2, "alpha.dev")]);
  await run(w.deps, true);
  assert.deepEqual(w.probed, ["gamma.dev"]);
  assert.deepEqual(w.committed, []);
  assert.deepEqual(w.effects, []);
});

test("when the commit fails nothing accepted is closed, but other PRs are still handled", async () => {
  const w = world([pr(1, "gamma.dev"), pr(2, "alpha.dev"), pr(3, "delta.dev")], {
    evidence: (d) => (d === "delta.dev" ? { ok: false, transient: false, reason: "no evidence" } : { ok: true }),
    commit: async () => { throw new Error("Main changed under gamma.dev"); },
  });
  const s = await run(w.deps);
  assert.equal(s.commitFailed, true);
  assert.ok(!w.effects.includes("close #1"));
  assert.ok(w.effects.includes("close #2"), "already-listed PR still closed");
  assert.ok(w.effects.includes("label #3 needs-review"), "review still flagged");
});

test("nothing lands while the nightly crawl is running", async () => {
  const w = world([pr(1, "gamma.dev")], { crawlRunning: true });
  const s = await run(w.deps);
  assert.deepEqual(w.committed, []);
  assert.deepEqual(w.effects, []);
  assert.equal(s.deferred, 1);
});

const staleCrawl = {
  id: 36387330974, status: "queued", created_at: "2026-09-28T06:36:39Z",
  run_started_at: "2026-09-28T06:36:39Z", updated_at: "2026-09-28T06:36:39Z",
};
const noCrawls = { total_count: 0, workflow_runs: [] };

test("the expired queued crawl does not prevent intake but an in-progress crawl always does", async () => {
  const queued = { total_count: 1, workflow_runs: [staleCrawl] };
  const requests: string[] = [];
  assert.equal(await crawlWorkflowActive(async (path) => {
    requests.push(path);
    return path.includes("status=queued") ? queued : noCrawls;
  }, NOW), false);
  assert.deepEqual(requests, [
    "/actions/workflows/nightly-crawl.yml/runs?status=queued&per_page=100",
    "/actions/workflows/nightly-crawl.yml/runs?status=in_progress&per_page=1",
  ]);
  assert.equal(await crawlWorkflowActive(async (path) => path.includes("status=queued") ? queued : {
    total_count: 1, workflow_runs: [{ ...staleCrawl, status: "in_progress" }],
  }, NOW), true);
});

test("a current queue entry, recent rerun or unreadable age still defers intake", async () => {
  const recent = new Date(NOW).toISOString();
  for (const run of [
    { ...staleCrawl, created_at: recent, run_started_at: recent, updated_at: recent },
    { ...staleCrawl, run_started_at: recent },
    { ...staleCrawl, updated_at: recent },
    { ...staleCrawl, run_started_at: null },
    { ...staleCrawl, updated_at: "unknown" },
  ]) {
    assert.equal(await crawlWorkflowActive(async () => ({ total_count: 1, workflow_runs: [run] }), NOW), true);
  }
});

test("defers when the queue is incomplete or beyond a single page", async () => {
  const partial = { total_count: 1, workflow_runs: [] };
  const oversized = { total_count: 101, workflow_runs: Array(100).fill(staleCrawl) };
  for (const result of [partial, oversized]) {
    assert.equal(await crawlWorkflowActive(async () => result, NOW), true);
  }
});

test("a final review marker for the current head skips the PR; a new push re-checks it", async () => {
  const marker = (sha: string): IssueComment[] => [{ id: 9, body: `<!-- open402-intake:review:v2:${sha}:final -->\nx`, updated_at: "2026-11-26T00:00:00Z", user: BOT }];
  const same = world([pr(1, "gamma.dev")], { comments: { 1: marker("sha1") } });
  await run(same.deps);
  assert.deepEqual(same.probed, []);
  const pushed = world([pr(1, "gamma.dev")], { comments: { 1: marker("old") } });
  await run(pushed.deps);
  assert.deepEqual(pushed.probed, ["gamma.dev"]);
});

test("only this job's own comments count as markers", async () => {
  const forged: IssueComment[] = [
    { id: 1, body: "<!-- open402-intake:review:v2:sha1:final -->", updated_at: "2026-11-26T00:00:00Z", user: { login: "mallory", type: "User" } },
    { id: 2, body: "<!-- open402-intake:closed:sha1 -->", updated_at: "2026-11-26T00:00:00Z", user: { login: "mallory", type: "User" } },
  ];
  const w = world([pr(1, "gamma.dev")], { comments: { 1: forged } });
  await run(w.deps);
  assert.deepEqual(w.committed, [["gamma.dev"]]);
});

test("a temporary failure is retried after a day, editing the same comment instead of adding one", async () => {
  const temporary = (): Evidence => ({ ok: false, transient: true, reason: "the host timed out" });
  const first = world([pr(1, "gamma.dev")], { evidence: temporary });
  await run(first.deps);
  assert.deepEqual(first.effects, ["label #1 needs-review", "comment #1 <!-- open402-intake:review:v2:sha1:retry:1 -->"]);

  const recent = new Date(NOW - RETRY_AFTER_MS / 2).toISOString();
  const old = new Date(NOW - RETRY_AFTER_MS - 1).toISOString();
  const comment = (at: string): IssueComment[] => [{ id: 7, body: "<!-- open402-intake:review:v2:sha1:retry:1 -->\nx", updated_at: at, user: BOT }];
  const labelled = { labels: [{ name: "needs-review" }] };
  const soon = world([pr(1, "gamma.dev", 1, labelled)], { evidence: temporary, comments: { 1: comment(recent) } });
  await run(soon.deps);
  assert.deepEqual(soon.probed, []);
  const later = world([pr(1, "gamma.dev", 1, labelled)], { evidence: temporary, comments: { 1: comment(old) } });
  await run(later.deps);
  assert.deepEqual(later.probed, ["gamma.dev"]);
  assert.deepEqual(later.effects, ["edit 7 <!-- open402-intake:review:v2:sha1:retry:2 -->"]);
  const healed = world([pr(1, "gamma.dev", 1, labelled)], { comments: { 1: comment(old) } });
  await run(healed.deps);
  assert.deepEqual(healed.committed, [["gamma.dev"]]);
});

test("one author cannot spend more than their share of probes, and fresh PRs go first", async () => {
  const checked = (n: number): IssueComment[] => [{ id: n, body: `<!-- open402-intake:review:v2:old${n}:final -->`, updated_at: "2026-11-27T09:00:00Z", user: BOT }];
  const spam = [1, 2, 3, 4, 5].map((n) => pr(n, `spam${n}.dev`, 666));
  const comments = Object.fromEntries(spam.map((p) => [p.number, checked(p.number)]));
  const w = world([...spam, pr(9, "fresh.dev", 7)], { comments, evidence: () => ({ ok: false, transient: false, reason: "no" }) });
  await run(w.deps);
  assert.equal(w.probed[0], "fresh.dev", "never-checked PR first");
  assert.equal(w.probed.filter((d) => d.startsWith("spam")).length, MAX_PROBES_PER_AUTHOR);
});

test("a PR reopened after the job closed it goes to a maintainer instead of being closed again", async () => {
  const closed: IssueComment[] = [{ id: 3, body: "<!-- open402-intake:closed:sha1 -->\nThanks.", updated_at: "2026-11-26T00:00:00Z", user: BOT }];
  const w = world([pr(1, "alpha.dev")], { comments: { 1: closed } });
  await run(w.deps);
  assert.deepEqual(w.effects, ["label #1 needs-review", "comment #1 <!-- open402-intake:review:v2:sha1:final -->"]);
});

test("two open PRs for one new domain land once; the other is re-checked later and closed", async () => {
  const w = world([pr(1, "gamma.dev"), pr(2, "gamma.dev")]);
  await run(w.deps);
  assert.deepEqual(w.committed, [["gamma.dev"]]);
  assert.ok(w.effects.includes("comment #2 <!-- open402-intake:review:v2:sha2:retry:1 -->"));
});

test("drafts, bots, held PRs and branches of the repo itself are ignored", async () => {
  const w = world([
    pr(1, "a1.dev", 1, { draft: true }),
    pr(2, "a2.dev", 2, { user: { login: "dependabot[bot]", id: 2, type: "Bot" } }),
    pr(3, "a3.dev", 3, { labels: [{ name: "hold" }] }),
    pr(4, "a4.dev", 4, { head: { sha: "s", repo: { full_name: "ArcedeDev/open-402" } } }),
    pr(5, "a5.dev", 5, { head: { sha: "s", repo: null } }),
  ]);
  await run(w.deps);
  assert.deepEqual(w.probed, []);
  assert.deepEqual(w.effects, []);
});

test("temporary failures stop being retried after the last allowed retry", async () => {
  const old = new Date(NOW - RETRY_AFTER_MS - 1).toISOString();
  const comments = { 1: [{ id: 7, body: `<!-- open402-intake:review:v2:sha1:retry:${MAX_RETRIES} -->\nx`, updated_at: old, user: BOT }] };
  const w = world([pr(1, "gamma.dev", 1, { labels: [{ name: "needs-review" }] })], { comments, evidence: () => ({ ok: false, transient: true, reason: "dns" }) });
  await run(w.deps);
  assert.deepEqual(w.effects, ["edit 7 <!-- open402-intake:review:v2:sha1:final -->"]);
});

test("a PR with too many comments to read them all is left alone", async () => {
  const w = world([pr(1, "gamma.dev")], { truncated: [1] });
  const s = await run(w.deps);
  assert.deepEqual(w.probed, []);
  assert.deepEqual(w.effects, ["label #1 needs-review"]);
  assert.equal(s.deferred, 1);
});

/** An Add-a-domain issue as the form renders it. */
function issue(number: number, domains: string, author = number, extra: Partial<Issue> = {}): Issue {
  return {
    number, created_at: "2026-11-21T10:00:00Z",
    user: { login: `user${author}`, id: author, type: "User" }, labels: [],
    body: `### Domain\n\n${domains}\n\n### Status\n\nunclaimed — No, but it accepts 402 payments\n\n### How did you discover this API?\n\nI own / built it (source = self)`,
    ...extra,
  };
}

test("a PR with several rows lands each row that passes and names the one that does not", async () => {
  const w = world([pr(1, "gamma.dev delta.dev alpha.dev")], {
    evidence: (d) => (d === "delta.dev" ? { ok: false, transient: false, reason: "no live 402" } : { ok: true }),
  });
  const comments: string[] = [];
  const post = w.deps.postComment;
  w.deps.postComment = async (n, body) => { comments.push(body); await post(n, body); };
  const s = await run(w.deps);
  assert.deepEqual(w.committed, [["gamma.dev"]]);
  assert.equal(s.landed, 1);
  assert.ok(!w.effects.includes("close #1"), "stays open while a row cannot land");
  assert.ok(w.effects.includes("label #1 needs-review"));
  assert.match(comments[0], /review:v2:sha1:final/);
  assert.match(comments[0], /`gamma\.dev` passed the registry and live checks and is now on main/);
  assert.match(comments[0], /`delta\.dev` cannot be landed yet because no live 402/);
  assert.match(comments[0], /`alpha\.dev` is already listed/);
});

test("a PR whose rows all land is closed with one list", async () => {
  const w = world([pr(1, "gamma.dev delta.dev")]);
  const comments: string[] = [];
  w.deps.postComment = async (_n, body) => { comments.push(body); };
  await run(w.deps);
  assert.deepEqual(w.committed, [["gamma.dev", "delta.dev"]]);
  assert.ok(w.effects.includes("close #1"));
  assert.match(comments[0], /closed:sha1/);
  assert.match(comments[0], /Every domain in this PR is now listed/);
});

test("an author's first submission is checked whole, and their next one waits whole for the next run", async () => {
  const domains = Array.from({ length: MAX_PROBES_PER_AUTHOR + 1 }, (_, i) => `d${i}.dev`);
  const w = world([pr(1, domains.join(" "), 5), pr(2, "later.dev", 5)]);
  const s = await run(w.deps);
  assert.deepEqual(w.committed, [domains]);
  assert.ok(w.effects.includes("close #1"));
  assert.ok(!w.effects.some((e) => e.includes("#2")), "the second PR waits without a comment");
  assert.equal(s.deferred, 1);
});

test("a submission with rows that cannot land lands the rest at once and is told about the others once", async () => {
  // Review finding: failing rows ahead of deferred ones used to be re-probed every run, forever, in silence.
  const w = world([], {
    issues: [issue(7, "bad1.dev bad2.dev good.dev")],
    evidence: (d) => (d.startsWith("bad") ? { ok: false, transient: false, reason: "no live 402" } : { ok: true }),
  });
  const bodies: string[] = [];
  w.deps.postComment = async (_n, body) => { bodies.push(body); };
  await run(w.deps);
  assert.deepEqual(w.committed, [["good.dev"]]);
  assert.match(bodies[0], /:final -->/);
  assert.match(bodies[0], /`bad1\.dev` cannot be landed yet/);
  assert.match(bodies[0], /`bad2\.dev` cannot be landed yet/);
  assert.match(bodies[0], /`good\.dev` passed the registry and live checks and is now on main/);
  const key = (bodies[0].match(/review:v2:(body-[0-9a-f]{16}):final/) ?? [])[1];
  const again = world([], {
    issues: [issue(7, "bad1.dev bad2.dev good.dev")],
    comments: { 7: [{ id: 1, body: `<!-- open402-intake:review:v2:${key}:final -->`, updated_at: "2026-11-26T00:00:00Z", user: BOT }] },
  });
  await run(again.deps);
  assert.deepEqual(again.probed, [], "told once; waits for an edit or a maintainer");
});

test("a row this submission landed as unclaimed counts as listed when the submission is checked again", async () => {
  // Review finding: the fallback's own row used to read as a failed upgrade on every later run.
  const verifiedBody = issue(7, "x.dev y.dev").body!.replace("unclaimed — No, but it accepts 402 payments", "verified — Yes, it hosts agent.json");
  const w = world([], { issues: [issue(7, "x.dev y.dev", 7, { body: verifiedBody })] });
  w.deps.registry = [...w.deps.registry, { domain: "x.dev", status: "unclaimed", source: "self", added_date: "2026-11-21" }];
  w.deps.evidence = async (entry) => (entry.status === "verified" ? { ok: false, transient: false, reason: "manifest failed" } : { ok: true });
  const bodies: string[] = [];
  w.deps.postComment = async (_n, body) => { bodies.push(body); };
  await run(w.deps);
  assert.deepEqual(w.committed, [["y.dev"]]);
  assert.ok(w.effects.includes("close issue #7"));
  assert.match(bodies[0], /`x\.dev` is listed as `unclaimed`/);
  assert.match(bodies[0], /`y\.dev` takes 402 payments and is now on main as `unclaimed`/);
});

test("a manifest check that may be temporary is retried as verified, not downgraded", async () => {
  const verifiedBody = issue(7, "gamma.dev").body!.replace("unclaimed — No, but it accepts 402 payments", "verified — Yes, it hosts agent.json");
  const w = world([], { issues: [issue(7, "gamma.dev", 7, { body: verifiedBody })] });
  const calls: string[] = [];
  w.deps.evidence = async (entry) => { calls.push(entry.status); return { ok: false, transient: true, reason: "timeout" }; };
  const bodies: string[] = [];
  w.deps.postComment = async (_n, body) => { bodies.push(body); };
  await run(w.deps);
  assert.deepEqual(calls, ["verified"]);
  assert.match(bodies[0], /:retry:1 -->/);
});

test("an Add-a-domain issue lands and is closed with a marked comment", async () => {
  const w = world([], { issues: [issue(7, "`gamma.dev`")] });
  const s = await run(w.deps);
  assert.deepEqual(w.committed, [["gamma.dev"]]);
  assert.equal(s.landed, 1);
  assert.equal(w.effects[0], "close issue #7");
  assert.match(w.effects[1], /^comment #7 <!-- open402-intake:closed:body-[0-9a-f]{16} -->$/);
});

test("a verified request without a valid manifest lands as unclaimed if the domain takes 402 payments", async () => {
  const body = issue(7, "gamma.dev").body!.replace("unclaimed — No, but it accepts 402 payments", "verified — Yes, it hosts agent.json");
  const w = world([], {
    issues: [issue(7, "gamma.dev", 7, { body })],
    evidence: () => ({ ok: true }),
  });
  w.deps.evidence = async (entry) => (entry.status === "verified" ? { ok: false, transient: false, reason: "manifest failed" } : { ok: true });
  const rows: string[] = [];
  w.deps.commit = async (_text, landed) => { rows.push(...landed.map((r) => `${r.entry.domain} ${r.entry.status}`)); return true; };
  await run(w.deps);
  assert.deepEqual(rows, ["gamma.dev unclaimed"]);
});

test("issues that are PRs, other issues, bots and held issues are ignored", async () => {
  const w = world([], {
    issues: [
      issue(1, "a1.dev", 1, { pull_request: {} }),
      issue(2, "a2.dev", 2, { body: "Please add a2.dev" }),
      issue(3, "a3.dev", 3, { user: { login: "bot", id: 3, type: "Bot" } }),
      issue(4, "a4.dev", 4, { labels: [{ name: "hold" }] }),
      issue(5, "a5.dev"),
    ],
  });
  await run(w.deps);
  assert.deepEqual(w.probed, ["a5.dev"]);
});

test("an issue told it cannot land is checked again once its body is edited", async () => {
  const told = (key: string): IssueComment => ({ id: 9, body: `<!-- open402-intake:review:v2:${key}:final -->`, updated_at: "2026-11-26T00:00:00Z", user: BOT });
  // First run: the domain has no evidence, so the issue gets a final review marker.
  const first = world([], { issues: [issue(7, "gamma.dev")], evidence: () => ({ ok: false, transient: false, reason: "no live 402" }) });
  const bodies: string[] = [];
  first.deps.postComment = async (_n, body) => { bodies.push(body); };
  await run(first.deps);
  const key = /review:v2:(body-[0-9a-f]{16}):final/.exec(bodies[0])![1];
  // Unchanged body: skipped. Edited body: probed again.
  const same = world([], { issues: [issue(7, "gamma.dev")], comments: { 7: [told(key)] } });
  await run(same.deps);
  assert.deepEqual(same.probed, []);
  const edited = world([], { issues: [issue(7, "gamma.dev ")], comments: { 7: [told(key)] } });
  await run(edited.deps);
  assert.deepEqual(edited.probed, ["gamma.dev"]);
});

test("one author's PR and issue share the per-author probe budget", async () => {
  const w = world([pr(1, "gamma.dev delta.dev", 5)], { issues: [issue(2, "epsilon.dev", 5)] });
  await run(w.deps);
  assert.equal(w.probed.length, MAX_PROBES_PER_AUTHOR);
});

test("a failure to list issues does not stop PRs", async () => {
  const w = world([pr(1, "gamma.dev")]);
  w.deps.listIssues = async () => { throw new Error("HTTP 502"); };
  const s = await run(w.deps);
  assert.deepEqual(w.committed, [["gamma.dev"]]);
  assert.equal(s.errors, 1);
});

test("an error while judging a submission leaves it open for the next run", async () => {
  // Stress finding: a throwing evidence check used to close the submission as if every row were listed.
  const w = world([pr(1, "gamma.dev")], { issues: [issue(7, "delta.dev")] });
  w.deps.evidence = async () => { throw new Error("socket hang up"); };
  const s = await run(w.deps);
  assert.deepEqual(w.committed, []);
  assert.deepEqual(w.effects, []);
  assert.equal(s.errors, 2);
});

test("slow domains cannot push a run past its time budget: unchecked rows are retried later", async () => {
  // Round-2 finding: the budget was checked only when a submission was admitted, so 20 slow rows overran the job.
  const domains = Array.from({ length: 20 }, (_, i) => `t${i}.dev`);
  const w = world([], { issues: [issue(7, domains.join(" "))] });
  let clock = NOW;
  w.deps.now = () => clock;
  w.deps.evidence = async (entry) => { w.probed.push(entry.domain); clock += 64_000; return { ok: false, transient: true, reason: "timeout" }; };
  const bodies: string[] = [];
  w.deps.postComment = async (_n, body) => { bodies.push(body); };
  await run(w.deps);
  assert.ok((w.probed.length - 1) * 64_000 <= RUN_BUDGET_MS, `probed ${w.probed.length}`);
  assert.ok(w.probed.length < domains.length);
  assert.match(bodies[0], /:retry:1 -->/);
  assert.match(bodies[0], /has not been checked yet/);
});

test("unchecked rows earn a retry even beside a row that failed for good", async () => {
  const w = world([], { issues: [issue(7, "dead.dev t1.dev t2.dev")] });
  let clock = NOW;
  w.deps.now = () => clock;
  w.deps.evidence = async () => { clock += RUN_BUDGET_MS + 1; return { ok: false, transient: false, reason: "no live 402" }; };
  const bodies: string[] = [];
  w.deps.postComment = async (_n, body) => { bodies.push(body); };
  await run(w.deps);
  assert.match(bodies[0], /:retry:1 -->/);
});

test("rows of a submission dropped after an error do not block another submission", async () => {
  const w = world([], { issues: [issue(60, "good.dev boom.dev"), issue(61, "good.dev")] });
  w.deps.evidence = async (entry) => { if (entry.domain === "boom.dev") throw new Error("socket hang up"); return { ok: true }; };
  await run(w.deps);
  assert.deepEqual(w.committed, [["good.dev"]]);
  assert.ok(w.effects.includes("close issue #61"));
});

test("the paid routes an issue names reach the live check, and a review by older checks does not block it", async () => {
  const form = issue(7, "gamma.dev");
  form.body += "\n\n### Additional context\n\nPaid route: https://gamma.dev/audit - 0.01 USDC. Also https://other.dev/x";
  const key = `body-${createHash("sha256").update(form.body!).digest("hex").slice(0, 16)}`;
  const told = (marker: string): IssueComment => ({ id: 9, body: marker, updated_at: "2026-11-26T00:00:00Z", user: BOT });
  const named: string[][] = [];
  const world7 = (marker: string) => {
    const w = world([], { issues: [form], comments: { 7: [told(marker)] } });
    w.deps.evidence = async (_entry, paths) => { named.push(paths); return { ok: true }; };
    return w;
  };
  assert.equal((await run(world7(`<!-- open402-intake:review:v2:${key}:final -->`).deps)).landed, 0);
  assert.deepEqual(named, []);
  assert.equal((await run(world7(`<!-- open402-intake:review:${key}:final -->`).deps)).landed, 1);
  assert.deepEqual(named, [["/audit"]]);
});
