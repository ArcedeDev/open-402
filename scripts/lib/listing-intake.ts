/**
 * Pure rules for the listing intake job (scripts/intake-listings.ts).
 *
 * A submission is a contributor PR or an Add-a-domain issue. A PR qualifies when its whole change
 * is registry rows: added lines in registry/domains.txt and, for an upgrade, the removal of that
 * same domain's existing row. An issue qualifies when its body is the Add-a-domain form. Each row
 * is then judged on its own; rows that cannot land go to a maintainer, the others do not wait for
 * them. The job never checks out or runs contributor code; it reads file lists, patch text and
 * issue bodies from the API.
 */
import { formatDomainLine, parseDomainsTxt, registryChanges, type DomainEntry } from "./registry-utils.ts";
import { isPublicDomain } from "./manifest.ts";

export const REGISTRY_PATH = "registry/domains.txt";
export const CONTRIBUTOR_SOURCES = new Set(["self", "submit"]);
/** Rows one PR or issue may propose. More goes to a maintainer. */
export const MAX_ROWS_PER_SUBMISSION = 20;

export interface PullRequestFile {
  filename: string;
  status: string;
  patch?: string;
}

/** A row to land, and the row it expects to find on main: null for an addition. */
export interface IntakeRow {
  entry: DomainEntry;
  prior: DomainEntry | null;
}

/** What one proposed row is against main. */
export type RowDecision =
  | { kind: "eligible"; row: IntakeRow; mode: "add" | "upgrade" }
  | { kind: "landed"; entry: DomainEntry }
  | { kind: "duplicate"; domain: string; existing: DomainEntry }
  | { kind: "review"; domain: string; reason: string };

/** A whole submission: either a reason it goes to a maintainer as a whole, or one decision per row. */
export type Decision = { kind: "review"; reason: string } | { kind: "rows"; rows: RowDecision[] };

/** Added and removed registry rows in a unified diff, ignoring comment and blank lines. */
export function patchRows(patch: string): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) continue;
    const sign = line[0];
    const body = line.slice(1).trim();
    if ((sign !== "+" && sign !== "-") || !body || body.startsWith("#")) continue;
    (sign === "+" ? added : removed).push(body);
  }
  return { added, removed };
}

function parseRow(row: string): DomainEntry | null {
  try {
    const [entry] = parseDomainsTxt(row);
    return entry && formatDomainLine(entry) === row ? entry : null;
  } catch {
    return null;
  }
}

const same = (a: DomainEntry | null | undefined, b: DomainEntry | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const find = (registry: DomainEntry[], domain: string) => registry.find((candidate) => candidate.domain.toLowerCase() === domain.toLowerCase());

/** Contributor text echoed back in a comment: only characters that cannot break out of a code span. */
const shown = (text: string) => text.replace(/[^A-Za-z0-9.:/_-]/g, "").slice(0, 80) || "(empty)";

/**
 * One proposed row against main. `replaces` says the submission also removed this domain's row
 * (an upgrade written as a replacement). An added row is dated by the submission, whatever date
 * the contributor typed; an upgrade keeps main's source and date and changes only the status.
 */
function classifyEntry(proposed: DomainEntry, replaces: boolean, main: DomainEntry[], submitted: string): RowDecision {
  const domain = proposed.domain;
  if (domain !== domain.toLowerCase() || !isPublicDomain(domain)) {
    return { kind: "review", domain: shown(domain), reason: "the domain is not a lowercase public domain name" };
  }
  if (!CONTRIBUTOR_SOURCES.has(proposed.source)) return { kind: "review", domain, reason: "the source must be `self` or `submit`" };

  const existing = find(main, domain);
  if (replaces && !existing) return { kind: "review", domain, reason: "the row it replaces is no longer on main" };
  if (existing) {
    // Already verified on main (landed by this job, or by the nightly crawl): nothing left to do.
    if (existing.status === "verified" && proposed.status === "verified") return { kind: "landed", entry: existing };
    if (existing.status === "unclaimed" && proposed.status === "verified") {
      return { kind: "eligible", mode: "upgrade", row: { entry: { ...existing, status: "verified" }, prior: existing } };
    }
    if (replaces) return { kind: "review", domain, reason: "it changes an existing listing other than upgrading it to verified" };
    // Landed by this job (or submitted twice), as against a different listing of the same domain.
    return existing.status === proposed.status && existing.source === proposed.source
      ? { kind: "landed", entry: existing }
      : { kind: "duplicate", domain: existing.domain, existing };
  }
  return { kind: "eligible", mode: "add", row: { entry: { ...proposed, added_date: submitted }, prior: null } };
}

/**
 * Classify one PR against the current main registry. `submitted` is the PR's creation date
 * (YYYY-MM-DD, UTC). The PR as a whole goes to a maintainer if it touches anything but registry
 * rows, removes a row it does not replace, or proposes more than MAX_ROWS_PER_SUBMISSION rows;
 * otherwise each added row gets its own decision.
 */
export function classifyPullRequest(files: PullRequestFile[], main: DomainEntry[], submitted: string): Decision {
  if (files.length !== 1 || files[0].filename !== REGISTRY_PATH || files[0].status !== "modified") {
    return { kind: "review", reason: `it changes files other than ${REGISTRY_PATH}` };
  }
  if (typeof files[0].patch !== "string") return { kind: "review", reason: "the patch is too large to read" };
  const { added, removed } = patchRows(files[0].patch);
  if (added.length === 0) return { kind: "review", reason: "it adds no registry row" };
  if (added.length > MAX_ROWS_PER_SUBMISSION) return { kind: "review", reason: `it adds more than ${MAX_ROWS_PER_SUBMISSION} registry rows` };

  const proposed = added.map((row) => ({ row, entry: parseRow(row) }));
  const addedDomains = proposed.map(({ entry }) => entry?.domain.toLowerCase()).filter((d): d is string => Boolean(d));
  if (new Set(addedDomains).size !== addedDomains.length) return { kind: "review", reason: "it lists the same domain more than once" };
  const replaced = new Set<string>();
  for (const row of removed) {
    const domain = parseRow(row)?.domain.toLowerCase();
    if (!domain || !addedDomains.includes(domain) || replaced.has(domain)) return { kind: "review", reason: "it removes a row for a different domain" };
    replaced.add(domain);
  }

  return {
    kind: "rows",
    rows: proposed.map(({ row, entry }) => entry
      ? classifyEntry(entry, replaced.has(entry.domain.toLowerCase()), main, submitted)
      : { kind: "review", domain: shown(row.split("|")[0].trim()), reason: "the added row does not match `domain | status | source | YYYY-MM-DD`" }),
  };
}

const FORM_DOMAIN = "Domain";
const FORM_STATUS = "Status";
const FORM_SOURCE = "How did you discover this API?";
const MAX_ISSUE_BODY = 65_536; // GitHub's own limit on an issue body

/** The `### Heading` sections of an issue-form body, each up to the next heading. Linear in the body. */
function formSections(body: string): Map<string, string> {
  const sections = new Map<string, string>();
  let heading: string | null = null;
  let text: string[] = [];
  const flush = () => { if (heading !== null && !sections.has(heading)) sections.set(heading, text.join("\n").trim()); };
  for (const line of body.slice(0, MAX_ISSUE_BODY).split("\n")) {
    if (line.startsWith("### ")) { flush(); heading = line.slice(4).trim(); text = []; }
    else if (heading !== null) text.push(line);
  }
  flush();
  return sections;
}

/** True when the body is the Add-a-domain form: it alone has these three headings together. */
export function isAddDomainForm(body: string | null | undefined): boolean {
  if (!body) return false;
  const sections = formSections(body);
  return sections.has(FORM_DOMAIN) && sections.has(FORM_STATUS) && sections.has(FORM_SOURCE);
}

/** File extensions that are not top-level domains, so "node.js" or "agent.json" in prose is not a host. */
const FILE_EXTENSIONS = new Set(["json", "js", "mjs", "cjs", "ts", "tsx", "jsx", "txt", "html", "htm", "yml", "yaml", "xml", "pdf", "png", "jpg", "jpeg", "gif", "svg", "csv", "toml", "lock", "env", "log"]);

/** A domain as people paste it: maybe in backticks or brackets, maybe a URL. Null when it is not a host. */
function normaliseDomain(token: string): string | null {
  // No host name is longer than 253 characters; a longer word is not one, and is not worth cleaning.
  if (token.length > 300) return null;
  const bare = token.replace(/^[`'"(<[]+|[`'")>\].,;:]+$/g, "");
  if (!bare.includes(".") || bare.includes("@")) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(bare) ? bare : `https://${bare}`);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    // A real top-level domain, so prose such as "e.g." or a file name such as "agent.json" is not read as a host.
    const tld = host.slice(host.lastIndexOf(".") + 1);
    return /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld) && !FILE_EXTENSIONS.has(tld) ? host : null;
  } catch {
    return null;
  }
}


/**
 * Classify an Add-a-domain issue against main. Status is the first word of the Status field;
 * the source is read from `(source = ...)`, and the form's on-chain option counts as `submit`,
 * since a person submitted it. Every domain in the Domain field gets its own decision.
 */
export function classifyIssue(body: string, main: DomainEntry[], submitted: string): Decision {
  const sections = formSections(body);
  const status = (sections.get(FORM_STATUS) ?? "").match(/^(verified|unclaimed)\b/i)?.[1]?.toLowerCase();
  if (!status) return { kind: "review", reason: "the Status field does not start with `verified` or `unclaimed`" };
  const source = (sections.get(FORM_SOURCE) ?? "").match(/\(source\s*=\s*(self|submit|onchain-x402)\)/i)?.[1]?.toLowerCase();
  if (!source) return { kind: "review", reason: "the discovery field does not name a source" };

  // A Markdown link names its domain in the link text.
  const field = (sections.get(FORM_DOMAIN) ?? "").replace(/\[([^\]\s]{1,253})\]\([^)\s]{0,2048}\)/g, "$1");
  // Words that are not host names (prose, "e.g.", e-mail addresses) are passed over, not judged.
  const domains = [...new Set(field.split(/[\s,;]+/).map(normaliseDomain).filter((d): d is string => d !== null))];
  if (domains.length === 0) return { kind: "review", reason: "the Domain field names no domain" };
  if (domains.length > MAX_ROWS_PER_SUBMISSION) return { kind: "review", reason: `the Domain field names more than ${MAX_ROWS_PER_SUBMISSION} domains` };
  const listed = source === "onchain-x402" ? "submit" : source;
  return { kind: "rows", rows: domains.map((domain) => classifyEntry({ domain, status, source: listed, added_date: submitted }, false, main, submitted)) };
}

/**
 * Apply accepted rows to the newest registry text. A row already on main exactly as intended is
 * skipped, so a retried batch is a no-op. Otherwise main must still hold the row each one expects
 * (nothing, for an addition), or the batch is refused. Upgrades replace their row in place,
 * additions go at the end, and `# Total domains` is recounted. The result must parse, and the only
 * changes against `current` must be exactly the rows not skipped, with no removals.
 */
export function applyRows(current: string, rows: IntakeRow[]): string {
  const onMain = parseDomainsTxt(current);
  const domains = new Set(rows.map(({ entry }) => entry.domain.toLowerCase()));
  if (domains.size !== rows.length) throw new Error("Duplicate domain in one intake batch");
  const pending = rows.filter(({ entry, prior }) => {
    const now = find(onMain, entry.domain);
    if (same(now, entry)) return false;
    if (!same(now, prior)) throw new Error(`Main changed under ${entry.domain}; it will be re-checked next run`);
    return true;
  });
  if (!pending.length) return current;

  const byDomain = new Map(pending.map(({ entry }) => [entry.domain.toLowerCase(), entry]));
  const placed = new Set<string>();
  const lines = current.replace(/\n+$/, "").split("\n").map((line) => {
    if (!line.trim() || line.startsWith("#")) return line;
    const domain = line.split("|")[0].trim().toLowerCase();
    const entry = byDomain.get(domain);
    if (!entry) return line;
    placed.add(domain);
    return formatDomainLine(entry);
  });
  for (const [domain, entry] of byDomain) if (!placed.has(domain)) lines.push(formatDomainLine(entry));
  const total = lines.filter((line) => line.trim() && !line.startsWith("#")).length;
  const content = `${lines.map((line) => (line.startsWith("# Total domains:") ? `# Total domains: ${total}` : line)).join("\n")}\n`;

  const { changed, removed } = registryChanges(onMain, parseDomainsTxt(content));
  const expected = new Set(pending.map(({ entry }) => formatDomainLine(entry)));
  if (removed.length || changed.length !== pending.length || changed.some((entry) => !expected.has(formatDomainLine(entry)))) {
    throw new Error("Intake batch changed more than its own rows");
  }
  return content;
}

/** Credit the authenticated PR opener, by GitHub's noreply address; commit metadata is not trusted. */
export function coAuthorTrailer(login: string, id: number): string {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login) || !Number.isSafeInteger(id) || id < 1) return "";
  return `Co-authored-by: ${login} <${id}+${login}@users.noreply.github.com>`;
}
