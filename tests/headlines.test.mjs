import assert from "node:assert/strict";
import { titleFromDescription, relevanceScore, selectTheatre, interleave, decodeEntities, activityFor } from "../scripts/build-headlines.mjs";

{
  const now = Date.parse("2026-12-17T12:00:00Z");
  const at = (h) => new Date(now - h * 3600000).toISOString();
  const news = (id, h, title) => ({ id, kind: "news", isoDate: at(h), description: title + " (BBC, 2026-12-17. Headline + link only.)", sourceUrl: "https://x/" + id });
  const a = activityFor([
    news("a", 0.5, "Missile strike hits port city overnight"),
    news("b", 2, "Ceasefire talks resume in the capital"),
    news("b2", 2.5, "Ceasefire talks resume in the capital"),
    news("c", 5, "Troops mass near the northern border"),
    news("d", 20, "Parliament votes on new sanctions package"),
    news("e", 40, "Navy drills continue off the coast today"),
    news("f", 60, "Old story that is far too old to count"),
    news("g", 1, "Tigers defeat Twins to open KBO postseason series"),
    { id: "h", kind: "event", isoDate: at(1), description: "GDELT event" },
  ], now);
  assert.deepEqual(
    { ...a, latestAt: undefined },
    { news1h: 1, news3h: 2, news6h: 3, news24h: 4, news48h: 5, latestAt: undefined },
    "windows count deduped on-topic news only",
  );
  assert.equal(a.latestAt, at(0.5), "latest report time kept");
  assert.equal(activityFor([], now).news6h, 0, "empty wire is quiet");
}

assert.equal(
  titleFromDescription("Iran rejects pressure, remains open to dialogue: Araghchi (IRNA English, 2026-10-17. Headline + link only.)"),
  "Iran rejects pressure, remains open to dialogue: Araghchi",
);
assert.equal(titleFromDescription("Drone hits port - Reuters (Google News, 2026-10-17. Headline + link only.)"), "Drone hits port");
assert.equal(decodeEntities("U.S. News &amp; World"), "U.S. News & World");

assert.ok(relevanceScore("Russian missile strike hits Odesa port") > 0);
assert.equal(relevanceScore("Tigers defeat Twins to open KBO postseason series"), -1);
assert.equal(relevanceScore("Lee pays tribute to firefighter"), 0);

const now = Date.parse("2026-10-17T12:00:00Z");
const ev = (id, title, iso, kind = "news") => ({ id, kind, isoDate: iso, description: `${title} (X, 2026-10-17. Headline + link only.)`, source: "X", sourceUrl: `https://x.test/${id}` });
const picked = selectTheatre("korea", [
  ev("a", "Slugger homers in KBO postseason", "2026-10-17T11:00:00Z"),
  ev("b", "Lee pays tribute to firefighters", "2026-10-17T11:30:00Z"),
  ev("c", "North Korea fires ballistic missile", "2026-10-17T09:00:00Z"),
  ev("d", "North Korea fires ballistic missile", "2026-10-17T08:00:00Z"),
  ev("e", "Old missile story", "2026-10-10T08:00:00Z"),
  ev("f", "Event row", "2026-10-17T11:00:00Z", "event"),
], now);
assert.deepEqual(picked.map((p) => p.id), ["c", "b"], "relevant first, dedupe, drop sports/old/non-news");

const mixed = interleave([[{ title: "a", publishedAt: "3" }, { title: "b", publishedAt: "1" }], [{ title: "c", publishedAt: "2" }, { title: "a", publishedAt: "0" }]], 9);
assert.equal(mixed.length, 3, "cross-theatre duplicate dropped");
assert.deepEqual(mixed.map((m) => m.publishedAt), ["3", "2", "1"], "round-robin keeps every theatre represented");
console.log("headlines tests passed");

{
  const { titleFromDescription: tfd } = await import("../scripts/build-headlines.mjs");
  assert.equal(
    tfd("Board of Peace insists on Hamas disarmament - War on Gaza - War on Gaza - Ahram Online (Ahram Online, 2026-12-16. Headline + link only.)"),
    "Board of Peace insists on Hamas disarmament - War on Gaza",
  );
  assert.equal(tfd("Talks resume - Reuters (Reuters, 2026-12-16. Headline + link only.)"), "Talks resume");
  console.log("repeated headline suffix test passed");
}
