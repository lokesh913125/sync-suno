// ─────────────────────────────────────────────────────────────
//  Playback engine — gaane ke "src" ke hisaab se sahi player chunta hai:
//    src "yt"     → player.js       (YouTube iframe)
//    src "audius" → audio-player.js (<audio>, screen-off playback ✅)
//
//  app.js sirf isi file se baat karta hai. Ek waqt pe ek hi player
//  "active" hota hai; doosra band kar diya jaata hai.
// ─────────────────────────────────────────────────────────────
import * as YT from "./player.js";
import * as AU from "./audio-player.js";

export const STATE = YT.STATE;

let active = YT;
const listeners = new Set();
const forward = (from) => (s, extra) => {
  if (active === from) listeners.forEach((fn) => fn(s, extra));
};
YT.onStateChange(forward(YT));
AU.onStateChange(forward(AU));

const backend = (src) => (src === "audius" ? AU : YT);

export const onStateChange = (fn) => listeners.add(fn);
/** Is source ka player tayyar hai? (YouTube ko script load karni padti hai) */
export const ready = (src = "yt") => backend(src).ready();
export const isReady = () => active.isReady();
export const activeSrc = () => (active === AU ? "audius" : "yt");

export function load(id, startSeconds, autoplay, src = "yt") {
  const next = backend(src);
  if (next !== active) {
    active.stop();
    active = next;
  }
  next.load(id, startSeconds, autoplay);
}

export const videoId = () => active.videoId();
export const play = () => active.play();
export const pause = () => active.pause();
export const stop = () => active.stop();
export const seek = (s) => active.seek(s);
export const time = () => active.time();
export const duration = () => active.duration();
export const state = () => active.state();
// Volume dono pe lagao, taaki switch karne pe same rahe
export const setVolume = (v) => {
  YT.setVolume(v);
  AU.setVolume(v);
};
export const mute = () => {
  YT.mute();
  AU.mute();
};
export const unMute = () => {
  YT.unMute();
  AU.unMute();
};
