import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeGammaEvent, selectLiveMarkets, toProbability } from "../scripts/lib/cacheNormalizer.mjs";
import { collect } from "../scripts/collect-markets.mjs";

assert.equal(toProbability(0.183), 18.3);
assert.equal(toProbability("0.5"), 50);
assert.equal(toProbability(null), 0);

const ev = normalizeGammaEvent(
  [{ slug: "test-event", title: "Test?", markets: [{ lastTradePrice: 0.42, volume: "1234", outcomePrices: "[\"0.42\",\"0.58\"]", endDate: "2026-12-31" }] }],
  "ukraine",
);
assert.equal(ev.id, "test-event");
assert.equal(ev.theatre, "ukraine");
assert.equal(ev.url, "https://polymarket.com/event/test-event");
assert.equal(ev.probability, 42);
assert.equal(ev.closed, false);
assert.equal(ev.change24h, null, "no Gamma move reported, no change");
{
  const moved = normalizeGammaEvent(
    [{ slug: "m", title: "M?", markets: [{ volume: "5", outcomePrices: "[\"0.3\",\"0.7\"]", oneDayPriceChange: 0.034, oneHourPriceChange: -0.0012 }] }],
    "iran",
  );
  assert.equal(moved.change24h, 3.4, "24h move in points");
  assert.equal(moved.change1h, -0.1, "1h move in points");
}
assert.ok(!ev.url.includes("?r="), "no referral codes in market URLs");
{
  // Exclusive answers: quote the leader, name it, keep the event title.
  const lead = normalizeGammaEvent(
    [{ slug: "venezuela-leader", title: "Venezuela leader end of 2026?", negRisk: true, markets: [
      { question: "Will Richard Grenell be the leader of Venezuela end of 2026?", groupItemTitle: "Richard Grenell", volume: "90000000", outcomePrices: "[\"0.0005\",\"0.9995\"]", endDate: "2099-12-31" },
      { question: "Will Delcy Rodríguez be the leader of Venezuela end of 2026?", groupItemTitle: "Delcy Rodríguez", volume: "5000000", outcomePrices: "[\"0.62\",\"0.38\"]", endDate: "2099-12-31" },
    ] }],
    "americas",
  );
  assert.equal(lead.probability, 62, "leader, not the most traded long shot");
  assert.equal(lead.outcome, "Delcy Rodríguez");
  assert.equal(lead.title, "Will Delcy Rodríguez be the leader of Venezuela end of 2026?");
  assert.equal(lead.eventTitle, "Venezuela leader end of 2026?");
  // Date ladders: most traded open rung, titled by its own question.
  const ladder = normalizeGammaEvent(
    [{ slug: "putin-out", title: "Putin out as President of Russia by...?", markets: [
      { question: "Putin out by June 30, 2026?", volume: "9", outcomePrices: "[\"0.01\",\"0.99\"]", endDate: "2026-07-01", closed: true },
      { question: "Putin out as President of Russia by December 31, 2026?", volume: "30000000", outcomePrices: "[\"0.007\",\"0.993\"]", endDate: "2099-01-01" },
      { question: "Putin out by June 30, 2027?", volume: "100", outcomePrices: "[\"0.05\",\"0.95\"]", endDate: "2099-07-01" },
    ] }],
    "ukraine",
  );
  assert.equal(ladder.title, "Putin out as President of Russia by December 31, 2026?");
  assert.equal(ladder.probability, 0.7);
}

const picked = selectLiveMarkets([
  { id: "a", closed: true, volumeNum: 999 },
  { id: "b", closed: false, volumeNum: 10 },
  { id: "c", closed: false, volumeNum: 50 },
]);
assert.deepEqual(picked.map((m) => m.id), ["c", "b"]);

const tmp = mkdtempSync(join(tmpdir(), "wsr-markets-"));
const result = await collect({ inputPath: "tests/fixtures/gamma.fixture.json", output: join(tmp, "markets-data"), collectedAt: "2026-09-07T00:00:00.000Z" });
assert.equal(result.changed, true);
assert.ok(result.feed.count > 0);
assert.equal(result.feed.schemaVersion, 1);

console.log("markets normalizer and collector tests passed");
