// ─────────────────────────────────────────────────────────────
//  Session = "gaana kahan se control ho raha hai"
//
//  Do tarah ke session hain, par dono ka interface SAME hai:
//   • roomSession  → Firebase (dosto ke saath sync)
//   • soloSession  → sirf is phone me (akele suno, internet DB nahi chahiye)
//
//  app.js ko farak hi nahi padta ki kaunsa chal raha hai — wo bas
//  session.setPlayback(), session.mutateQueue() call karta hai.
//  Isko "adapter pattern" kehte hain.
// ─────────────────────────────────────────────────────────────
import * as Room from "./room.js";
import { store } from "./utils.js";
import { LIMITS } from "./config.js";

export function roomSession(code, me, handlers) {
  const leave = Room.joinRoom(code, me, handlers);
  return {
    kind: "room",
    code,
    setPlayback: (p) => Room.setPlayback(code, me, p),
    advancePlayback: (seq, p) => Room.advancePlayback(code, me, seq, p),
    mutateQueue: (fn) => Room.mutateQueue(code, fn),
    updateSettings: (p) => Room.updateSettings(code, p),
    setLocked: (v) => Room.setLocked(code, v),
    sendChat: (t) => Room.sendChat(code, me, t),
    sendReaction: (e) => Room.sendReaction(code, me, e),
    savePosition() {},
    leave,
  };
}

export function soloSession(me, h) {
  const saved = store.get("solo") || {};
  const s = {
    meta: { hostId: me.id, locked: false },
    settings: { repeat: "off", shuffle: false, ...(saved.settings || {}) },
    queue: Array.isArray(saved.queue) ? saved.queue : [],
    // Reload ke baad gaana wahin se (paused) shuru ho jahan chhoda tha
    playback: saved.playback
      ? { ...saved.playback, playing: false, updatedAt: Date.now() }
      : { key: null, playing: false, position: 0, updatedAt: Date.now(), by: me.id, seq: 0 },
  };
  let alive = true;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const persist = () =>
    store.set("solo", { settings: s.settings, queue: s.queue, playback: { ...s.playback, playing: false } });
  // Firebase ki tarah: listener ko turant (microtask me) khabar do
  const emit = (fn) => queueMicrotask(() => alive && fn());

  emit(() => {
    h.onMeta(clone(s.meta));
    h.onSettings(clone(s.settings));
    h.onMembers({ [me.id]: { name: me.name || "You", color: me.color, joinedAt: Date.now() } });
    h.onQueue(clone(s.queue));
    h.onPlayback(clone(s.playback));
  });

  const writePlayback = (patch) => {
    s.playback = { ...s.playback, ...patch, updatedAt: Date.now(), by: me.id, seq: (s.playback.seq || 0) + 1 };
    persist();
    emit(() => h.onPlayback(clone(s.playback)));
  };

  return {
    kind: "solo",
    code: null,
    async setPlayback(patch) {
      writePlayback(patch);
    },
    async advancePlayback(seq, patch) {
      if (s.playback.seq === seq) writePlayback(patch);
    },
    async mutateQueue(fn) {
      s.queue = fn(clone(s.queue)).slice(0, LIMITS.queueMax);
      persist();
      emit(() => h.onQueue(clone(s.queue)));
    },
    async updateSettings(patch) {
      s.settings = { ...s.settings, ...patch };
      persist();
      emit(() => h.onSettings(clone(s.settings)));
    },
    setLocked() {},
    sendChat() {},
    sendReaction() {},
    savePosition(pos) {
      if (s.playback.key) {
        s.playback.position = pos;
        persist();
      }
    },
    snapshot: () => clone(s),
    leave() {
      alive = false;
    },
  };
}
