// ─────────────────────────────────────────────────────────────
//  YouTube Data API v3 — search, trending, playlist import
//
//  Quota ka hisaab (roz 10,000 units free):
//    search         = 100 units  (mehenga!)
//    videos/trending=   1 unit   (sasta)
//    playlistItems  =   1 unit
//  Isliye har result localStorage me kuch ghante cache hota hai.
// ─────────────────────────────────────────────────────────────
import { YT_API_KEY, LIMITS } from "./config.js";
import { decodeEntities, store } from "./utils.js";

const API = "https://www.googleapis.com/youtube/v3";

// Home/Search pe dikhne wale genre tiles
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

function ensureKey() {
  if (!YT_API_KEY || YT_API_KEY.startsWith("PASTE_")) throw new Error("YouTube API key set nahi hai — js/config.js dekho");
}

async function call(path, params) {
  ensureKey();
  const qs = new URLSearchParams({ ...params, key: YT_API_KEY });
  const res = await fetch(`${API}/${path}?${qs}`);
  const data = await res.json();
  if (data.error) {
    const reason = data.error.errors?.[0]?.reason;
    if (reason === "quotaExceeded") throw new Error("Aaj ka YouTube search quota khatam — YouTube link paste karke add karo");
    throw new Error(data.error.message || "YouTube API error");
  }
  return data;
}

// ── Persistent cache (localStorage) ──
function cached(key, maxAgeMs) {
  const c = store.get("cache:" + key);
  return c && Date.now() - c.at < maxAgeMs ? c.items : null;
}
function saveCache(key, items) {
  store.set("cache:" + key, { at: Date.now(), items });
  // Cache ko 40 entries tak limit rakho
  const idx = store.get("cacheIndex", []).filter((k) => k !== key);
  idx.unshift(key);
  idx.slice(40).forEach((k) => {
    try {
      localStorage.removeItem("syncsuno:cache:" + k);
    } catch {}
  });
  store.set("cacheIndex", idx.slice(0, 40));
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

/** Search results me duration nahi aati — 1 unit me sabki duration le aao */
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

export async function searchVideos(query, { maxAge = 6 * 3600e3 } = {}) {
  const key = "s:" + query.trim().toLowerCase();
  const hit = cached(key, maxAge);
  if (hit) return hit;
  const data = await call("search", {
    part: "snippet",
    type: "video",
    videoEmbeddable: "true",
    videoCategoryId: "10", // Music
    maxResults: "20",
    q: query,
  });
  let items = (data.items || []).map((it) => ({
    id: it.id.videoId,
    title: decodeEntities(it.snippet.title),
    channel: decodeEntities(it.snippet.channelTitle),
    thumb: pickThumb(it.snippet.thumbnails),
  }));
  items = await withDurations(items);
  saveCache(key, items);
  return items;
}

/** Genre ka result 24 ghante tak cache — roz sirf ek baar quota lagega */
export const genreTracks = (g) => searchVideos(g.q, { maxAge: 24 * 3600e3 });

/** YouTube ka "Trending Music" chart — sirf 1 unit */
export async function trending(region = "IN") {
  const key = "trend:" + region;
  const hit = cached(key, 3 * 3600e3);
  if (hit) return hit;
  const data = await call("videos", {
    part: "snippet,contentDetails",
    chart: "mostPopular",
    videoCategoryId: "10",
    regionCode: region,
    maxResults: "25",
  });
  const items = (data.items || []).map(fromVideo);
  saveCache(key, items);
  return items;
}

/** Ek video ki details (jab koi direct link paste kare) */
export async function videoDetails(id) {
  try {
    const data = await call("videos", { part: "snippet,contentDetails", id });
    return data.items?.[0] ? fromVideo(data.items[0]) : { id };
  } catch {
    return { id }; // key/quota na ho tab bhi gaana add ho jaye
  }
}

export async function playlistItems(listId) {
  const data = await call("playlistItems", { part: "snippet", playlistId: listId, maxResults: String(LIMITS.playlistImportMax) });
  const items = (data.items || [])
    .filter((it) => it.snippet?.resourceId?.videoId && !/^(Private|Deleted) video$/.test(it.snippet.title))
    .map((it) => ({
      id: it.snippet.resourceId.videoId,
      title: decodeEntities(it.snippet.title),
      channel: decodeEntities(it.snippet.videoOwnerChannelTitle || ""),
      thumb: pickThumb(it.snippet.thumbnails),
    }));
  return withDurations(items);
}
