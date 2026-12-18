// Chhote helper functions jo poore app me use hote hain.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let toastTimer = null;
export function toast(msg, ms = 2400) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), ms);
}

export function fmtTime(sec) {
  if (!sec || isNaN(sec) || sec < 0) return "0:00";
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// YouTube API titles me "&amp;" jaise entities aate hain — unhe normal text banao
export function decodeEntities(str = "") {
  const t = document.createElement("textarea");
  t.innerHTML = str;
  return t.value;
}

export function extractVideoId(input = "") {
  const m = input.match(
    /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/|music\.youtube\.com\/watch\?(?:.*&)?v=)([a-zA-Z0-9_-]{11})/
  );
  return m ? m[1] : null;
}

export function extractPlaylistId(input = "") {
  const m = input.match(/[?&]list=([a-zA-Z0-9_-]{10,})/);
  return m ? m[1] : null;
}

const WORDS = ["SUNO", "BEAT", "TUNE", "VIBE", "RAAG", "SWAR", "GAANA", "MAUJ", "DHUN", "TAAL"];
export function genRoomCode() {
  const w = WORDS[Math.floor(Math.random() * WORDS.length)];
  const n = Math.floor(1000 + Math.random() * 9000);
  return `${w}-${n}`;
}

export function normalizeCode(code = "") {
  code = code.trim();
  // Agar kisi ne pura link paste kar diya to usme se ?room= nikaal lo
  const m = code.match(/[?&]room=([^&#]+)/);
  if (m) code = decodeURIComponent(m[1]);
  // Naye style codes (SUNO-1234) case-insensitive hain
  return /^[a-z]+-\d{4}$/i.test(code) ? code.toUpperCase() : code;
}

export function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

const COLORS = ["#e8654a", "#e8a33d", "#9b8cff", "#6fcf97", "#56ccf2", "#f2994a", "#eb5c9b", "#bb6bd9"];
export function colorFor(id = "") {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

export function initials(name = "?") {
  return name.trim().split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "?";
}

// ── localStorage helpers (try/catch kyunki private mode me fail ho sakta hai) ──
export const store = {
  get(key, fallback = null) {
    try {
      const v = localStorage.getItem("syncsuno:" + key);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem("syncsuno:" + key, JSON.stringify(value));
    } catch {}
  },
};

export function getMe() {
  let me = store.get("me");
  if (!me || !me.id) {
    me = { id: uid(), name: "" };
    store.set("me", me);
  }
  return me;
}

export function saveRecentRoom(code) {
  const list = store.get("recentRooms", []).filter((r) => r.code !== code);
  list.unshift({ code, at: Date.now() });
  store.set("recentRooms", list.slice(0, 5));
}

export function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

export function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
