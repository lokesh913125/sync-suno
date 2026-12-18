// YouTube Data API v3 — gaana search karna aur playlist import karna.
import { YT_API_KEY, LIMITS } from "./config.js";
import { decodeEntities } from "./utils.js";

const API = "https://www.googleapis.com/youtube/v3";

function ensureKey() {
  if (!YT_API_KEY || YT_API_KEY.startsWith("PASTE_")) {
    throw new Error("YouTube API key set nahi hai — js/config.js dekho");
  }
}

async function call(path, params) {
  ensureKey();
  const qs = new URLSearchParams({ ...params, key: YT_API_KEY });
  const res = await fetch(`${API}/${path}?${qs}`);
  const data = await res.json();
  if (data.error) {
    const reason = data.error.errors?.[0]?.reason;
    if (reason === "quotaExceeded") throw new Error("Aaj ka YouTube search quota khatam — link paste karke add karo");
    throw new Error(data.error.message || "YouTube API error");
  }
  return data;
}

const pickThumb = (t = {}) => (t.medium || t.high || t.default || {}).url;

// Same query baar-baar search na ho (quota bachao)
const cache = new Map();

export async function searchVideos(query) {
  const q = query.trim().toLowerCase();
  if (cache.has(q)) return cache.get(q);
  const data = await call("search", {
    part: "snippet",
    type: "video",
    videoEmbeddable: "true",
    maxResults: "12",
    q: query,
  });
  const items = (data.items || []).map((it) => ({
    id: it.id.videoId,
    title: decodeEntities(it.snippet.title),
    channel: decodeEntities(it.snippet.channelTitle),
    thumb: pickThumb(it.snippet.thumbnails),
  }));
  cache.set(q, items);
  return items;
}

/** Ek video ki details (jab koi direct link paste kare) */
export async function videoDetails(id) {
  try {
    const data = await call("videos", { part: "snippet", id });
    const s = data.items?.[0]?.snippet;
    if (!s) return { id };
    return { id, title: decodeEntities(s.title), channel: decodeEntities(s.channelTitle), thumb: pickThumb(s.thumbnails) };
  } catch {
    // Key nahi hai / quota khatam — phir bhi gaana add ho jaye
    return { id };
  }
}

export async function playlistItems(listId) {
  const data = await call("playlistItems", {
    part: "snippet",
    playlistId: listId,
    maxResults: String(LIMITS.playlistImportMax),
  });
  return (data.items || [])
    .filter((it) => it.snippet?.resourceId?.videoId && it.snippet.title !== "Private video" && it.snippet.title !== "Deleted video")
    .map((it) => ({
      id: it.snippet.resourceId.videoId,
      title: decodeEntities(it.snippet.title),
      channel: decodeEntities(it.snippet.videoOwnerChannelTitle || ""),
      thumb: pickThumb(it.snippet.thumbnails),
    }));
}
