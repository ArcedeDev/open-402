import test from "node:test";
import assert from "node:assert/strict";

import {
  addressKey,
  buildLegacyClaimsFromEntry,
  buildManifestClaims,
  buildVerificationStats,
  buildWatcherClaims,
  materializeEntryVerification,
  mergeClaims,
  seedAddressVerifications,
  type AddressVerificationRecord,
  type Claim,
} from "./verification-model.ts";

test("buildManifestClaims prefers x402/base/USDC and marks valid claims pending", () => {
  const claims = buildManifestClaims({
    payout_address: "0x1111111111111111111111111111111111111111",
    payments: {
      x402: {
        networks: [{ network: "base", asset: "USDC" }],
      },
      l402: {
        lightning_address: "alice@example.com",
      },
    },
  }, "2026-03-20", "2026-03-25T00:00:00.000Z");

  assert.equal(claims.length, 1);
  assert.equal(claims[0].protocol, "x402");
  assert.equal(claims[0].network, "base");
  assert.equal(claims[0].asset, "USDC");
  assert.equal(claims[0].verification_state, "pending");
});

test("buildManifestClaims takes the listed network the payout address belongs to", () => {
  const nano = "nano_3m8cz87zwxb1y16ob4bzp1eyek78qaig8ktohk7d45b18sh6u9exbowbnekr";
  const evm = "0x1111111111111111111111111111111111111111";
  const base = { network: "base", asset: "USDC" };
  const xno = { network: "nano:mainnet", asset: "XNO" };
  const claim = (payout_address: string, networks: Array<Record<string, string>>) =>
    buildManifestClaims({ payout_address, payments: { x402: { networks } } }, "2026-03-20", "2026-03-25T00:00:00.000Z")[0];

  // A Nano payout listed after base/USDC is a Nano claim, not an invalid Base one.
  for (const networks of [[base, xno], [xno, base]]) {
    const nanoClaim = claim(nano, networks);
    assert.deepEqual([nanoClaim.network, nanoClaim.asset, nanoClaim.verification_state], ["nano:mainnet", "XNO", "pending"]);
    const evmClaim = claim(evm, networks);
    assert.deepEqual([evmClaim.network, evmClaim.asset, evmClaim.verification_state], ["base", "USDC", "pending"]);
  }

  // An address no listed network accepts is still the first verifiable network, marked invalid.
  const typo = claim("0x1234", [base, xno]);
  assert.deepEqual([typo.network, typo.verification_state], ["base", "invalid"]);
});

test("flat network and asset fields count when a payment config has no networks list", () => {
  const claim = (payments: Record<string, unknown>) =>
    buildManifestClaims({ payout_address: "0x1111111111111111111111111111111111111111", payments }, "2026-03-20", "2026-03-25T00:00:00.000Z")[0];
  const flat = claim({ x402: { supported: true, network: "base", asset: "USDC" } });
  assert.deepEqual([flat.network, flat.asset, flat.verification_state, flat.source_detail], ["base", "USDC", "pending", "manifest.payments.x402"]);
  // A networks list wins over the flat fields, as the schema says.
  const both = claim({ x402: { supported: true, network: "solana", asset: "SOL", networks: [{ network: "base", asset: "USDC" }] } });
  assert.deepEqual([both.network, both.source_detail], ["base", "manifest.payments.x402.networks"]);
  assert.equal(claim({ x402: { supported: true } }).network, "unknown");
});

test("buildWatcherClaims creates observed claims per address and ignores empties", () => {
  const claims = buildWatcherClaims("alpha.example", [
    {
      protocol: "mpp",
      resourceUrl: "https://alpha.example/api",
      domain: "alpha.example",
      sellerAddress: "acct_123",
      amount: "1",
      asset: "USD",
      network: "stripe",
      timestamp: "2026-03-25T00:00:00.000Z",
    },
    {
      protocol: "mpp",
      resourceUrl: "https://alpha.example/api",
      domain: "alpha.example",
      sellerAddress: "",
      amount: "1",
      asset: "USD",
      network: "stripe",
      timestamp: "2026-03-25T00:00:00.000Z",
    },
  ], "2026-03-20", "2026-03-25T00:00:00.000Z");

  assert.equal(claims.length, 1);
  assert.equal(claims[0].claim_source, "watcher");
  assert.equal(claims[0].verification_state, "unsupported");
  assert.equal(claims[0].verification_method, "watcher_observation");
});

test("materializeEntryVerification prefers authoritative verified claims", () => {
  const manifestClaim: Claim = {
    protocol: "x402",
    network: "base",
    asset: "USDC",
    address: "0x1111111111111111111111111111111111111111",
    claim_source: "manifest",
    source_detail: "manifest.payments.x402.networks",
    confidence: "authoritative",
    first_seen: "2026-03-20",
    last_seen: "2026-03-25T00:00:00.000Z",
    verification_state: "pending",
    verification_method: null,
    evidence: null,
  };
  const watcherClaim: Claim = {
    ...manifestClaim,
    claim_source: "watcher",
    confidence: "observed",
    source_detail: "watcher:x402",
    address: "0x2222222222222222222222222222222222222222",
  };

  const addressVerifications = new Map<string, AddressVerificationRecord>([
    [addressKey(manifestClaim), {
      protocol: manifestClaim.protocol,
      network: manifestClaim.network,
      asset: manifestClaim.asset,
      address: manifestClaim.address,
      verification_state: "verified",
      verification_method: "base_usdc_transfer_scan",
      tx_count: 5,
      volume_usd: 2.5,
      first_tx: "2026-03-21T00:00:00.000Z",
      last_tx: "2026-03-24T00:00:00.000Z",
      last_tx_hash: "0xabc",
      first_verified_at: "2026-03-24T00:00:00.000Z",
      last_verified_at: "2026-03-25T00:00:00.000Z",
      last_scanned_block: 123,
    }],
  ]);

  const materialized = materializeEntryVerification(
    [watcherClaim, manifestClaim],
    addressVerifications,
    new Map([[addressKey(manifestClaim), 2]])
  );

  assert.equal(materialized.verification.domain_state, "authoritative_verified");
  assert.equal(materialized.verification.canonical_claim_index, 0);
  assert.equal(materialized.verification.shared_domain_count, 2);
  assert.equal(materialized.claims[0].claim_source, "manifest");
  assert.equal(materialized.claims[0].verification_state, "verified");
  assert.equal(materialized.claims[0].evidence?.tx_count, 5);
});

test("mergeClaims preserves first_seen and refreshes last_seen", () => {
  const existing = buildLegacyClaimsFromEntry({
    first_seen: "2026-03-20",
    last_crawled: "2026-03-21T00:00:00.000Z",
    payout_address: "0x1111111111111111111111111111111111111111",
    protocols: ["x402"],
    networks: ["base"],
    assets: ["USDC"],
  });
  const next = buildManifestClaims({
    payout_address: "0x1111111111111111111111111111111111111111",
    payments: {
      x402: { networks: [{ network: "base", asset: "USDC" }] },
    },
  }, "2026-03-25", "2026-03-25T00:00:00.000Z");

  const merged = mergeClaims(existing, next);

  assert.equal(merged.length, 1);
  assert.equal(merged[0].first_seen, "2026-03-20");
  assert.equal(merged[0].last_seen, "2026-03-25T00:00:00.000Z");
});

test("seedAddressVerifications dedupes shared addresses across domains", () => {
  const claims = [
    ...buildManifestClaims({
      payout_address: "0x1111111111111111111111111111111111111111",
      payments: { x402: { networks: [{ network: "base", asset: "USDC" }] } },
    }, "2026-03-20", "2026-03-25T00:00:00.000Z"),
    ...buildManifestClaims({
      payout_address: "0x1111111111111111111111111111111111111111",
      payments: { x402: { networks: [{ network: "base", asset: "USDC" }] } },
    }, "2026-03-21", "2026-03-25T00:00:00.000Z"),
  ];

  const addressVerifications = seedAddressVerifications(claims, new Map());
  assert.equal(addressVerifications.size, 1);
});

test("a Nano account declared as xrb_ and as nano_ is one address", () => {
  const nano = "nano_3m8cz87zwxb1y16ob4bzp1eyek78qaig8ktohk7d45b18sh6u9exbowbnekr";
  const xrb = nano.replace("nano_", "xrb_");
  const manifest = (payout_address: string) => ({
    payout_address,
    payments: { x402: { networks: [{ network: "nano:mainnet", asset: "XNO" }] } },
  });
  const first = buildManifestClaims(manifest(nano), "2026-03-20", "2026-03-25T00:00:00.000Z");
  const second = buildManifestClaims(manifest(xrb), "2026-03-21", "2026-03-25T00:00:00.000Z");
  assert.equal(first[0].network, "nano:mainnet");
  assert.equal(addressKey(first[0]), addressKey(second[0]));

  const addressVerifications = seedAddressVerifications([...first, ...second], new Map());
  assert.equal(addressVerifications.size, 1);
  // One domain lists the account under both prefixes: one claim, not two.
  assert.equal(mergeClaims(first, second).length, 1);

  // Only a Nano claim's prefix is folded; the same text under another network keeps its key.
  const other = { protocol: "x402", network: "base", asset: "USDC" };
  assert.notEqual(addressKey({ ...other, address: xrb }), addressKey({ ...other, address: nano }));
});

test("buildVerificationStats counts authoritative, observed, and no-claim domains", () => {
  const manifestClaims = buildManifestClaims({
    payout_address: "0x1111111111111111111111111111111111111111",
    payments: { x402: { networks: [{ network: "base", asset: "USDC" }] } },
  }, "2026-03-20", "2026-03-25T00:00:00.000Z");
  const watcherClaims = buildWatcherClaims("watcher.example", [{
    protocol: "mpp",
    resourceUrl: "https://watcher.example/api",
    domain: "watcher.example",
    sellerAddress: "acct_123",
    amount: "1",
    asset: "USD",
    network: "stripe",
    timestamp: "2026-03-25T00:00:00.000Z",
  }], "2026-03-20", "2026-03-25T00:00:00.000Z");

  const manifestMaterialized = materializeEntryVerification(manifestClaims, seedAddressVerifications(manifestClaims, new Map()), new Map());
  const watcherMaterialized = materializeEntryVerification(watcherClaims, seedAddressVerifications(watcherClaims, new Map()), new Map());
  const noClaimMaterialized = materializeEntryVerification([], new Map(), new Map());

  const stats = buildVerificationStats([
    { domain: "manifest.example", ...manifestMaterialized },
    { domain: "watcher.example", ...watcherMaterialized },
    { domain: "empty.example", ...noClaimMaterialized },
  ], seedAddressVerifications([...manifestClaims, ...watcherClaims], new Map()));

  assert.equal(stats.domains_with_authoritative_claims, 1);
  assert.equal(stats.domains_with_observed_claims, 1);
  assert.equal(stats.domains_with_no_claims, 1);
  assert.equal(stats.unique_addresses, 2);
});

test("materializeEntryVerification marks watcher-only verified domains as observed_verified", () => {
  const watcherClaims = buildWatcherClaims("watcher.example", [{
    protocol: "x402",
    resourceUrl: "https://watcher.example/pay",
    domain: "watcher.example",
    sellerAddress: "0x3333333333333333333333333333333333333333",
    amount: "1",
    asset: "USDC",
    network: "base",
    timestamp: "2026-03-25T00:00:00.000Z",
  }], "2026-03-20", "2026-03-25T00:00:00.000Z");

  const addressVerifications = seedAddressVerifications(watcherClaims, new Map());
  const key = addressKey(watcherClaims[0]);
  const existing = addressVerifications.get(key);
  assert.ok(existing);
  addressVerifications.set(key, {
    ...existing,
    verification_state: "verified",
    verification_method: "base_usdc_transfer_scan",
    tx_count: 2,
    volume_usd: 4.2,
    first_tx: "2026-03-21T00:00:00.000Z",
    last_tx: "2026-03-24T00:00:00.000Z",
    last_tx_hash: "0xdef",
    first_verified_at: "2026-03-24T00:00:00.000Z",
    last_verified_at: "2026-03-25T00:00:00.000Z",
    last_scanned_block: 456,
  });

  const materialized = materializeEntryVerification(
    watcherClaims,
    addressVerifications,
    new Map([[key, 1]])
  );

  assert.equal(materialized.verification.domain_state, "observed_verified");
  assert.equal(materialized.claims[0].verification_state, "verified");
});

test("materializeEntryVerification keeps manifest claims authoritative even when unverified", () => {
  const manifestClaims = buildManifestClaims({
    payout_address: "0x4444444444444444444444444444444444444444",
    payments: { x402: { networks: [{ network: "base", asset: "USDC" }] } },
  }, "2026-03-20", "2026-03-25T00:00:00.000Z");

  const materialized = materializeEntryVerification(
    manifestClaims,
    seedAddressVerifications(manifestClaims, new Map()),
    new Map([[addressKey(manifestClaims[0]), 1]])
  );

  assert.equal(materialized.verification.domain_state, "authoritative_unverified");
  assert.equal(materialized.claims[0].verification_state, "pending");
});
