// ─────────────────────────────────────────────────────────────
//  Library — Liked songs, Playlists, Recently played
//  Sab kuch is phone ke localStorage me save hota hai (login nahi chahiye).
// ─────────────────────────────────────────────────────────────
import { store, uid } from "./utils.js";

const listeners = new Set();
export const onChange = (fn) => listeners.add(fn);
const changed = () => listeners.forEach((fn) => fn());

// Sirf zaroori fields save karo (room ke key/addedBy nahi)
export const slim = (t) => ({ id: t.id, title: t.title, channel: t.channel || "", thumb: t.thumb || "", duration: t.duration || 0 });

// ── Liked songs ──
export const liked = () => store.get("liked", []);
export const isLiked = (id) => liked().some((t) => t.id === id);
export function toggleLike(track) {
  let list = liked();
  const was = list.some((t) => t.id === track.id);
  list = was ? list.filter((t) => t.id !== track.id) : [slim(track), ...list];
  store.set("liked", list.slice(0, 1000));
  changed();
  return !was;
}

// ── Recently played ──
export const history = () => store.get("history", []);
export function addHistory(track) {
  const list = history().filter((t) => t.id !== track.id);
  list.unshift({ ...slim(track), at: Date.now() });
  store.set("history", list.slice(0, 50));
  changed();
}
export function clearHistory() {
  store.set("history", []);
  changed();
}

// ── Playlists ──
export const playlists = () => store.get("playlists", []);
export const getPlaylist = (id) => playlists().find((p) => p.id === id) || null;
const savePlaylists = (list) => {
  store.set("playlists", list);
  changed();
};

export function createPlaylist(name, tracks = []) {
  const p = { id: uid(), name: name.trim().slice(0, 60) || "My Playlist", tracks: tracks.map(slim), createdAt: Date.now() };
  savePlaylists([p, ...playlists()]);
  return p;
}
export function renamePlaylist(id, name) {
  savePlaylists(playlists().map((p) => (p.id === id ? { ...p, name: name.trim().slice(0, 60) || p.name } : p)));
}
export function deletePlaylist(id) {
  savePlaylists(playlists().filter((p) => p.id !== id));
}
/** return: false agar gaana pehle se hai */
export function addToPlaylist(id, track) {
  let added = false;
  savePlaylists(
    playlists().map((p) => {
      if (p.id !== id || p.tracks.some((t) => t.id === track.id)) return p;
      added = true;
      return { ...p, tracks: [...p.tracks, slim(track)].slice(0, 500) };
    })
  );
  return added;
}
export function removeFromPlaylist(id, videoId) {
  savePlaylists(playlists().map((p) => (p.id === id ? { ...p, tracks: p.tracks.filter((t) => t.id !== videoId) } : p)));
}
