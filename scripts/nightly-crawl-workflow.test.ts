import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// dns.lookup runs on libuv's thread pool. With fewer threads than crawl workers, a run of slow
// lookups holds every worker until its deadline and records healthy hosts as timeouts.
test("the crawl gives every worker its own DNS thread", async () => {
  const workflow = await readFile(new URL("../.github/workflows/nightly-crawl.yml", import.meta.url), "utf8");
  const setting = (name: string) => Number(workflow.match(new RegExp(`^ +${name}: '(\\d+)'$`, "m"))?.[1]);
  assert.ok(setting("CONCURRENCY") >= 1);
  assert.ok(setting("UV_THREADPOOL_SIZE") >= setting("CONCURRENCY"));
});
