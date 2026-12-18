// ─────────────────────────────────────────────────────────────
//  Music search — do sources:
//
//  1) YouTube  — sabse bada catalog (Bollywood, sab kuch)
//     • Pehle /api/youtube (Vercel proxy) try hota hai: key server pe chhupi,
//       aur results CDN pe SAB users ke liye cache → quota bahut kam lagta hai.
//     • Proxy set nahi hai (local dev / env var missing) → direct API (purana tareeka).
//     ⚠ YouTube gaane screen lock hone pe ruk jaate hain (YouTube ki policy).
//
//  2) Audius   — free, open music platform. API key nahi chahiye, quota nahi.
//     Gaane asli <audio> se chalte hain → screen band ho tab bhi bajte hain. ✅
// ─────────────────────────────────────────────────────────────
import { YT_API_KEY, YT_PROXY, AUDIUS_APP, LIMITS } from "./config.js";
import { decodeEntities, store } from "./utils.js";

const API = "https://www.googleapis.com/youtube/v3";

// Home/Search pe dikhne wale genre tiles (YouTube)
export const GENRES = [
  { id: "bollywood", name: "Bollywood Hits", emoji: "🎬", q: "latest bollywood songs", color: "#e8654a" },
  { id: "punjabi", name: "Punjabi", emoji: "🥁", q: "latest punjabi songs", color: "#e8a33d" },
  { id: "lofi", name: "Lo-fi Chill", emoji: "🌙", q: "hindi lofi songs", color: "#6c63ff" },
  { id: "romantic", name: "Romantic", emoji: "💕", q: "romantic hindi songs", color: "#eb5c9b" },
  { id: "party", name: "Party", emoji: "🪩", q: "party songs hindi", color: "#bb6bd9" },
  { id: "sad", name: "Sad Songs", emoji: "🌧️", q: "sad hindi songs", color: "#56ccf2" },
  { id: "retro", name: "Old is Gold", emoji: "📻", q: "old hindi songs 90s", color: "#c2873b" },
  { id: "indie", name: "Indian Indie", emoji: "🎸", q: "indian indie songs", color: "#27ae60" },
  { id: "devotional", name: "Devotional", emoji: "🪔", q: "bhajan songs", color: "#f2994a" },
  { id: "haryanvi", name: "Haryanvi", emoji: "🎤", q: "haryanvi songs", color: "#2d9cdb" },
  { id: "english", name: "English Pop", emoji: "🌍", q: "english pop songs", color: "#9b51e0" },
  { id: "workout", name: "Workout", emoji: "💪", q: "workout songs", color: "#eb5757" },
];

// ── Persistent cache (localStorage) ──
function cached(key, maxAgeMs) {
  const c = store.get("cache:" + key);
  return c && Date.now() - c.at < maxAgeMs ? c.items : null;
}
function saveCache(key, items) {
  store.set("cache:" + key, { at: Date.now(), items });
  const idx = store.get("cacheIndex", []).filter((k) => k !== key);
  idx.unshift(key);
  idx.slice(40).forEach((k) => {
    try {
      localStorage.removeItem("syncsuno:cache:" + k);
    } catch {}
  });
  store.set("cacheIndex", idx.slice(0, 40));
}
async function withCache(key, maxAge, fn) {
  const hit = cached(key, maxAge);
  if (hit) return hit;
  const items = await fn();
  saveCache(key, items);
  return items;
}

// ═════════════════════════════════════════════════════════════
//  YOUTUBE
// ═════════════════════════════════════════════════════════════
let proxyOk = YT_PROXY ? null : false; // null = abhi pata nahi

/** Pehle proxy; agar wo configured nahi hai to direct API */
async function ytFetch(type, params, direct) {
  if (proxyOk !== false) {
    try {
      const res = await fetch(`${YT_PROXY}?${new URLSearchParams({ type, ...params })}`);
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.items)) {
        proxyOk = true;
        return data.items;
      }
      if (res.status === 429) throw new Error("Aaj ka YouTube quota khatam — 'Free (screen-off)' tab try karo ya link paste karo");
      if (res.status === 503 || res.status === 404 || res.status === 405) proxyOk = false; // proxy nahi hai
      else throw new Error(data.error || "Search failed");
    } catch (e) {
      if (proxyOk === true || e.message.includes("quota")) throw e;
      proxyOk = false; // network/HTML response → local dev, direct try karo
    }
  }
  return direct();
}

function ensureKey() {
  if (!YT_API_KEY || YT_API_KEY.startsWith("PASTE_")) throw new Error("YouTube search set up nahi hai — README me 'YouTube API key' dekho");
}

async function call(path, params) {
  ensureKey();
  const qs = new URLSearchParams({ ...params, key: YT_API_KEY });
  const res = await fetch(`${API}/${path}?${qs}`);
  const data = await res.json();
  if (data.error) {
    const reason = data.error.errors?.[0]?.reason;
    if (reason === "quotaExceeded") throw new Error("Aaj ka YouTube quota khatam — 'Free (screen-off)' tab try karo ya link paste karo");
    throw new Error(data.error.message || "YouTube API error");
  }
  return data;
}

const pickThumb = (t = {}) => (t.medium || t.high || t.default || {}).url;

/** "PT4M13S" → 253 seconds */
export function parseDuration(iso = "") {
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}

const fromVideo = (v) => ({
  id: v.id,
  title: decodeEntities(v.snippet.title),
  channel: decodeEntities(v.snippet.channelTitle),
  thumb: pickThumb(v.snippet.thumbnails),
  duration: parseDuration(v.contentDetails?.duration),
});

async function withDurations(items) {
  if (!items.length) return items;
  try {
    const data = await call("videos", { part: "contentDetails", id: items.map((i) => i.id).join(",") });
    const d = Object.fromEntries((data.items || []).map((v) => [v.id, parseDuration(v.contentDetails.duration)]));
    return items.map((i) => ({ ...i, duration: d[i.id] || 0 }));
  } catch {
    return items;
  }
}

const ytTag = (items) => items.map((i) => ({ ...i, src: "yt" }));

export function searchVideos(query, { maxAge = 6 * 3600e3 } = {}) {
  const q = query.trim().toLowerCase();
  return withCache("s:" + q, maxAge, async () =>
    ytTag(
      await ytFetch("search", { q }, async () => {
        const data = await call("search", { part: "snippet", type: "video", videoEmbeddable: "true", videoCategoryId: "10", maxResults: "20", q });
        return withDurations(
          (data.items || []).map((it) => ({
            id: it.id.videoId,
            title: decodeEntities(it.snippet.title),
            channel: decodeEntities(it.snippet.channelTitle),
            thumb: pickThumb(it.snippet.thumbnails),
          }))
        );
      })
    )
  );
}

export const genreTracks = (g) => searchVideos(g.q, { maxAge: 24 * 3600e3 });

export function trending(region = "IN") {
  return withCache("trend:" + region, 3 * 3600e3, async () =>
    ytTag(
      await ytFetch("trending", { region }, async () => {
        const data = await call("videos", { part: "snippet,contentDetails", chart: "mostPopular", videoCategoryId: "10", regionCode: region, maxResults: "25" });
        return (data.items || []).map(fromVideo);
      })
    )
  );
}

export async function videoDetails(id) {
  try {
    const items = await ytFetch("videos", { ids: id }, async () => {
      const data = await call("videos", { part: "snippet,contentDetails", id });
      return (data.items || []).map(fromVideo);
    });
    return { ...(items[0] || { id }), src: "yt" };
  } catch {
    return { id, src: "yt" }; // key/quota na ho tab bhi gaana add ho jaye
  }
}

export async function playlistItems(listId) {
  return ytTag(
    await ytFetch("playlist", { id: listId }, async () => {
      const data = await call("playlistItems", { part: "snippet", playlistId: listId, maxResults: String(LIMITS.playlistImportMax) });
      return withDurations(
        (data.items || [])
          .filter((it) => it.snippet?.resourceId?.videoId && !/^(Private|Deleted) video$/.test(it.snippet.title))
          .map((it) => ({
            id: it.snippet.resourceId.videoId,
            title: decodeEntities(it.snippet.title),
            channel: decodeEntities(it.snippet.videoOwnerChannelTitle || ""),
            thumb: pickThumb(it.snippet.thumbnails),
          }))
      );
    })
  );
}

// ═════════════════════════════════════════════════════════════
//  AUDIUS — free, no key, background playback ✅
//  Docs: https://docs.audius.org
// ═════════════════════════════════════════════════════════════
let audiusHost = null;

/** Audius kai servers chalata hai — ek healthy server chun lo */
async function audiusBase() {
  if (audiusHost) return audiusHost;
  try {
    const res = await fetch("https://api.audius.co");
    const data = await res.json();
    const hosts = (data.data || []).filter((h) => typeof h === "string" && h.startsWith("https://"));
    audiusHost = hosts.length ? hosts[Math.floor(Math.random() * hosts.length)] : "https://api.audius.co";
  } catch {
    audiusHost = "https://api.audius.co";
  }
  return audiusHost;
}

async function audius(path, params = {}) {
  const base = await audiusBase();
  const qs = new URLSearchParams({ ...params, app_name: AUDIUS_APP });
  const res = await fetch(`${base}/v1/${path}?${qs}`);
  if (!res.ok) {
    audiusHost = null; // agli baar doosra server
    throw new Error("Free music server busy — thodi der baad try karo");
  }
  const data = await res.json();
  return (data.data || [])
    .filter((t) => t && t.id && t.is_streamable !== false)
    .map((t) => ({
      id: String(t.id),
      src: "audius",
      title: t.title || "Untitled",
      channel: t.user?.name || "",
      thumb: t.artwork?.["480x480"] || t.artwork?.["150x150"] || "",
      duration: t.duration || 0,
    }));
}

export const audiusSearch = (query) =>
  withCache("a:" + query.trim().toLowerCase(), 6 * 3600e3, () => audius("tracks/search", { query: query.trim() }));

export const audiusTrending = () => withCache("a:trending", 3 * 3600e3, () => audius("tracks/trending", { time: "week" }));

/** <audio> ke liye stream URL (server redirect karke asli audio deta hai) */
export async function audiusStreamUrl(id) {
  const base = await audiusBase();
  return `${base}/v1/tracks/${encodeURIComponent(id)}/stream?app_name=${encodeURIComponent(AUDIUS_APP)}`;
}
