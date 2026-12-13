import test from "node:test";
import assert from "node:assert/strict";
import { applyRows, classifyIssue, classifyPullRequest, coAuthorTrailer, isAddDomainForm, patchRows, type Decision, type IntakeRow, type PullRequestFile, type RowDecision } from "./listing-intake.ts";
import { parseDomainsTxt } from "./registry-utils.ts";

const registryText = [
  "# Open 402 Directory — Registry of known domains",
  "# Format: domain | status | source | added_date",
  "# Total domains: 2",
  "# Total endpoints: 3",
  "alpha.dev | verified | self | 2026-03-20",
  "beta.dev | unclaimed | onchain-x402 | 2026-03-21",
].join("\n") + "\n";
const main = parseDomainsTxt(registryText);
const today = "2026-11-27";

function file(patch: string, overrides: Partial<PullRequestFile> = {}): PullRequestFile[] {
  return [{ filename: "registry/domains.txt", status: "modified", patch, ...overrides }];
}
const add = (row: string) => `@@ -5,2 +5,3 @@\n alpha.dev | verified | self | 2026-03-20\n beta.dev | unclaimed | onchain-x402 | 2026-03-21\n+${row}`;

test("patchRows reads added and removed rows and skips headers and comments", () => {
  assert.deepEqual(patchRows("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-# Total domains: 2\n+# Total domains: 3\n-old.dev | unclaimed | self | 2026-01-01\n+new.dev | unclaimed | self | 2026-01-01\n ctx"), {
    added: ["new.dev | unclaimed | self | 2026-01-01"],
    removed: ["old.dev | unclaimed | self | 2026-01-01"],
  });
});

const rows = (decision: Decision): RowDecision[] => {
  assert.equal(decision.kind, "rows", JSON.stringify(decision));
  return (decision as { rows: RowDecision[] }).rows;
};
const one = (decision: Decision): RowDecision => {
  const all = rows(decision);
  assert.equal(all.length, 1);
  return all[0];
};

test("one new well-formed row from a contributor is eligible", () => {
  assert.deepEqual(one(classifyPullRequest(file(add("gamma.dev | unclaimed | submit | 2026-11-27")), main, today)), {
    kind: "eligible", mode: "add", row: { entry: { domain: "gamma.dev", status: "unclaimed", source: "submit", added_date: "2026-11-27" }, prior: null },
  });
});

test("a new row is dated by the PR, not by what the contributor typed", () => {
  const decision = one(classifyPullRequest(file(add("gamma.dev | unclaimed | self | 2030-01-01")), main, "2026-11-20"));
  assert.equal(decision.kind, "eligible");
  assert.equal((decision as { row: IntakeRow }).row.entry.added_date, "2026-11-20");
});

test("a PR that is not only registry rows goes to a maintainer as a whole", () => {
  const twentyOne = Array.from({ length: 21 }, (_, i) => `+d${i}.dev | unclaimed | self | 2026-11-27`).join("\n");
  const cases: [PullRequestFile[], RegExp][] = [
    [[...file(add("gamma.dev | unclaimed | self | 2026-11-27")), { filename: "scripts/crawl.ts", status: "modified", patch: "+x" }], /other than/],
    [file(add("gamma.dev | unclaimed | self | 2026-11-27"), { filename: "README.md" }), /other than/],
    [file(add("gamma.dev | unclaimed | self | 2026-11-27"), { status: "renamed" }), /other than/],
    [file("", { patch: undefined }), /too large/],
    [file("@@ -1 +1 @@\n-# Total domains: 2\n+# Total domains: 3"), /adds no registry row/],
    [file(twentyOne), /more than 20/],
    [file(`${add("gamma.dev | unclaimed | self | 2026-11-27")}\n+gamma.dev | verified | self | 2026-11-27`), /more than once/],
    [file(`-alpha.dev | verified | self | 2026-03-20\n+gamma.dev | unclaimed | self | 2026-11-27`), /different domain/],
    [file(`-beta.dev | unclaimed | onchain-x402 | 2026-03-21\n-alpha.dev | verified | self | 2026-03-20\n+beta.dev | verified | self | 2026-11-27`), /different domain/],
  ];
  for (const [files, reason] of cases) {
    const decision = classifyPullRequest(files, main, today);
    assert.equal(decision.kind, "review", JSON.stringify(files));
    assert.match((decision as { reason: string }).reason, reason);
  }
});

test("a row that cannot land is named on its own", () => {
  const cases: [string, RegExp][] = [
    [add("gamma.dev|unclaimed|self|2026-11-27"), /does not match/],
    [add("Gamma.dev | unclaimed | self | 2026-11-27"), /lowercase public/],
    [add("localhost | unclaimed | self | 2026-11-27"), /lowercase public/],
    [add("api.example.com | unclaimed | self | 2026-11-27"), /lowercase public/],
    [add("10.0.0.1 | unclaimed | self | 2026-11-27"), /lowercase public/],
    [add("gamma.dev | unclaimed | onchain-x402 | 2026-11-27"), /source/],
    [`-alpha.dev | verified | self | 2026-03-20\n+alpha.dev | unclaimed | self | 2026-11-27`, /other than upgrading/],
  ];
  for (const [patch, reason] of cases) {
    const decision = one(classifyPullRequest(file(patch), main, today));
    assert.equal(decision.kind, "review", patch);
    assert.match((decision as { reason: string }).reason, reason);
  }
});

test("several rows in one PR are judged one by one", () => {
  const patch = [
    add("gamma.dev | unclaimed | self | 2026-11-27"),
    "+alpha.dev | verified | self | 2026-03-20",
    "+beta.dev | unclaimed | self | 2026-11-27",
    "+delta.dev|unclaimed|self|2026-11-27",
    "+epsilon.dev | verified | submit | 2026-11-27",
  ].join("\n");
  const decided = rows(classifyPullRequest(file(patch), main, today));
  assert.deepEqual(decided.map((d) => d.kind), ["eligible", "landed", "duplicate", "review", "eligible"]);
  assert.equal((decided[3] as { domain: string }).domain, "delta.dev");
});

test("an upgrade to verified keeps main's source and date, with or without removing the old row", () => {
  for (const patch of [`-beta.dev | unclaimed | onchain-x402 | 2026-03-21\n+beta.dev | verified | self | 2026-11-27`, add("beta.dev | verified | self | 2026-11-27")]) {
    assert.deepEqual(one(classifyPullRequest(file(patch), main, today)), {
      kind: "eligible", mode: "upgrade",
      row: {
        entry: { domain: "beta.dev", status: "verified", source: "onchain-x402", added_date: "2026-03-21" },
        prior: { domain: "beta.dev", status: "unclaimed", source: "onchain-x402", added_date: "2026-03-21" },
      },
    });
  }
});

test("existing rows are matched without regard to case", () => {
  const upper = parseDomainsTxt(registryText.replace("alpha.dev |", "Alpha.dev |"));
  assert.notEqual(one(classifyPullRequest(file(add("alpha.dev | unclaimed | self | 2026-11-27")), upper, today)).kind, "eligible");
});

test("rows already on main are recognised as landed or duplicate", () => {
  const kind = (patch: string, registry = main) => one(classifyPullRequest(file(patch), registry, today)).kind;
  assert.equal(kind(add("alpha.dev | verified | self | 2026-03-20")), "landed");
  assert.equal(kind(add("alpha.dev | unclaimed | submit | 2026-11-27")), "duplicate");
  assert.equal(kind(add("beta.dev | unclaimed | self | 2026-11-27")), "duplicate");
  // After an upgrade lands with main's source kept, a retry of that PR reads as landed, not duplicate.
  const upgraded = parseDomainsTxt(registryText.replace("beta.dev | unclaimed", "beta.dev | verified"));
  assert.equal(kind(add("beta.dev | verified | self | 2026-11-27"), upgraded), "landed");
  // So does the row-replacing form, including when the nightly crawl verified the domain first.
  assert.equal(kind(`-beta.dev | unclaimed | onchain-x402 | 2026-03-21\n+beta.dev | verified | self | 2026-11-27`, upgraded), "landed");
});

/** The Add-a-domain form as GitHub renders it, with the drift seen in real issues. */
const form = (domain: string, status = "verified — Yes, it hosts agent.json", source = "I own / built it (source = self)", gap = "\n\n") =>
  [`### Domain${gap}${domain}`, `### Status${gap}${status}`, `### Payment protocol(s)${gap}x402 (Base/Ethereum, USDC)`,
    `### How did you discover this API?${gap}${source}`, `### Additional context${gap}_No response_`].join(gap);

test("the Add-a-domain form is recognised by its headings, and the report form is not", () => {
  assert.equal(isAddDomainForm(form("gamma.dev")), true);
  assert.equal(isAddDomainForm("### Domain\n\ngamma.dev\n\n### Reason for report\n\nDead"), false);
  assert.equal(isAddDomainForm("Add gamma.dev please"), false);
  assert.equal(isAddDomainForm(null), false);
});

test("an issue's domain is read as people write it", () => {
  const domainOf = (body: string) => (one(classifyIssue(body, main, today)) as { row: IntakeRow }).row.entry;
  // #95: backticks, and prose after the status value.
  assert.deepEqual(domainOf(form("`gamma.dev`", "verified — Yes, it hosts agent.json\n\nIt ships in a deploy that lands next.")),
    { domain: "gamma.dev", status: "verified", source: "self", added_date: today });
  // #89: one newline after each heading, and a "?" where the dash was.
  assert.deepEqual(domainOf(form("gamma.dev", "unclaimed ? No, but it accepts 402 payments", "I own / built it (source = self)", "\n")),
    { domain: "gamma.dev", status: "unclaimed", source: "self", added_date: today });
  assert.equal(domainOf(form("https://Gamma.dev/")).domain, "gamma.dev");
  assert.equal(domainOf(form("gamma.dev", undefined, "Found it online (source = submit)")).source, "submit");
  // The form's on-chain option is still a person's submission.
  assert.equal(domainOf(form("gamma.dev", undefined, "Observed on-chain activity (source = onchain-x402)")).source, "submit");
});

test("an issue may name several domains, each judged on its own", () => {
  const decided = rows(classifyIssue(form("gamma.dev, alpha.dev\ndelta.dev gamma.dev localhost.test"), main, today));
  assert.deepEqual(decided.map((d) => d.kind), ["eligible", "landed", "eligible", "review"]);
});

test("words in the Domain field that are not host names are passed over", () => {
  const domains = (field: string) => rows(classifyIssue(form(field), main, today)).map((d) => (d as { row?: IntakeRow; domain?: string }).row?.entry.domain ?? (d as { domain: string }).domain);
  assert.deepEqual(domains("e.g. gamma.dev"), ["gamma.dev"]);
  assert.deepEqual(domains("ops@gamma.dev delta.dev"), ["delta.dev"]);
  assert.deepEqual(domains("[gamma.dev](https://gamma.dev/docs)"), ["gamma.dev"]);
  assert.deepEqual(domains("https://gamma.dev:8443/x?q=1"), ["gamma.dev"]);
  assert.deepEqual(domains("xn--bcher-kva.example.io"), ["xn--bcher-kva.example.io"]);
  assert.deepEqual(domains("gamma.dev (serves agent.json, built with node.js)"), ["gamma.dev"]);
  assert.deepEqual(domains("tool.sh docs.md"), ["tool.sh", "docs.md"], "real top-level domains that look like file names stay");
});

test("an issue body with Windows line endings reads the same", () => {
  const decided = one(classifyIssue(form("gamma.dev").replace(/\n/g, "\r\n"), main, today));
  assert.deepEqual((decided as { row: IntakeRow }).row.entry, { domain: "gamma.dev", status: "verified", source: "self", added_date: today });
});

test("contributor text echoed in a comment cannot leave its code span", () => {
  for (const row of ["x.`@victim`[ | unclaimed | self | 2026-11-27", "a`[click]`.dev | unclaimed | self | 2026-11-27", "Upper`.Dev | unclaimed | self | 2026-11-27"]) {
    for (const decided of rows(classifyPullRequest(file(add(row)), main, today))) {
      assert.equal(decided.kind, "review", row);
      assert.doesNotMatch((decided as { domain: string }).domain, /[`@\[\]()<>!]/, row);
    }
  }
  // Issue tokens that are not host names are never echoed at all.
  assert.equal(classifyIssue(form("a`@victim`^.b a`[click](https://evil.com)`.b"), main, today).kind, "review");
});

test("a huge word in the Domain field is passed over in linear time", () => {
  const startedAt = performance.now();
  const decided = classifyIssue(form(`${"(".repeat(30_000)}${"a".repeat(30_000)}.dev gamma.dev`), main, today);
  assert.ok(performance.now() - startedAt < 500);
  assert.deepEqual(rows(decided).map((d) => (d as { row: IntakeRow }).row.entry.domain), ["gamma.dev"]);
});

test("an issue the job cannot read goes to a maintainer", () => {
  const cases: [string, RegExp][] = [
    [form("gamma.dev", "maybe"), /Status/],
    [form("gamma.dev", undefined, "A friend told me"), /source/],
    [form("_No response_"), /names no domain/],
    [form(Array.from({ length: 21 }, (_, i) => `d${i}.dev`).join(" ")), /more than 20/],
  ];
  for (const [body, reason] of cases) {
    const decision = classifyIssue(body, main, today);
    assert.equal(decision.kind, "review", body);
    assert.match((decision as { reason: string }).reason, reason);
  }
});

test("issue parsing is linear in the body", () => {
  const huge = form("gamma.dev") + "\n" + "### x\n".repeat(200_000) + "a.".repeat(500_000);
  const startedAt = performance.now();
  classifyIssue(huge, main, today);
  isAddDomainForm(huge);
  assert.ok(performance.now() - startedAt < 1_000);
});

const gamma: IntakeRow = { entry: { domain: "gamma.dev", status: "unclaimed", source: "submit", added_date: "2026-11-27" }, prior: null };
const betaUp: IntakeRow = {
  entry: { domain: "beta.dev", status: "verified", source: "onchain-x402", added_date: "2026-03-21" },
  prior: { domain: "beta.dev", status: "unclaimed", source: "onchain-x402", added_date: "2026-03-21" },
};

test("applyRows adds, upgrades in place and recounts, and changes nothing else", () => {
  const next = applyRows(registryText, [gamma, betaUp]);
  assert.equal(next, [
    "# Open 402 Directory — Registry of known domains",
    "# Format: domain | status | source | added_date",
    "# Total domains: 3",
    "# Total endpoints: 3",
    "alpha.dev | verified | self | 2026-03-20",
    "beta.dev | verified | onchain-x402 | 2026-03-21",
    "gamma.dev | unclaimed | submit | 2026-11-27",
  ].join("\n") + "\n");
  assert.throws(() => applyRows(registryText, [gamma, { ...gamma, entry: { ...gamma.entry, status: "verified" } }]), /[Dd]uplicate/);
  // A retry after a commit that already landed is a no-op.
  assert.equal(applyRows(next, [gamma, betaUp]), next);
});

test("applyRows refuses when main changed under a pending row", () => {
  const moved = registryText.replace("beta.dev | unclaimed | onchain-x402 | 2026-03-21", "beta.dev | verified | self | 2026-11-01");
  assert.throws(() => applyRows(moved, [betaUp]), /Main changed under beta.dev/);
  const crawled = registryText.replace("# Total domains: 2", "# Total domains: 3") + "gamma.dev | unclaimed | onchain-x402 | 2026-11-26\n";
  assert.throws(() => applyRows(crawled, [gamma]), /Main changed under gamma.dev/);
});

test("coAuthorTrailer credits the PR author's GitHub account only", () => {
  assert.equal(coAuthorTrailer("ana-b", 7), "Co-authored-by: ana-b <7+ana-b@users.noreply.github.com>");
  assert.equal(coAuthorTrailer("ana>\nCo-authored-by: x", 7), "");
  assert.equal(coAuthorTrailer("ana", 0), "");
});
