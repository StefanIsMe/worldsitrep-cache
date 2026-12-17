// Pure normalizers for worlds itrep-cache. No I/O, no network. Never invent data.

export const MARKETS_SCHEMA_VERSION = 1;
export const HAZARDS_SCHEMA_VERSION = 1;
export const EVENTS_SCHEMA_VERSION = 1;

/** Parse a 0..1 price into a 0..100 probability with one decimal. */
export function toProbability(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(Math.min(n, 1) * 1000) / 10;
}

/** YES price of one rung, 0-1 (outcomePrices[0], else lastTradePrice). */
function rungPrice(m) {
  let price = Number(m?.lastTradePrice ?? 0);
  try {
    const op = typeof m?.outcomePrices === "string" ? JSON.parse(m.outcomePrices) : m?.outcomePrices;
    if (Array.isArray(op) && op.length > 0) price = parseFloat(op[0]);
  } catch { /* keep lastTradePrice */ }
  return Number.isFinite(price) ? price : 0;
}

/** Normalize one Polymarket Gamma event envelope for a theatre. */
export function normalizeGammaEvent(input, theatre) {
  const ev = Array.isArray(input) ? input[0] : input?.events?.[0] || input;
  if (!ev || typeof ev !== "object") throw new TypeError("Gamma response must contain an event object");
  const slug = ev.slug;
  if (!slug) throw new TypeError("Gamma event must have a slug");
  // Date-ladder events ("by...?") carry expired rungs first: track the most
  // liquid open rung (preferring unexpired ones), not blindly markets[0].
  const rungs = Array.isArray(ev.markets) ? ev.markets : [];
  const open = rungs.filter((r) => r && !r.closed);
  const now = Date.now();
  const unexpired = open.filter((r) => !r.endDate || Date.parse(r.endDate) >= now);
  const byVol = (rs) => [...rs].sort((a, b) => (Number(b.volume) || 0) - (Number(a.volume) || 0));
  // Mutually exclusive answers ("Who will Trump endorse first?", "Venezuela
  // leader end of 2026?") are shown by their current leader: the most traded
  // answer is often a long shot people bet against (Richard Grenell at <1%).
  // Untraded placeholder answers ("Person A" at 50%) never lead.
  const traded = unexpired.filter((r) => (Number(r.volume) || 0) > 0);
  const exclusive = Boolean(ev.negRisk || ev.enableNegRisk) && traded.length > 1;
  const byPrice = (rs) => [...rs].sort((a, b) => rungPrice(b) - rungPrice(a));
  const m = (exclusive ? byPrice(traded)[0] : null) || byVol(unexpired)[0] || byVol(open)[0] || rungs[0] || ev;
  const price = rungPrice(m);
  const volumeNum = Number(m.volume) || 0;
  // Polymarket's own recent moves for the tracked rung, in percentage points
  // (oneHourPriceChange 0.012 -> 1.2). Null when Gamma does not report one.
  const pts = (v) => {
    const n = Number(v);
    return v == null || v === "" || !Number.isFinite(n) ? null : Math.round(n * 1000) / 10;
  };
  return {
    id: String(slug),
    theatre,
    // An event with several rungs or answers is quoted by the one rung the
    // price belongs to ("Putin out ... by December 31, 2026?", not "by...?").
    title: String((rungs.length > 1 && m.question) || ev.title || m.question || slug),
    eventTitle: String(ev.title || m.question || slug),
    ...(rungs.length > 1 && m.groupItemTitle ? { outcome: String(m.groupItemTitle) } : {}),
    url: "https://polymarket.com/event/" + String(slug),
    volume: volumeNum ? "$" + volumeNum.toLocaleString("en-US") : undefined,
    volumeNum,
    endDate: m.endDate || ev.endDate,
    probability: toProbability(price),
    change1h: pts(m.oneHourPriceChange),
    change24h: pts(m.oneDayPriceChange),
    closed: Boolean(ev.closed || (rungs.length > 0 && open.length === 0)),
  };
}

/** Drop closed markets, lead with the most liquid live ones. Never empty when input had any. */
export function selectLiveMarkets(markets) {
  const live = markets.filter((m) => !m.closed).sort((a, b) => b.volumeNum - a.volumeNum);
  const kept = live.length > 0 ? live : markets;
  return kept.map(({ closed, volumeNum, ...rest }) => rest);
}

/** Normalize one USGS GeoJSON feature. Throws on missing geometry. */
export function normalizeUsgsFeature(feature) {  const coords = feature?.geometry?.coordinates;
  if (!Array.isArray(coords) || !Number.isFinite(coords[0]) || !Number.isFinite(coords[1])) {
    throw new TypeError("USGS feature must have numeric Point coordinates");
  }
  const p = feature.properties || {};
  return {
    id: String(feature.id || p.code || p.ids || "unknown"),
    title: String(p.title || p.place || "earthquake"),
    place: p.place != null ? String(p.place) : null,
    magnitude: p.mag != null && Number.isFinite(Number(p.mag)) ? Number(p.mag) : null,
    time: p.time != null ? new Date(Number(p.time)).toISOString() : null,
    lat: Number(coords[1]),
    lng: Number(coords[0]),
    depthKm: Number.isFinite(Number(coords[2])) ? Number(coords[2]) : null,
    url: p.url != null ? String(p.url) : null,
    tsunami: p.tsunami === 1,
  };
}

/**
 * Normalize one GDELT DOC 2.0 artlist article (derived metadata only —
 * never mirror body text; link back to the source URL).
 */
export function normalizeGdeltArticle(article, theatre) {
  const url = article?.url;
  if (!url) throw new TypeError("GDELT article must have a url");
  return {
    id: String(article.id || url),
    theatre,
    title: String(article.title || url),
    url: String(url),
    publisher: article.sourceCountry != null ? String(article.sourceCountry) : article.domain != null ? String(article.domain) : null,
    publishedAt: article.seendate != null ? String(article.seendate) : article.date != null ? String(article.date) : null,
    language: article.language != null ? String(article.language) : null,
  };
}

/** Normalize one HDX CKAN package (metadata only — respect dataset license). */
export function normalizeHdxPackage(pkg, theatre) {
  const name = pkg?.name;
  if (!name) throw new TypeError("HDX package must have a name");
  return {
    id: String(name),
    theatre,
    title: String(pkg.title || name),
    url: "https://data.humdata.org/dataset/" + String(name),
    organization: pkg.organization?.title != null ? String(pkg.organization.title) : null,
    license: pkg.license_title != null ? String(pkg.license_title) : null,
    updatedAt: pkg.metadata_modified != null ? String(pkg.metadata_modified) : null,
  };
}
