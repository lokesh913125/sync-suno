// ─────────────────────────────────────────────────────────────
//  Vercel Serverless Function — /api/youtube
//
//  Kyun? Do problem ek saath solve hoti hain:
//   1. API key SERVER pe rehti hai (Vercel env var YT_API_KEY),
//      browser me kabhi nahi dikhti → koi chura nahi sakta.
//   2. Har jawab Vercel ke CDN pe cache hota hai (Cache-Control: s-maxage).
//      "kesariya" ko 1000 log search karein → YouTube quota sirf 1 baar lagega.
//
//  Use:
//   /api/youtube?type=search&q=kesariya
//   /api/youtube?type=trending&region=IN
//   /api/youtube?type=videos&ids=abc,def
//   /api/youtube?type=playlist&id=PL...
// ─────────────────────────────────────────────────────────────
const API = "https://www.googleapis.com/youtube/v3";

// Kitni der CDN pe cache rahe (seconds)
const TTL = { search: 86400, trending: 3 * 3600, videos: 7 * 86400, playlist: 3600 };

const decode = (s = "") =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const thumb = (t = {}) => (t.medium || t.high || t.default || {}).url || "";
const parseDuration = (iso = "") => {
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
};
const fromVideo = (v) => ({
  id: v.id,
  title: decode(v.snippet.title),
  channel: decode(v.snippet.channelTitle),
  thumb: thumb(v.snippet.thumbnails),
  duration: parseDuration(v.contentDetails && v.contentDetails.duration),
});

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function yt(path, params, key) {
  const qs = new URLSearchParams({ ...params, key });
  const res = await fetch(`${API}/${path}?${qs}`);
  const data = await res.json();
  if (data.error) {
    const reason = data.error.errors && data.error.errors[0] && data.error.errors[0].reason;
    throw new HttpError(reason === "quotaExceeded" ? 429 : 502, reason === "quotaExceeded" ? "quotaExceeded" : data.error.message || "YouTube API error");
  }
  return data;
}

async function durations(items, key) {
  if (!items.length) return items;
  const data = await yt("videos", { part: "contentDetails", id: items.map((i) => i.id).join(",") }, key);
  const d = Object.fromEntries((data.items || []).map((v) => [v.id, parseDuration(v.contentDetails.duration)]));
  return items.map((i) => ({ ...i, duration: d[i.id] || 0 }));
}

const handlers = {
  async search(q, key) {
    const query = String(q.q || "").trim().toLowerCase().slice(0, 100);
    if (query.length < 2) throw new HttpError(400, "q too short");
    const data = await yt("search", { part: "snippet", type: "video", videoEmbeddable: "true", videoCategoryId: "10", maxResults: "20", q: query }, key);
    const items = (data.items || []).map((it) => ({
      id: it.id.videoId,
      title: decode(it.snippet.title),
      channel: decode(it.snippet.channelTitle),
      thumb: thumb(it.snippet.thumbnails),
    }));
    return durations(items, key);
  },
  async trending(q, key) {
    const region = /^[A-Z]{2}$/.test(q.region || "") ? q.region : "IN";
    const data = await yt("videos", { part: "snippet,contentDetails", chart: "mostPopular", videoCategoryId: "10", regionCode: region, maxResults: "25" }, key);
    return (data.items || []).map(fromVideo);
  },
  async videos(q, key) {
    const ids = String(q.ids || "").split(",").filter((id) => /^[\w-]{11}$/.test(id)).slice(0, 50);
    if (!ids.length) throw new HttpError(400, "ids required");
    const data = await yt("videos", { part: "snippet,contentDetails", id: ids.join(",") }, key);
    return (data.items || []).map(fromVideo);
  },
  async playlist(q, key) {
    if (!/^[\w-]{10,64}$/.test(q.id || "")) throw new HttpError(400, "bad playlist id");
    const data = await yt("playlistItems", { part: "snippet", playlistId: q.id, maxResults: "50" }, key);
    const items = (data.items || [])
      .filter((it) => it.snippet && it.snippet.resourceId && it.snippet.resourceId.videoId && !/^(Private|Deleted) video$/.test(it.snippet.title))
      .map((it) => ({
        id: it.snippet.resourceId.videoId,
        title: decode(it.snippet.title),
        channel: decode(it.snippet.videoOwnerChannelTitle || ""),
        thumb: thumb(it.snippet.thumbnails),
      }));
    return durations(items, key);
  },
};

module.exports = async function handler(req, res) {
  const key = process.env.YT_API_KEY;
  if (!key) {
    // Client isko dekh ke apni purani direct-call wali raah pe chala jaata hai
    res.setHeader("Cache-Control", "no-store");
    return res.status(503).json({ error: "not_configured" });
  }
  const q = req.query || {};
  const fn = handlers[q.type];
  if (!fn) return res.status(400).json({ error: "unknown type" });
  try {
    const items = await fn(q, key);
    const ttl = TTL[q.type];
    // s-maxage → Vercel CDN cache (sab users ke liye shared)
    // stale-while-revalidate → purana jawab turant do, peeche se naya le aao
    res.setHeader("Cache-Control", `public, max-age=600, s-maxage=${ttl}, stale-while-revalidate=${ttl}`);
    return res.status(200).json({ items });
  } catch (e) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(e.status || 500).json({ error: e.message || "error" });
  }
};
