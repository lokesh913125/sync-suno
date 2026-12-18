// ─────────────────────────────────────────────────────────────
//  Library — Liked songs, Playlists, Recently played
//
//  Data pehle is phone ke localStorage me save hota hai (turant, offline bhi).
//  "Sync across devices" on karo → ek SYNC CODE banta hai, aur library
//  Firebase me  libraries/{syncCode}  pe bhi save hoti hai. Doosre phone pe
//  wahi code daalo → dono pe same library, live update ke saath.
//
//  Security: code ~100 bits random hai (andaaza lagana namumkin), aur rules
//  me "libraries" ki list padhna band hai. Par jiske paas code hai wo library
//  dekh/badal sakta hai — isliye code ko password jaisa rakho.
// ─────────────────────────────────────────────────────────────
import * as Room from "./room.js";
import { store, uid } from "./utils.js";

const listeners = new Set();
export const onChange = (fn) => listeners.add(fn);
let applyingRemote = false;
const changed = () => {
  if (!applyingRemote) {
    store.set("libUpdatedAt", Room.serverNow()); // server clock → devices ki ghadi alag ho to bhi sahi
    schedulePush();
  }
  listeners.forEach((fn) => fn());
};

// Sirf zaroori fields save karo (room ke key/addedBy nahi)
export const slim = (t) => ({
  id: t.id,
  src: t.src || "yt",
  title: t.title || "",
  channel: t.channel || "",
  thumb: t.thumb || "",
  duration: t.duration || 0,
});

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
const touch = (p, patch) => ({ ...p, ...patch, updatedAt: Date.now() });

export function createPlaylist(name, tracks = []) {
  const p = { id: uid(), name: name.trim().slice(0, 60) || "My Playlist", tracks: tracks.map(slim), createdAt: Date.now(), updatedAt: Date.now() };
  savePlaylists([p, ...playlists()]);
  return p;
}
export function renamePlaylist(id, name) {
  savePlaylists(playlists().map((p) => (p.id === id ? touch(p, { name: name.trim().slice(0, 60) || p.name }) : p)));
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
      return touch(p, { tracks: [...p.tracks, slim(track)].slice(0, 500) });
    })
  );
  return added;
}
export function removeFromPlaylist(id, videoId) {
  savePlaylists(playlists().map((p) => (p.id === id ? touch(p, { tracks: p.tracks.filter((t) => t.id !== videoId) }) : p)));
}

// ═════════════════════════════════════════════════════════════
//  CLOUD SYNC
// ═════════════════════════════════════════════════════════════
const DEVICE = store.get("deviceId") || (store.set("deviceId", uid()), store.get("deviceId"));
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 0/O, 1/I jaise confusing chars nahi

let syncRef = null;
let pushTimer = null;
let syncListener = null;
const statusListeners = new Set();
let status = "off"; // off | connecting | synced | error

export const onSyncStatus = (fn) => statusListeners.add(fn);
const setStatus = (s) => {
  status = s;
  statusListeners.forEach((fn) => fn(s));
};
export const syncStatus = () => status;
export const syncCode = () => store.get("syncCode", "");

export function newSyncCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}
export const normalizeSyncCode = (c = "") => {
  const m = String(c).match(/[?&]sync=([^&#]+)/);
  if (m) c = decodeURIComponent(m[1]);
  return c.toUpperCase().replace(/[^A-Z0-9]/g, "");
};
export const formatSyncCode = (c) => c.replace(/(.{4})(?=.)/g, "$1-");

// Firebase khaali arrays ko hata deta hai / object bana deta hai → normalize
const arr = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []).filter(Boolean);
const normPlaylists = (v) => arr(v).map((p) => ({ ...p, tracks: arr(p.tracks) }));

const snapshot = () => ({
  liked: liked(),
  playlists: playlists(),
  history: history(),
  updatedAt: store.get("libUpdatedAt", 0),
  device: DEVICE,
});

function applyLocal(data) {
  applyingRemote = true;
  store.set("liked", arr(data.liked));
  store.set("playlists", normPlaylists(data.playlists));
  store.set("history", arr(data.history));
  store.set("libUpdatedAt", data.updatedAt || Date.now());
  changed();
  applyingRemote = false;
}

/** Pehli baar link karte waqt dono taraf ka data jodo — kuch na khoye */
function merge(local, remote) {
  const byId = (a, b) => {
    const seen = new Set();
    return [...a, ...b].filter((t) => t && !seen.has(t.id) && seen.add(t.id));
  };
  const pls = new Map();
  [...normPlaylists(remote.playlists), ...local.playlists].forEach((p) => {
    const cur = pls.get(p.id);
    if (!cur || (p.updatedAt || p.createdAt || 0) > (cur.updatedAt || cur.createdAt || 0)) pls.set(p.id, p);
  });
  return {
    liked: byId(local.liked, arr(remote.liked)).slice(0, 1000),
    playlists: [...pls.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
    history: byId(local.history, arr(remote.history))
      .sort((a, b) => (b.at || 0) - (a.at || 0))
      .slice(0, 50),
    updatedAt: Room.serverNow(),
    device: DEVICE,
  };
}

function schedulePush() {
  if (!syncRef) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    syncRef.set({ ...snapshot(), updatedAt: store.get("libUpdatedAt", Date.now()) }).then(
      () => setStatus("synced"),
      () => setStatus("error")
    );
  }, 800);
}

function listen() {
  syncListener = syncRef.on(
    "value",
    (snap) => {
      const data = snap.val();
      setStatus("synced");
      if (!data || data.device === DEVICE) return;
      // Sirf naya data apply karo (last-write-wins)
      if ((data.updatedAt || 0) > store.get("libUpdatedAt", 0)) applyLocal(data);
    },
    () => setStatus("error")
  );
}

/** Sync on karo. Code pe pehle se data ho to merge hota hai. */
export async function enableSync(code) {
  code = normalizeSyncCode(code);
  if (code.length < 20) throw new Error("Sync code poora nahi hai (20 letters)");
  Room.initFirebase();
  disableSync(true);
  setStatus("connecting");
  const ref = firebase.database().ref("libraries/" + code);
  const remote = (await ref.once("value")).val();
  const merged = remote ? merge(snapshot(), remote) : { ...snapshot(), updatedAt: Room.serverNow() };
  await ref.set(merged);
  store.set("syncCode", code);
  syncRef = ref;
  applyLocal(merged);
  listen();
  setStatus("synced");
  return { hadRemote: !!remote };
}

export function disableSync(keepCode = false) {
  clearTimeout(pushTimer);
  if (syncRef && syncListener) syncRef.off("value", syncListener);
  syncRef = null;
  syncListener = null;
  if (!keepCode) {
    store.set("syncCode", "");
    setStatus("off");
  }
}

/** App start pe: code saved hai to chupchaap reconnect */
export function resumeSync() {
  const code = syncCode();
  if (!code) return;
  try {
    Room.initFirebase();
    syncRef = firebase.database().ref("libraries/" + code);
    setStatus("connecting");
    // Offline me kiye changes pehle bhejo, phir sunna shuru
    syncRef.once("value").then((snap) => {
      const data = snap.val();
      if (data && (data.updatedAt || 0) > store.get("libUpdatedAt", 0)) applyLocal(data);
      else schedulePush();
      listen();
    }, () => setStatus("error"));
  } catch {
    setStatus("error");
  }
}
