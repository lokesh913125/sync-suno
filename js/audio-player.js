// ─────────────────────────────────────────────────────────────
//  HTML5 <audio> player — Audius (free) gaano ke liye.
//
//  Kyun alag player? Browser asli <audio> element ko screen lock /
//  app background hone pe bhi chalne deta hai, aur lock-screen pe
//  play/pause/next controls dikhata hai. (YouTube iframe ye nahi kar sakta.)
//
//  API bilkul player.js (YouTube) jaisi hai — taaki engine.js dono ko
//  ek jaisa use kar sake. States bhi YouTube wale numbers hi hain.
// ─────────────────────────────────────────────────────────────
import { audiusStreamUrl } from "./search.js";

export const STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

let el = null;
let curId = null;
let st = STATE.UNSTARTED;
let pendingStart = 0;
let wantPlay = false;
let loadToken = 0;
const listeners = new Set();

const emit = (s, extra) => {
  if (s !== "error") st = s;
  listeners.forEach((fn) => fn(s, extra));
};

function ensure() {
  if (el) return el;
  el = new Audio();
  el.preload = "auto";
  el.addEventListener("loadedmetadata", () => {
    if (pendingStart > 0 && pendingStart < (el.duration || Infinity)) el.currentTime = pendingStart;
    pendingStart = 0;
    if (!wantPlay) emit(STATE.CUED);
  });
  el.addEventListener("playing", () => emit(STATE.PLAYING));
  el.addEventListener("waiting", () => wantPlay && emit(STATE.BUFFERING));
  el.addEventListener("pause", () => !el.ended && emit(STATE.PAUSED));
  el.addEventListener("ended", () => emit(STATE.ENDED));
  el.addEventListener("error", () => curId && emit("error", el.error && el.error.code));
  return el;
}

function tryPlay() {
  wantPlay = true;
  const p = el.play();
  // Browser ne bina tap ke rok diya → PAUSED; app "Tap to listen" dikhayega
  if (p && p.catch) p.catch((e) => e.name === "NotAllowedError" && emit(STATE.PAUSED));
}

export const ready = () => Promise.resolve();
export const isReady = () => true;
export const onStateChange = (fn) => listeners.add(fn);

export async function load(id, startSeconds = 0, autoplay = true) {
  ensure();
  const token = ++loadToken;
  curId = id;
  wantPlay = autoplay;
  pendingStart = Math.max(0, startSeconds);
  emit(autoplay ? STATE.BUFFERING : STATE.UNSTARTED);
  const url = await audiusStreamUrl(id);
  if (token !== loadToken) return; // beech me koi aur gaana aa gaya
  el.src = url;
  if (autoplay) tryPlay();
  else el.load();
}

export const videoId = () => curId;
export function play() {
  if (!el || !curId) return;
  tryPlay();
}
export function pause() {
  wantPlay = false;
  if (el) el.pause();
}
export function stop() {
  loadToken++;
  wantPlay = false;
  curId = null;
  if (el) {
    el.pause();
    el.removeAttribute("src");
    el.load();
  }
  st = STATE.UNSTARTED;
}
export function seek(s) {
  if (!el) return;
  if (el.readyState >= 1) el.currentTime = Math.max(0, s);
  else pendingStart = Math.max(0, s);
}
export const time = () => (el ? (pendingStart || el.currentTime || 0) : 0);
export const duration = () => (el && isFinite(el.duration) ? el.duration : 0);
export const state = () => st;
export const setVolume = (v) => el && (el.volume = Math.max(0, Math.min(1, v / 100)));
export const mute = () => el && (el.muted = true);
export const unMute = () => el && (el.muted = false);
export const isMuted = () => !!(el && el.muted);
