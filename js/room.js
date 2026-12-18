// ─────────────────────────────────────────────────────────────
//  Room service — Firebase Realtime Database ke saath saari baat-cheet
//
//  Database ka structure:
//    rooms/{CODE}/
//      meta      { createdAt, hostId, locked }
//      settings  { repeat: "off"|"all"|"one", shuffle: bool }
//      queue     [ { key, id, title, thumb, channel, addedBy } ... ]
//      playback  { key, playing, position, updatedAt, by, seq }
//      members/{userId}   { name, color, joinedAt }
//      chat/{pushId}      { uid, name, color, text, ts }
//      reactions/{pushId} { emoji, uid, name, ts }
//
//  Golden rule: "playback" hi single source of truth hai. Koi bhi button
//  dabata hai to sirf database me likhte hain; player ko database ka
//  listener chalata hai. Isse har device bilkul same logic follow karta hai.
// ─────────────────────────────────────────────────────────────
import { FIREBASE_CONFIG, LIMITS } from "./config.js";
import { genRoomCode, uid } from "./utils.js";

let db = null;
let serverOffset = 0; // local clock vs Firebase server clock ka farak (ms)

export function initFirebase() {
  if (db) return true;
  if (!window.firebase) throw new Error("Firebase SDK load nahi hua — internet check karo");
  if (!FIREBASE_CONFIG.apiKey || FIREBASE_CONFIG.apiKey.startsWith("PASTE_")) {
    throw new Error("Firebase config missing — js/config.js me daalo");
  }
  if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
  db = firebase.database();
  // Firebase batata hai ki hamari ghadi server se kitni aage/peeche hai.
  // Isi se dono phones ek hi "time" pe agree karte hain.
  db.ref(".info/serverTimeOffset").on("value", (s) => (serverOffset = s.val() || 0));
  return true;
}

/** Server ke hisaab se abhi ka time (ms) — sab devices pe same */
export const serverNow = () => Date.now() + serverOffset;

export function onConnectionChange(cb) {
  db.ref(".info/connected").on("value", (s) => cb(!!s.val()));
}

const roomRef = (code) => db.ref("rooms/" + code);

export async function roomExists(code) {
  if (!code || /[.#$\[\]\/]/.test(code)) return false; // Firebase paths me ye chars allowed nahi
  const snap = await roomRef(code).child("meta").once("value");
  if (snap.exists()) return true;
  // Purane version ke rooms (jinme meta nahi tha) bhi support karo
  const legacy = await roomRef(code).child("updatedAt").once("value");
  return legacy.exists();
}

export async function createRoom(me) {
  // Chhota, yaad rakhne layak code banao. Transaction se pakka karte hain
  // ki do log galti se same code na le lein.
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = genRoomCode();
    const res = await roomRef(code).child("meta").transaction((cur) => {
      if (cur) return; // already exists → abort
      return { createdAt: serverNow(), hostId: me.id, locked: false };
    });
    if (res.committed) {
      await roomRef(code).update({
        settings: { repeat: "off", shuffle: false },
        playback: { key: null, playing: false, position: 0, updatedAt: serverNow(), by: me.id, seq: 0 },
      });
      return code;
    }
  }
  throw new Error("Room code nahi ban paya, dobara try karo");
}

// Firebase arrays ko kabhi-kabhi object bana deta hai — normalize karo
export function toArray(v) {
  if (!v) return [];
  return (Array.isArray(v) ? v : Object.values(v)).filter(Boolean);
}

/**
 * Room join karo aur saare live listeners lagao.
 * handlers: { onMeta, onSettings, onQueue, onPlayback, onMembers, onChat, onReaction, onMemberJoin }
 * Return: leave() function
 */
export function joinRoom(code, me, h) {
  const ref = roomRef(code);
  const offs = [];
  const listen = (q, event, fn) => {
    q.on(event, fn);
    offs.push(() => q.off(event, fn));
  };

  // ── Presence: hum online hain, aur disconnect hote hi apne aap hat jayenge
  const memberRef = ref.child("members/" + me.id);
  const announce = () => {
    memberRef.onDisconnect().remove();
    memberRef.set({ name: me.name, color: me.color, joinedAt: serverNow() });
  };
  listen(db.ref(".info/connected"), "value", (s) => s.val() && announce());

  listen(ref.child("meta"), "value", (s) => h.onMeta(s.val() || {}));
  listen(ref.child("settings"), "value", (s) => h.onSettings(s.val() || { repeat: "off", shuffle: false }));
  listen(ref.child("queue"), "value", (s) => h.onQueue(toArray(s.val())));
  listen(ref.child("playback"), "value", (s) => h.onPlayback(s.val()));

  let membersLoaded = false;
  listen(ref.child("members"), "value", (s) => {
    h.onMembers(s.val() || {});
    membersLoaded = true;
  });
  listen(ref.child("members"), "child_added", (s) => {
    if (membersLoaded && s.key !== me.id) h.onMemberJoin?.(s.val());
  });

  listen(ref.child("chat").limitToLast(LIMITS.chatHistory), "child_added", (s) =>
    h.onChat({ id: s.key, ...s.val() })
  );

  // Sirf join ke baad aane wale reactions dikhao (purane nahi)
  listen(ref.child("reactions").orderByChild("ts").startAt(serverNow() - 2000), "child_added", (s) =>
    h.onReaction(s.val())
  );

  return function leave() {
    offs.forEach((off) => off());
    memberRef.onDisconnect().cancel();
    memberRef.remove();
  };
}

// ── Writes ────────────────────────────────────────────────────

/** Playback badlo. seq har baar badhta hai taaki "song khatam" pe race na ho. */
export function setPlayback(code, me, patch) {
  return roomRef(code)
    .child("playback")
    .transaction((cur) => ({
      key: null,
      playing: false,
      position: 0,
      ...(cur || {}),
      ...patch,
      updatedAt: serverNow(),
      by: me.id,
      seq: ((cur && cur.seq) || 0) + 1,
    }));
}

/**
 * Sirf tab badlo jab playback abhi bhi `expectedSeq` pe ho.
 * Song khatam hone pe dono phone "next" bolenge — par sirf pehla jeetega.
 */
export function advancePlayback(code, me, expectedSeq, patch) {
  return roomRef(code)
    .child("playback")
    .transaction((cur) => {
      if (!cur || cur.seq !== expectedSeq) return; // kisi aur ne pehle hi kar diya
      return { ...cur, ...patch, updatedAt: serverNow(), by: me.id, seq: cur.seq + 1 };
    });
}

/** Queue ko transaction se badlo — do log ek saath add karein to bhi kuch nahi khoyega */
export function mutateQueue(code, fn) {
  return roomRef(code)
    .child("queue")
    .transaction((cur) => {
      const next = fn(toArray(cur));
      return next.slice(0, LIMITS.queueMax);
    });
}

export function makeTrack({ id, src, title, channel, thumb, duration }, me) {
  const isYT = !src || src === "yt";
  return {
    key: uid(),
    id,
    src: isYT ? "yt" : src,
    title: (title || "YouTube video").slice(0, 200),
    channel: (channel || "").slice(0, 100),
    thumb: thumb || (isYT ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : ""),
    duration: duration || 0,
    addedBy: me.name || "",
  };
}

export function updateSettings(code, patch) {
  return roomRef(code).child("settings").update(patch);
}

export function setLocked(code, locked) {
  return roomRef(code).child("meta/locked").set(locked);
}

export function sendChat(code, me, text) {
  text = text.trim().slice(0, 500);
  if (!text) return;
  return roomRef(code).child("chat").push({ uid: me.id, name: me.name, color: me.color, text, ts: serverNow() });
}

export function sendReaction(code, me, emoji) {
  const r = roomRef(code).child("reactions").push({ emoji, uid: me.id, name: me.name, ts: serverNow() });
  // Database saaf rakhne ke liye thodi der baad hata do
  setTimeout(() => r.remove().catch(() => {}), 8000);
}
