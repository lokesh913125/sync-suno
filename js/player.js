// ─────────────────────────────────────────────────────────────
//  YouTube IFrame player ka chhota wrapper.
//  Video chhupa rehta hai (1x1 px) — sirf audio sunayi deta hai.
// ─────────────────────────────────────────────────────────────

let yt = null;
let readyPromise = null;
let currentId = null;
const listeners = new Set();

export const STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

function loadApi() {
  return new Promise((resolve, reject) => {
    if (window.YT && window.YT.Player) return resolve();
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev && prev();
      resolve();
    };
    const tag = document.createElement("script");
    tag.src = "https://www.youtube.com/iframe_api";
    tag.onerror = () => reject(new Error("YouTube player load nahi hua"));
    document.head.appendChild(tag);
  });
}

export function ready() {
  if (readyPromise) return readyPromise;
  readyPromise = loadApi().then(
    () =>
      new Promise((resolve) => {
        yt = new YT.Player("yt-player", {
          height: "1",
          width: "1",
          playerVars: { playsinline: 1, controls: 0, disablekb: 1, rel: 0, modestbranding: 1, fs: 0, iv_load_policy: 3 },
          events: {
            onReady: () => resolve(),
            onStateChange: (e) => listeners.forEach((fn) => fn(e.data)),
            onError: (e) => listeners.forEach((fn) => fn("error", e.data)),
          },
        });
      })
  );
  readyPromise.catch(() => (readyPromise = null));
  return readyPromise;
}

export const isReady = () => !!(yt && yt.getPlayerState);
export const onStateChange = (fn) => listeners.add(fn);

export function load(id, startSeconds = 0, autoplay = true) {
  if (!isReady()) return;
  currentId = id;
  const opts = { videoId: id, startSeconds: Math.max(0, startSeconds) };
  autoplay ? yt.loadVideoById(opts) : yt.cueVideoById(opts);
}

export const videoId = () => currentId;
export const play = () => isReady() && yt.playVideo();
export const pause = () => isReady() && yt.pauseVideo();
export const stop = () => {
  if (isReady()) yt.stopVideo();
  currentId = null;
};
export const seek = (s) => isReady() && yt.seekTo(Math.max(0, s), true);
export const time = () => (isReady() ? yt.getCurrentTime() || 0 : 0);
export const duration = () => (isReady() ? yt.getDuration() || 0 : 0);
export const state = () => (isReady() ? yt.getPlayerState() : STATE.UNSTARTED);
export const setVolume = (v) => isReady() && yt.setVolume(v);
export const mute = () => isReady() && yt.mute();
export const unMute = () => isReady() && yt.unMute();
export const isMuted = () => (isReady() ? yt.isMuted() : false);
