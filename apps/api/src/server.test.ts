import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { server } from "./server.ts";
import { aggregatorService } from "./services/aggregator/aggregator-service.ts";
import { RateLimitedError } from "./services/aggregator/types.ts";

let baseUrl: string;

before(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "object" && address !== null) {
        baseUrl = `http://127.0.0.1:${address.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

test("HTTP server handles OPTIONS requests with CORS headers", async () => {
  const response = await fetch(`${baseUrl}/goods/search`, { method: "OPTIONS" });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("access-control-allow-methods"), "GET,POST,OPTIONS");
});

test("HTTP server serves static index.html on root path", async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  const text = await response.text();
  assert.ok(text.includes("<html") || text.includes("<!DOCTYPE") || text.length > 0);
});

test("HTTP server handles catalog goods search endpoint", async () => {
  const response = await fetch(`${baseUrl}/goods/search?q=losartan`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(data);
  assert.ok("items" in data);
  assert.ok(Array.isArray(data.items));
  assert.ok(data.items.some((item) => item.id === "g-1003"));
  assert.equal(response.headers.get("x-search-source"), "catalog");
});

test("HTTP server returns synthetic web fallback and rate limiting deterministically", async (t) => {
  const mock = t.mock.method(aggregatorService, "searchWeb", async () => [{
    productName: "Synthetic web fixture",
    priceRial: 123000,
    sourceName: "delgarm",
    url: "https://example.test/price-fixture",
    crawledAt: "2026-01-01T00:00:00.000Z",
  }]);
  const response = await fetch(`${baseUrl}/goods/search?q=synthetic-unlisted-fixture`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-search-source"), "web-aggregator");
  const data = await response.json();
  assert.equal(data.items[0].webSource, true);
  assert.equal(data.items[0].consumerUnitPrice, 123000);
  assert.equal(mock.mock.callCount(), 1);
  mock.mock.mockImplementation(async () => { throw new RateLimitedError("synthetic 429"); });
  const limited = await fetch(`${baseUrl}/goods/search?q=synthetic-unlisted-fixture`);
  assert.equal(limited.status, 429);
});

test("HTTP server handles bot lookup endpoint", async () => {
  const response = await fetch(`${baseUrl}/bot/lookup?q=amoxicillin`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(data);
  assert.ok("replyText" in data || "kind" in data || "items" in data || "text" in data);
});

test("HTTP server handles /health liveness probe", async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.status, "ok");
  assert.equal(data.service, "bale-med-prices");
  assert.ok(data.timestamp);
});

test("HTTP server returns 404 for unknown routes", async () => {
  const response = await fetch(`${baseUrl}/non-existent-route-for-test`);
  assert.equal(response.status, 404);
  const text = await response.text();
  assert.equal(text, "Not found");
});

test("HTTP server returns 400 for malformed JSON in pricing calculate", async () => {
  const response = await fetch(`${baseUrl}/pricing/calculate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "invalid-json{{{"
  });
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.ok(data.error);
});

test("HTTP server handles goods getById endpoint", async () => {
  const searchRes = await fetch(`${baseUrl}/goods/search?q=amoxicillin`);
  const searchData = await searchRes.json();
  assert.ok(searchData.items.length > 0);
  const targetId = searchData.items[0].id;

  const itemRes = await fetch(`${baseUrl}/goods/${targetId}`);
  assert.equal(itemRes.status, 200);
  const itemData = await itemRes.json();
  assert.equal(itemData.id, targetId);
  assert.ok(itemData.title);

  const missingRes = await fetch(`${baseUrl}/goods/non-existent-id-9999`);
  assert.equal(missingRes.status, 404);
  const missingData = await missingRes.json();
  assert.ok(missingData.error);
});

test("HTTP server returns 503 for telegram webhook when bot unconfigured", async () => {
  const response = await fetch(`${baseUrl}/telegram/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ update_id: 100 })
  });
  assert.equal(response.status, 503);
  const data = await response.json();
  assert.ok(data.error);
});

test("HTTP server returns 503 for bale webhook when bot unconfigured", async () => {
  const response = await fetch(`${baseUrl}/bale/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ update_id: 100 })
  });
  assert.equal(response.status, 503);
  const data = await response.json();
  assert.ok(data.error);
});

test("HTTP server handles bot select endpoint and callback data validation", async () => {
  const invalidRes = await fetch(`${baseUrl}/bot/select?callbackData=bad-format`);
  assert.equal(invalidRes.status, 400);
  const invalidData = await invalidRes.json();
  assert.ok(invalidData.error);

  const lookupRes = await fetch(`${baseUrl}/bot/lookup?q=amoxicillin`);
  assert.equal(lookupRes.status, 200);
  const lookupData = await lookupRes.json();

  if (lookupData.sessionId && lookupData.choices?.length > 0) {
    const choiceId = lookupData.choices[0].id;
    const selectRes = await fetch(
      `${baseUrl}/bot/select?sessionId=${lookupData.sessionId}&choiceId=${choiceId}`
    );
    assert.equal(selectRes.status, 200);
    const selectData = await selectRes.json();
    assert.equal(selectData.type, "resolved");
    assert.ok(selectData.pricing);
  }
});

test("HTTP server validates pricing calculation input fields", async () => {
  // Missing goodId
  const missingGoodRes = await fetch(`${baseUrl}/pricing/calculate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentDate: "2026-03-01" })
  });
  assert.equal(missingGoodRes.status, 400);
  const missingGoodData = await missingGoodRes.json();
  assert.match(missingGoodData.error, /goodId/i);

  // Missing documentDate
  const missingDateRes = await fetch(`${baseUrl}/pricing/calculate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ goodId: "g1" })
  });
  assert.equal(missingDateRes.status, 400);
  const missingDateData = await missingDateRes.json();
  assert.match(missingDateData.error, /documentDate/i);

  // Invalid quantity
  const invalidQtyRes = await fetch(`${baseUrl}/pricing/calculate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ goodId: "g1", documentDate: "2026-03-01", quantity: -5 })
  });
  assert.equal(invalidQtyRes.status, 400);
  const invalidQtyData = await invalidQtyRes.json();
  assert.match(invalidQtyData.error, /quantity/i);
});

test("HTTP server handles telegram-formatted goods search", async () => {
  const response = await fetch(`${baseUrl}/goods/search?q=amoxicillin&format=telegram`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.copyReady, true);
  assert.ok(typeof data.text === "string");
  assert.match(data.text, /Search:/);
});

test("HTTP server performs price response caching with X-Cache headers and stats", async () => {
    process.env.ADMIN_TOKEN = "test-admin-token";
  const adminHeaders = { "x-admin-token": "test-admin-token" };

  try {
    // Clear cache initially (admin-only since #33)
    const clearRes = await fetch(`${baseUrl}/pricing/cache/clear`, {
      method: "POST",
      headers: adminHeaders
    });
    assert.equal(clearRes.status, 200);

    // Non-admin callers are rejected from cache management endpoints
    // (403 while ADMIN_TOKEN is configured; 503 when it is not).
    const forbiddenClear = await fetch(`${baseUrl}/pricing/cache/clear`, { method: "POST" });
    assert.equal(forbiddenClear.status, 403);
    const forbiddenStats = await fetch(`${baseUrl}/pricing/cache/stats`);
    assert.equal(forbiddenStats.status, 403);

  const payload = {
    goodId: "g-1004",
    documentDate: "2026-06-24",
    quantity: 2,
    includeTechnicalFee: true
  };

  // 1. Initial request -> Cache MISS
  const firstRes = await fetch(`${baseUrl}/pricing/calculate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.headers.get("x-cache"), "MISS");
  const firstData = await firstRes.json();
  assert.ok(firstData.consumerTotalPrice);

  // 2. Subsequent identical request -> Cache HIT
  const secondRes = await fetch(`${baseUrl}/pricing/calculate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  assert.equal(secondRes.status, 200);
  assert.equal(secondRes.headers.get("x-cache"), "HIT");
  const secondData = await secondRes.json();
  assert.deepEqual(secondData, firstData);

  // 3. Cache-Control: no-cache is ignored for non-admin callers (#50) -> HIT
  const ignoredBypassRes = await fetch(`${baseUrl}/pricing/calculate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-cache"
    },
    body: JSON.stringify(payload)
  });
  assert.equal(ignoredBypassRes.status, 200);
  assert.equal(ignoredBypassRes.headers.get("x-cache"), "HIT");

  // 3b. Admin callers can still bypass via Cache-Control: no-cache -> MISS
  const bypassRes = await fetch(`${baseUrl}/pricing/calculate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-cache",
      ...adminHeaders
    },
    body: JSON.stringify(payload)
  });
  assert.equal(bypassRes.status, 200);
  assert.equal(bypassRes.headers.get("x-cache"), "MISS");

  // 4. Inspect cache stats endpoint (admin-only since #33)
  const statsRes = await fetch(`${baseUrl}/pricing/cache/stats`, { headers: adminHeaders });
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.ok(stats.hits >= 1);
  assert.ok(stats.size >= 1);
  } finally {
    delete process.env.ADMIN_TOKEN;
  }
});


