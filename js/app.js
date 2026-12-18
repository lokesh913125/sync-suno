// ─────────────────────────────────────────────────────────────
//  Sync Suno — main controller
//
//  Flow samjho:
//   1. User kuch dabata hai  →  hum SESSION me "playback" likhte hain
//      (session = solo/local ya Firebase room — dekho session.js)
//   2. Session sab listeners ko naya playback bhejta hai (humein bhi)
//   3. applyPlayback() player ko us state pe le aata hai
//  Isliye solo aur room dono me EK hi player logic chalta hai.
// ─────────────────────────────────────────────────────────────
import { SYNC } from "./config.js";
import * as Player from "./engine.js";
import * as Room from "./room.js";
import * as Search from "./search.js";
import * as Lib from "./library.js";
import { soloSession, roomSession } from "./session.js";
import {
  $, $$, toast, fmtTime, escapeHtml, extractVideoId, extractPlaylistId, normalizeCode,
  colorFor, initials, store, getMe, saveRecentRoom, timeAgo, shuffleArray,
} from "./utils.js";

const { STATE } = Player;
const songs = (n) => `${n} song${n === 1 ? "" : "s"}`;

// ── State ─────────────────────────────────────────────────────
const me = getMe();
me.color = colorFor(me.id);

let session = null; // solo ya room
let code = null; // room code (solo me null)
let meta = {};
let settings = { repeat: "off", shuffle: false };
let queue = [];
let pb = null; // playback
let members = {};
let membersInit = false;
let unread = 0;
let activeTab = "queue";
let autoplayTimer = null;
let dragging = false;
let wakeLock = null;
let localHold = false; // sleep timer ne room me sirf is device ko roka hai
let sleepAt = 0;
let sleepEndOfSong = false;
let playContext = store.get("playContext", "");
const lists = new Map(); // listId → tracks (rows/cards ke clicks ke liye)

// ── Derived helpers ───────────────────────────────────────────
const inRoom = () => !!code;
const currentIndex = () => (pb && pb.key ? queue.findIndex((t) => t.key === pb.key) : -1);
const currentTrack = () => queue[currentIndex()] || null;
const isHost = () => meta.hostId === me.id;
const canControl = () => !meta.locked || isHost();
const isPlaying = () => !!(pb && pb.playing && currentTrack() && !localHold);

/** Room/session ke hisaab se gaana abhi kis second pe hona chahiye */
function expectedPosition() {
  if (!pb) return 0;
  if (!pb.playing) return pb.position || 0;
  return (pb.position || 0) + (Room.serverNow() - pb.updatedAt) / 1000;
}

/** Is device pe abhi asli position (player se), warna expected */
function localPosition() {
  const t = currentTrack();
  return t && Player.isReady() && Player.videoId() === t.id ? Player.time() : expectedPosition();
}

function guard() {
  if (canControl()) return true;
  toast("🔒 DJ mode is on — only the host can control playback");
  return false;
}

const setPlayback = (patch) => session.setPlayback(patch).catch(() => toast("Couldn't sync — check your connection"));

function setContext(name) {
  playContext = name || "";
  store.set("playContext", playContext);
}

// ═════════════════════════════════════════════════════════════
//  SYNC ENGINE
// ═════════════════════════════════════════════════════════════
async function applyPlayback(fromTimer = false) {
  const track = currentTrack();
  renderNowPlaying();
  if (!track) {
    // Key hi null hai → sach me kuch nahi chal raha. (Agar key hai par queue me
    // nahi mili, to wo do updates ke beech ka pal hai — chhedo mat.)
    if ((!pb || !pb.key) && Player.isReady() && Player.videoId()) Player.stop();
    return;
  }
  try {
    await Player.ready(track.src);
  } catch {
    toast("Player couldn't load — check your internet");
    return;
  }
  if (currentTrack() !== track) return; // await ke dauran state badal gayi

  const want = expectedPosition();
  const shouldPlay = pb.playing && !localHold;

  // 1) Galat gaana loaded hai → sahi wala load karo
  if (Player.videoId() !== track.id) {
    Player.load(track.id, want, shouldPlay, track.src);
    if (shouldPlay) {
      Lib.addHistory(track);
      watchAutoplay();
    }
    return;
  }

  const st = Player.state();
  if (fromTimer && (st === STATE.ENDED || st === STATE.BUFFERING)) return;

  if (shouldPlay) {
    if (st !== STATE.PLAYING && st !== STATE.BUFFERING) {
      Player.seek(want);
      Player.play();
      watchAutoplay();
    } else if (st === STATE.PLAYING && Math.abs(Player.time() - want) > SYNC.tolerance) {
      Player.seek(want);
    }
  } else {
    if (st === STATE.PLAYING || st === STATE.BUFFERING) Player.pause();
    if (localHold) return; // room chal raha hai, hum bas ruke hain
    if (Math.abs(Player.time() - pb.position) > SYNC.tolerance) {
      // CUED/ENDED state me seekTo() gaana chala deta hai — isliye re-cue karo
      if (st === STATE.CUED || st === STATE.UNSTARTED || st === STATE.ENDED) Player.load(track.id, pb.position, false, track.src);
      else Player.seek(pb.position);
    }
  }
}

/** Browser ne autoplay block kiya? To "Tap to listen" dikhao */
function watchAutoplay() {
  clearTimeout(autoplayTimer);
  autoplayTimer = setTimeout(() => {
    if (!isPlaying()) return;
    const st = Player.state();
    if (st !== STATE.PLAYING && st !== STATE.BUFFERING && st !== STATE.ENDED) {
      $("#tapOverlay h2").textContent = inRoom() ? "Music is playing in this room" : "Ready to play";
      $("#tapOverlay").classList.remove("hidden");
    }
  }, 2500);
}

function onPlayerState(st) {
  if (st === "error") {
    // 100 = video hata di gayi, 101/150 = owner ne embedding band ki hai
    const t = currentTrack();
    toast(`Can't play "${t ? t.title.slice(0, 40) : "this video"}" — skipping`);
    onTrackEnded();
    return;
  }
  const playing = st === STATE.PLAYING;
  $("#artWrap").classList.toggle("playing", playing);
  if (playing) {
    $("#tapOverlay").classList.add("hidden");
    requestWakeLock();
  } else if (st === STATE.PAUSED || st === STATE.ENDED) {
    releaseWakeLock();
  }
  if (st === STATE.ENDED) onTrackEnded();
}

/** Gaana khatam → agla. Saare devices try karte hain, seq ki wajah se sirf ek jeetta hai. */
function onTrackEnded() {
  if (!pb || !session) return;
  if (sleepEndOfSong) {
    sleepEndOfSong = false;
    goToSleep();
    if (!inRoom()) return;
  }
  let patch;
  if (settings.repeat === "one") patch = { position: 0, playing: true };
  else {
    const k = nextKey(true);
    patch = k ? { key: k, position: 0, playing: true } : { position: 0, playing: false };
  }
  session.advancePlayback(pb.seq, patch).catch(() => {});
}

function nextKey(auto) {
  if (!queue.length) return null;
  const i = currentIndex();
  if (settings.shuffle && queue.length > 1) {
    let j;
    do j = Math.floor(Math.random() * queue.length);
    while (j === i);
    return queue[j].key;
  }
  if (i + 1 < queue.length) return queue[i + 1].key;
  if (settings.repeat === "all") return queue[0].key;
  return auto ? null : undefined;
}

// ═════════════════════════════════════════════════════════════
//  PLAYBACK ACTIONS
// ═════════════════════════════════════════════════════════════
async function togglePlay() {
  if (!session) return;
  if (localHold) {
    // Sleep timer ke baad wapas room ke saath judo
    localHold = false;
    applyPlayback();
    return toast("Back in sync 🎧");
  }
  if (!guard()) return;
  const track = currentTrack();
  if (!track) {
    if (queue.length) return playKey(queue[0].key);
    return toast("Pick a song first 🎵");
  }
  if (pb.playing) {
    const pos = localPosition();
    Player.pause();
    setPlayback({ playing: false, position: pos });
  } else {
    Player.play(); // user ke tap ke andar hi → autoplay block nahi hota
    const pos = Player.videoId() === track.id && Player.time() > 0 ? Player.time() : pb.position || 0;
    setPlayback({ playing: true, position: pos });
  }
}

function playKey(key) {
  if (!guard()) return;
  setPlayback({ key, position: 0, playing: true });
}

function next() {
  if (!guard()) return;
  const k = nextKey(false);
  if (k == null) return toast("End of queue");
  playKey(k);
}

function prev() {
  if (!guard()) return;
  if (localPosition() > 4) return seekTo(0);
  const i = currentIndex();
  if (i > 0) return playKey(queue[i - 1].key);
  if (settings.repeat === "all" && queue.length > 1) return playKey(queue[queue.length - 1].key);
  seekTo(0);
}

function seekTo(sec) {
  if (!currentTrack() || !guard()) return;
  const dur = Player.duration();
  if (dur) sec = Math.min(sec, dur - 0.5);
  sec = Math.max(0, sec);
  Player.seek(sec);
  setPlayback({ position: sec, playing: pb.playing });
}

/**
 * Kisi list (playlist, search, trending…) se gaana bajao.
 *  • Solo: poori list queue ban jaati hai (jaise music apps me hota hai)
 *  • Room: queue sabki hai — isliye gaana(e) "current" ke baad daal ke bajate hain
 */
async function playItems(items, start = 0, context = "", { all = false, shuffle = false } = {}) {
  if (!items.length || !session) return;
  if (inRoom()) {
    let pick = all ? items.slice(start) : [items[start]];
    if (shuffle) pick = shuffleArray(pick);
    if (!canControl()) {
      await addTracks(pick, "end");
      return;
    }
    const tracks = pick.slice(0, 50).map((it) => Room.makeTrack(it, me));
    await session.mutateQueue((arr) => {
      const ci = pb && pb.key ? arr.findIndex((t) => t.key === pb.key) : -1;
      arr.splice(ci + 1, 0, ...tracks);
      return arr;
    });
    setPlayback({ key: tracks[0].key, position: 0, playing: true });
    return;
  }
  let tracks = items.map((it) => Room.makeTrack(it, me));
  let first = tracks[start];
  if (shuffle) {
    tracks = shuffleArray(tracks);
    first = tracks[0];
  }
  setContext(context);
  Player.ready().catch(() => {});
  await session.mutateQueue(() => tracks);
  setPlayback({ key: first.key, position: 0, playing: true });
}

async function addTracks(items, mode = "end") {
  if (!items.length || !session) return;
  const tracks = items.map((it) => Room.makeTrack(it, me));
  const wasIdle = !currentTrack();
  try {
    await session.mutateQueue((arr) => {
      if (mode === "next") {
        const ci = pb && pb.key ? arr.findIndex((t) => t.key === pb.key) : -1;
        arr.splice(ci + 1, 0, ...tracks);
        return arr;
      }
      return arr.concat(tracks);
    });
  } catch {
    return toast("Couldn't add — check your connection");
  }
  toast(tracks.length > 1 ? `Added ${songs(tracks.length)} to queue 🎶` : mode === "next" ? "Playing next ⏭" : "Added to queue 🎵");
  if (wasIdle) setPlayback({ key: tracks[0].key, position: 0, playing: true });
}

async function removeTrack(key) {
  if (!guard()) return;
  if (pb && pb.key === key) {
    const k = queue.length > 1 ? nextKey(true) || queue.find((t) => t.key !== key)?.key : null;
    await setPlayback(k ? { key: k, position: 0, playing: pb.playing } : { key: null, position: 0, playing: false });
  }
  session.mutateQueue((arr) => arr.filter((t) => t.key !== key));
}

function moveTrack(key, dir) {
  if (!guard()) return;
  session.mutateQueue((arr) => {
    const i = arr.findIndex((t) => t.key === key);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= arr.length) return arr;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    return arr;
  });
}

function playNextTrack(key) {
  if (!guard()) return;
  session.mutateQueue((arr) => {
    const i = arr.findIndex((t) => t.key === key);
    if (i < 0) return arr;
    const [t] = arr.splice(i, 1);
    const ci = pb && pb.key ? arr.findIndex((x) => x.key === pb.key) : -1;
    arr.splice(ci + 1, 0, t);
    return arr;
  });
  toast("Will play next ⏭");
}

function clearUpcoming() {
  if (!guard()) return;
  const cur = currentTrack();
  if (!queue.length || (queue.length === 1 && cur)) return;
  if (!confirm("Remove all songs except the one playing?")) return;
  session.mutateQueue((arr) => arr.filter((t) => cur && t.key === cur.key));
}

// ── Sleep timer ──
function goToSleep() {
  sleepAt = 0;
  sleepEndOfSong = false;
  renderSleep();
  if (inRoom()) {
    localHold = true; // baaki room chalta rahe, sirf tum ruko
    Player.pause();
    renderNowPlaying();
    toast("😴 Sleep timer — paused for you. Tap play to rejoin.", 4000);
  } else if (pb && pb.playing) {
    setPlayback({ playing: false, position: localPosition() });
    toast("😴 Sleep timer — music paused. Good night!", 4000);
  }
}

function renderSleep() {
  const left = sleepAt ? Math.max(0, Math.ceil((sleepAt - Date.now()) / 60000)) + "m" : sleepEndOfSong ? "end" : "";
  $("#sleepLeft").textContent = left;
  $("#sleepBtn").classList.toggle("toggle", true);
  $("#sleepBtn").classList.toggle("on", !!left);
}

function openSleepSheet() {
  const set = (min) => () => {
    sleepEndOfSong = false;
    sleepAt = Date.now() + min * 60000;
    renderSleep();
    toast(`Sleep timer: ${min} min 🌙`);
  };
  openSheet({
    title: "Sleep timer",
    sub: sleepAt || sleepEndOfSong ? `On — ${$("#sleepLeft").textContent} left` : "Music stops automatically",
    options: [
      { icon: "⏲", label: "15 minutes", onClick: set(15) },
      { icon: "⏲", label: "30 minutes", onClick: set(30) },
      { icon: "⏲", label: "45 minutes", onClick: set(45) },
      { icon: "⏲", label: "1 hour", onClick: set(60) },
      {
        icon: "🎵", label: "End of this song", onClick: () => {
          sleepAt = 0;
          sleepEndOfSong = true;
          renderSleep();
          toast("Will stop after this song 🌙");
        },
      },
      ...(sleepAt || sleepEndOfSong
        ? [{ icon: "✕", label: "Turn off timer", danger: true, onClick: () => { sleepAt = 0; sleepEndOfSong = false; renderSleep(); toast("Sleep timer off"); } }]
        : []),
    ],
  });
}

// ═════════════════════════════════════════════════════════════
//  TRACK LIST / CARD RENDERING (reusable)
// ═════════════════════════════════════════════════════════════
const NO_ART = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#2c2438"/><text x="5" y="6.6" font-size="4" text-anchor="middle">🎵</text></svg>');
const thumbOf = (t) => (t && t.thumb) || (t && t.src === "audius" ? NO_ART : `https://i.ytimg.com/vi/${t.id}/mqdefault.jpg`);
const BG_PILL = '<span class="src-pill" title="Keeps playing when the screen is locked">screen-off ✓</span>';
const PLAY_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';

function trackRows(listId, items, { numbered = false } = {}) {
  lists.set(listId, items);
  const cur = currentTrack();
  return items
    .map((t, i) => {
      const liked = Lib.isLiked(t.id);
      return `<div class="track-row${cur && cur.id === t.id ? " playing" : ""}" data-list="${escapeHtml(listId)}" data-i="${i}">
        ${numbered ? `<span class="tr-num">${i + 1}</span>` : ""}
        <img class="tr-art" src="${escapeHtml(thumbOf(t))}" alt="" loading="lazy">
        <div class="tr-info">
          <div class="tr-title">${escapeHtml(t.title || "YouTube video")}</div>
          <div class="tr-sub">${t.src === "audius" ? BG_PILL : ""}${escapeHtml(t.channel || "")}</div>
        </div>
        ${t.duration ? `<span class="tr-dur">${fmtTime(t.duration)}</span>` : ""}
        <button class="tr-like${liked ? " on" : ""}" data-like-id="${escapeHtml(t.id)}" aria-label="Like">${liked ? "♥" : "♡"}</button>
        <button class="tr-more" aria-label="More options">⋯</button>
      </div>`;
    })
    .join("");
}

function trackCards(listId, items) {
  lists.set(listId, items);
  return items
    .map(
      (t, i) => `<button class="card-tile" data-list="${escapeHtml(listId)}" data-i="${i}">
        <img class="ct-art" src="${escapeHtml(thumbOf(t))}" alt="" loading="lazy">
        <span class="ct-play">${PLAY_SVG}</span>
        <div class="ct-title">${escapeHtml(t.title)}</div>
        <div class="ct-sub">${t.src === "audius" ? BG_PILL : ""}${escapeHtml(t.channel || "")}</div>
      </button>`
    )
    .join("");
}

const genreCard = (g) => `<a class="card-tile" href="#list/genre/${g.id}">
    <div class="ct-art genre-art" style="background:linear-gradient(135deg, ${g.color}, #1c1626)">${g.emoji}</div>
    <div class="ct-title">${escapeHtml(g.name)}</div>
  </a>`;

function playlistArt(p) {
  const thumbs = p.tracks.slice(0, 4).map(thumbOf);
  if (thumbs.length >= 4) return `<div class="mosaic">${thumbs.map((s) => `<img src="${escapeHtml(s)}" alt="">`).join("")}</div>`;
  if (thumbs.length) return `<img src="${escapeHtml(thumbs[0])}" alt="">`;
  return "🎵";
}

function refreshLikeIcons() {
  $$("[data-like-id]").forEach((b) => {
    const on = Lib.isLiked(b.dataset.likeId);
    b.classList.toggle("on", on);
    b.textContent = on ? "♥" : "♡";
  });
  const t = currentTrack();
  const on = !!t && Lib.isLiked(t.id);
  [$("#likeBtn"), $("#miniLike")].forEach((b) => {
    b.classList.toggle("on", on);
    b.textContent = on ? "♥" : "♡";
  });
}

function refreshPlayingRows() {
  const cur = currentTrack();
  $$(".track-row").forEach((r) => {
    const t = lists.get(r.dataset.list)?.[+r.dataset.i];
    r.classList.toggle("playing", !!(cur && t && t.id === cur.id));
  });
}

function toggleLike(track) {
  if (!track) return;
  const on = Lib.toggleLike(track);
  toast(on ? "Added to Liked Songs ♥" : "Removed from Liked Songs");
}

// ═════════════════════════════════════════════════════════════
//  ACTION SHEET
// ═════════════════════════════════════════════════════════════
let sheetActions = [];
function openSheet({ title, sub = "", thumb = "", options = [], input = null }) {
  sheetActions = options.map((o) => o.onClick);
  $("#sheetHead").innerHTML = `${thumb ? `<img src="${escapeHtml(thumb)}" alt="">` : ""}
    <div><div class="sh-title">${escapeHtml(title)}</div>${sub ? `<div class="sh-sub">${escapeHtml(sub)}</div>` : ""}</div>`;
  $("#sheetBody").innerHTML =
    (input
      ? `<form id="sheetForm"><input type="text" id="sheetInput" maxlength="60" placeholder="${escapeHtml(input.placeholder || "")}" value="${escapeHtml(input.value || "")}"><button class="btn btn-primary" type="submit">${escapeHtml(input.submit || "Save")}</button></form>`
      : "") +
    options
      .map((o, i) => `<button class="sheet-opt${o.danger ? " danger" : ""}" data-opt="${i}"><span>${o.icon || ""}</span>${escapeHtml(o.label)}</button>`)
      .join("");
  $("#sheet").classList.remove("hidden");
  if (input) {
    const inp = $("#sheetInput");
    setTimeout(() => inp.focus(), 50);
    $("#sheetForm").addEventListener("submit", (e) => {
      e.preventDefault();
      if (!inp.value.trim()) return inp.focus();
      closeSheet();
      input.onSubmit(inp.value.trim());
    });
  }
}
function closeSheet() {
  $("#sheet").classList.add("hidden");
  sheetActions = [];
}

function openTrackSheet(item, ctx = {}) {
  if (!item) return;
  const liked = Lib.isLiked(item.id);
  const opts = [];
  if (!ctx.queueKey) opts.push({ icon: "▶", label: "Play now", onClick: () => playItems([item], 0, ctx.context || "") });
  opts.push(
    { icon: "⏭", label: "Play next", onClick: () => addTracks([item], "next") },
    { icon: "➕", label: "Add to queue", onClick: () => addTracks([item], "end") },
    { icon: liked ? "💔" : "♥", label: liked ? "Remove from Liked Songs" : "Add to Liked Songs", onClick: () => toggleLike(item) },
    { icon: "📃", label: "Add to playlist…", onClick: () => setTimeout(() => openPlaylistPicker([item]), 0) }
  );
  if (ctx.playlistId) {
    opts.push({ icon: "🗑", label: "Remove from this playlist", danger: true, onClick: () => { Lib.removeFromPlaylist(ctx.playlistId, item.id); toast("Removed from playlist"); } });
  }
  if (ctx.queueKey && canControl()) {
    opts.push({ icon: "✕", label: "Remove from queue", danger: true, onClick: () => removeTrack(ctx.queueKey) });
  }
  opts.push({ icon: "🔗", label: "Share song", onClick: () => shareLink(`https://youtu.be/${item.id}`, item.title) });
  openSheet({ title: item.title, sub: item.channel, thumb: thumbOf(item), options: opts });
}

function openPlaylistPicker(items) {
  const pls = Lib.playlists();
  openSheet({
    title: "Add to playlist",
    sub: items.length > 1 ? `${songs(items.length)}` : items[0].title,
    options: [
      { icon: "＋", label: "New playlist", onClick: () => setTimeout(() => newPlaylistSheet(items), 0) },
      ...pls.map((p) => ({
        icon: "📃",
        label: `${p.name} (${p.tracks.length})`,
        onClick: () => {
          const added = items.filter((it) => Lib.addToPlaylist(p.id, it)).length;
          toast(added ? `Added to ${p.name} ✓` : `Already in ${p.name}`);
        },
      })),
    ],
  });
}

function newPlaylistSheet(items = []) {
  openSheet({
    title: "New playlist",
    input: {
      placeholder: "Playlist name",
      value: `My Playlist #${Lib.playlists().length + 1}`,
      submit: "Create",
      onSubmit: (name) => {
        const p = Lib.createPlaylist(name, items);
        toast(`Created "${p.name}" ✓`);
        location.hash = `#list/pl/${p.id}`;
      },
    },
  });
}

// ═════════════════════════════════════════════════════════════
//  ROUTER + VIEWS
// ═════════════════════════════════════════════════════════════
let currentRoute = "";

function route() {
  const hash = decodeURIComponent(location.hash.slice(1)) || "home";
  const [name, ...rest] = hash.split("/");
  const view = ["home", "search", "library", "list", "together", "now"].includes(name) ? name : "home";
  const changed = hash !== currentRoute;
  currentRoute = hash;

  $$(".view").forEach((v) => v.classList.toggle("hidden", v.id !== "view-" + view));
  const navName = view === "list" ? "library" : view === "now" ? "" : view;
  $$("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === navName));
  $$(".side-pl").forEach((a) => a.classList.toggle("active", a.getAttribute("href") === "#" + hash));
  document.body.classList.toggle("now-open", view === "now");
  renderMini();

  if (view === "home") renderHome();
  else if (view === "search") renderSearchView();
  else if (view === "library") renderLibrary();
  else if (view === "list") renderCollection(rest[0], rest.slice(1).join("/"));
  else if (view === "together") renderTogether();
  else if (view === "now") setTab(activeTab);

  if (changed) window.scrollTo(0, 0);
}

function refreshView() {
  const [name, ...rest] = (decodeURIComponent(location.hash.slice(1)) || "home").split("/");
  if (name === "home" || !name) renderHome();
  else if (name === "library") renderLibrary();
  else if (name === "list" && (rest[0] === "liked" || rest[0] === "pl" || rest[0] === "history")) renderCollection(rest[0], rest.slice(1).join("/"));
  renderSidebar();
  refreshLikeIcons();
}

// ── Home ──
let trendingItems = null;

function renderHome() {
  const h = new Date().getHours();
  const greet = h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
  $("#greeting").textContent = me.name ? `${greet}, ${me.name}` : greet;

  const hist = Lib.history();
  const pls = Lib.playlists();
  const quick = [
    `<a class="quick-tile" href="#list/liked"><div class="qt-art lib-art liked">♥</div><span>Liked Songs</span></a>`,
    ...pls.slice(0, 2).map((p) => `<a class="quick-tile" href="#list/pl/${escapeHtml(p.id)}"><div class="qt-art lib-art">${playlistArt(p)}</div><span>${escapeHtml(p.name)}</span></a>`),
  ];
  lists.set("quick", hist);
  hist.slice(0, 6 - quick.length).forEach((t, i) =>
    quick.push(`<button class="quick-tile" data-list="quick" data-i="${i}"><img class="qt-art" src="${escapeHtml(thumbOf(t))}" alt=""><span>${escapeHtml(t.title)}</span></button>`)
  );
  if (quick.length < 6) {
    Search.GENRES.slice(0, 6 - quick.length).forEach((g) =>
      quick.push(`<a class="quick-tile" href="#list/genre/${g.id}"><div class="qt-art" style="background:${g.color}">${g.emoji}</div><span>${escapeHtml(g.name)}</span></a>`)
    );
  }
  $("#quickGrid").innerHTML = quick.join("");

  $("#roomCta").classList.toggle("hidden", inRoom());
  $("#shelfRecent").classList.toggle("hidden", !hist.length);
  $("#recentRow").innerHTML = trackCards("history-row", hist.slice(0, 12));
  $("#genreRow").innerHTML = Search.GENRES.map(genreCard).join("");
  $("#shelfPlaylists").classList.toggle("hidden", !pls.length);
  $("#playlistRow").innerHTML = pls
    .map((p) => `<a class="card-tile" href="#list/pl/${escapeHtml(p.id)}"><div class="ct-art lib-art">${playlistArt(p)}</div><div class="ct-title">${escapeHtml(p.name)}</div><div class="ct-sub">${songs(p.tracks.length)}</div></a>`)
    .join("");

  if (trendingItems) $("#trendingRow").innerHTML = trackCards("trending", trendingItems.slice(0, 15));
  else loadTrending();
  if (freeItems) $("#freeRow").innerHTML = trackCards("free", freeItems.slice(0, 15));
  else loadFree();
}

let freeItems = null;
async function loadFree() {
  try {
    freeItems = await Search.audiusTrending();
    if (!$("#view-home").classList.contains("hidden")) $("#freeRow").innerHTML = trackCards("free", freeItems.slice(0, 15));
  } catch (e) {
    $("#freeRow").innerHTML = `<div class="row-msg">${escapeHtml(e.message)}</div>`;
  }
}

async function loadTrending() {
  try {
    trendingItems = await Search.trending();
    if (!$("#view-home").classList.contains("hidden")) $("#trendingRow").innerHTML = trackCards("trending", trendingItems.slice(0, 15));
  } catch (e) {
    $("#trendingRow").innerHTML = `<div class="row-msg">${escapeHtml(e.message)}</div>`;
  }
}

// ── Search ──
let searchToken = 0;
let searchSrc = store.get("searchSrc", "yt"); // "yt" | "audius"

function setSearchSrc(src) {
  searchSrc = src;
  store.set("searchSrc", src);
  $$("#srcTabs [data-src]").forEach((b) => b.classList.toggle("active", b.dataset.src === src));
  $("#searchInput").placeholder = src === "audius" ? "Search free music (keeps playing with screen off)" : "Songs, artists, or paste a YouTube link";
  $("#srcHint").classList.toggle("hidden", src !== "audius");
}

function renderSearchView() {
  if (!$("#genreGrid").childElementCount) {
    $("#genreGrid").innerHTML = Search.GENRES.map(
      (g) => `<a class="genre-tile" href="#list/genre/${g.id}" style="background:${g.color}">${escapeHtml(g.name)}<span class="g-emoji">${g.emoji}</span></a>`
    ).join("");
  }
  if (!$("#searchInput").value) setTimeout(() => $("#searchInput").focus({ preventScroll: true }), 50);
}

function setSearchBusy(html) {
  $("#searchResults").innerHTML = html;
  $("#browseAll").classList.toggle("hidden", !!html);
}

async function handleSearch(query) {
  query = query.trim();
  $("#searchClear").classList.toggle("hidden", !query);
  if (!query) return setSearchBusy("");
  const token = ++searchToken;
  const vid = extractVideoId(query);
  const list = extractPlaylistId(query);

  if (list && !vid) {
    return setSearchBusy(
      `<div class="import-bar"><span>📃 Playlist link detected</span><span><button class="chip-btn" data-import="${escapeHtml(list)}" data-mode="queue">Add to queue</button> <button class="chip-btn" data-import="${escapeHtml(list)}" data-mode="save">Save</button></span></div>`
    );
  }
  if (!vid && query.length < 2) return;
  setSearchBusy('<div class="search-msg">Searching…</div>');
  try {
    const useFree = searchSrc === "audius" && !vid;
    const items = vid ? [await Search.videoDetails(vid)] : useFree ? await Search.audiusSearch(query) : await Search.searchVideos(query);
    if (token !== searchToken) return;
    if (!items.length) return setSearchBusy(`<div class="search-msg">No results — try another search${useFree ? ' or switch to <b>YouTube</b>' : ""}</div>`);
    setSearchBusy(
      (list ? `<div class="import-bar"><span>This song is part of a playlist</span><button class="chip-btn" data-import="${escapeHtml(list)}" data-mode="queue">Add playlist to queue</button></div>` : "") +
        `<h2 class="section-title">${vid ? "From link" : useFree ? "Free songs · screen-off playback" : "Songs"}</h2>` +
        trackRows("search", items)
    );
  } catch (e) {
    if (token !== searchToken) return;
    // YouTube fail (quota/key) → free music ka raasta dikhao
    const offer = searchSrc === "yt" && !vid ? `<br><button class="chip-btn mt" data-try-free>Search free music instead</button>` : "";
    setSearchBusy(`<div class="search-msg">${escapeHtml(e.message)}${offer}</div>`);
  }
}

async function importPlaylist(listId, mode, btn) {
  btn.disabled = true;
  btn.textContent = "Importing…";
  try {
    const items = await Search.playlistItems(listId);
    if (!items.length) throw new Error("Playlist is empty or private");
    if (mode === "save") {
      const p = Lib.createPlaylist(`Imported playlist`, items);
      toast(`Saved ${songs(items.length)} ✓`);
      location.hash = `#list/pl/${p.id}`;
    } else await addTracks(items, "end");
    $("#searchInput").value = "";
    handleSearch("");
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
    btn.textContent = "Retry";
  }
}

// ── Library ──
function renderSyncCard() {
  const code = Lib.syncCode();
  const st = Lib.syncStatus();
  const box = $("#syncCard");
  if (!code) {
    box.innerHTML = `<div class="sync-card">
      <div class="sync-head"><span class="sync-ico">☁️</span><div><strong>Sync across devices</strong><small>Liked songs &amp; playlists on your phone and laptop — no login needed.</small></div></div>
      <div class="sync-actions"><button class="chip-btn" data-sync="on">Turn on sync</button><button class="chip-btn ghost" data-sync="enter">I have a code</button></div>
    </div>`;
    return;
  }
  const label = { synced: "Synced ✓", connecting: "Connecting…", error: "Offline — will sync later", off: "" }[st] || "";
  box.innerHTML = `<div class="sync-card on">
    <div class="sync-head"><span class="sync-ico">☁️</span><div><strong>Sync is on</strong><small>${escapeHtml(label)}</small></div></div>
    <div class="sync-code">${escapeHtml(Lib.formatSyncCode(code))}</div>
    <small class="muted-sm">Open the link on your other device (or enter this code there). Keep it private — anyone with it can edit your library.</small>
    <div class="sync-actions"><button class="chip-btn" data-sync="share">Share link to my other device</button><button class="chip-btn ghost" data-sync="off">Turn off</button></div>
  </div>`;
}

async function turnOnSync(code, { ask = false } = {}) {
  if (ask && !confirm("Link this device to that library? Songs on both devices will be merged.")) return;
  try {
    const { hadRemote } = await Lib.enableSync(code);
    toast(hadRemote ? "Linked! Libraries merged ☁️" : "Sync on ☁️ — now open the link on your other device", 3500);
  } catch (e) {
    toast(e.message || "Couldn't turn on sync — check your connection");
  }
  renderSyncCard();
}

function syncAction(act) {
  if (act === "on") return turnOnSync(Lib.newSyncCode());
  if (act === "enter")
    return openSheet({
      title: "Enter sync code",
      sub: "From your other device: Library → Sync is on",
      input: { placeholder: "XXXX-XXXX-XXXX-XXXX-XXXX", submit: "Link", onSubmit: (c) => turnOnSync(c) },
    });
  if (act === "share") {
    const url = new URL(location.origin + location.pathname);
    url.searchParams.set("sync", Lib.syncCode());
    return shareLink(url.toString(), "My Sync Suno library");
  }
  if (act === "off" && confirm("Turn off sync on this device? Your songs stay on this device.")) {
    Lib.disableSync();
    renderSyncCard();
  }
}

function renderLibrary() {
  renderSyncCard();
  const pls = Lib.playlists();
  const liked = Lib.liked();
  const hist = Lib.history();
  $("#libraryList").innerHTML =
    `<a class="lib-item" href="#list/liked"><div class="lib-art liked">♥</div><div><div class="lib-name">Liked Songs</div><div class="lib-sub">Playlist · ${songs(liked.length)}</div></div></a>` +
    `<a class="lib-item" href="#list/history"><div class="lib-art history">🕘</div><div><div class="lib-name">Recently played</div><div class="lib-sub">${songs(hist.length)}</div></div></a>` +
    pls
      .map((p) => `<a class="lib-item" href="#list/pl/${escapeHtml(p.id)}"><div class="lib-art">${playlistArt(p)}</div><div><div class="lib-name">${escapeHtml(p.name)}</div><div class="lib-sub">Playlist · ${songs(p.tracks.length)}</div></div></a>`)
      .join("") +
    (pls.length ? "" : `<div class="empty-state">Create a playlist to keep your favourite songs together.<br>Tap <b>⋯</b> on any song → <b>Add to playlist</b>.</div>`);
}

function renderSidebar() {
  $("#sidePlaylists").innerHTML = Lib.playlists()
    .map((p) => `<a class="side-pl" href="#list/pl/${escapeHtml(p.id)}"><span class="pl-dot">🎵</span>${escapeHtml(p.name)}</a>`)
    .join("");
}

// ── Collection (liked / history / playlist / genre / trending) ──
let collection = { items: [], name: "", playlistId: null };
let collectionToken = 0;

async function renderCollection(type, id) {
  const token = ++collectionToken;
  const art = $("#listArt");
  let kind = "Playlist", title = "", sub = "", items = [], artHtml = "🎵", artStyle = "", loadError = null;
  collection.playlistId = null;
  $("#listMenu").classList.add("hidden");

  if (type === "liked") {
    items = Lib.liked();
    title = "Liked Songs";
    artHtml = "♥";
    artStyle = "background:linear-gradient(135deg,#6c47ff,#c9b8ff);color:#fff";
  } else if (type === "history") {
    items = Lib.history();
    title = "Recently played";
    kind = "History";
    artHtml = "🕘";
    artStyle = "background:linear-gradient(135deg,#1f8a70,#6fcf97)";
  } else if (type === "pl") {
    const p = Lib.getPlaylist(id);
    if (!p) {
      location.hash = "#library";
      return;
    }
    items = p.tracks;
    title = p.name;
    artHtml = playlistArt(p);
    collection.playlistId = p.id;
    $("#listMenu").classList.remove("hidden");
  } else if (type === "genre" || type === "trending") {
    const g = Search.GENRES.find((x) => x.id === id);
    kind = type === "genre" ? "Mood & genre" : "Chart";
    title = type === "genre" ? g?.name || "Genre" : "Trending music";
    artHtml = type === "genre" ? g?.emoji || "🎵" : "📈";
    artStyle = `background:linear-gradient(135deg, ${type === "genre" ? g?.color || "#9b8cff" : "#e8654a"}, #1c1626)`;
    $("#listTracks").innerHTML = '<div class="search-msg">Loading…</div>';
    try {
      items = type === "genre" ? (g ? await Search.genreTracks(g) : []) : await Search.trending();
    } catch (e) {
      loadError = e.message;
    }
    if (token !== collectionToken) return;
  }

  const total = items.reduce((s, t) => s + (t.duration || 0), 0);
  sub = `${songs(items.length)}${total ? ` · ${fmtTime(total)}` : ""}`;
  collection = { ...collection, items, name: title };
  $("#listKind").textContent = kind;
  $("#listTitle").textContent = title;
  $("#listSub").textContent = sub;
  art.innerHTML = artHtml;
  art.style.cssText = artStyle;
  const hasItems = items.length > 0;
  ["#listPlay", "#listShuffle", "#listQueueAll"].forEach((s) => ($(s).disabled = !hasItems));
  if (hasItems) $("#listTracks").innerHTML = trackRows("collection", items, { numbered: true });
  else if (loadError) $("#listTracks").innerHTML = `<div class="search-msg">${escapeHtml(loadError)}</div>`;
  else {
    $("#listTracks").innerHTML = `<div class="empty-state">${
      type === "liked" ? "Songs you like will appear here.<br>Tap ♡ on any song." : type === "pl" ? 'This playlist is empty.<br>Find songs in <a href="#search">Search</a> and tap ⋯ → Add to playlist.' : "Nothing here yet."
    }</div>`;
  }
}

function openPlaylistMenu() {
  const p = Lib.getPlaylist(collection.playlistId);
  if (!p) return;
  openSheet({
    title: p.name,
    sub: `${songs(p.tracks.length)}`,
    options: [
      {
        icon: "✏️", label: "Rename", onClick: () => setTimeout(() => openSheet({
          title: "Rename playlist",
          input: { value: p.name, submit: "Save", onSubmit: (n) => Lib.renamePlaylist(p.id, n) },
        }), 0),
      },
      { icon: "🗑", label: "Delete playlist", danger: true, onClick: () => {
        if (!confirm(`Delete "${p.name}"?`)) return;
        Lib.deletePlaylist(p.id);
        toast("Playlist deleted");
        location.hash = "#library";
      } },
    ],
  });
}

// ── Together ──
function renderTogether() {
  $("#togetherOut").classList.toggle("hidden", inRoom());
  $("#togetherIn").classList.toggle("hidden", !inRoom());
  if (!inRoom()) {
    $("#nameInput").value = $("#nameInput").value || me.name || "";
    $("#carryRow").classList.toggle("hidden", !queue.length);
    renderRecent();
  } else renderMembers();
}

// ═════════════════════════════════════════════════════════════
//  PLAYER UI RENDERING
// ═════════════════════════════════════════════════════════════
const PLAY_ICON = '<path d="M8 5v14l11-7z"/>';
const PAUSE_ICON = '<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>';

function renderNowPlaying() {
  const t = currentTrack();
  const playing = isPlaying();
  $$(".play-svg").forEach((s) => (s.innerHTML = playing ? PAUSE_ICON : PLAY_ICON));
  $("#playBtn").setAttribute("aria-label", playing ? "Pause" : "Play");
  $("#miniPlay").setAttribute("aria-label", playing ? "Pause" : "Play");

  const img = $("#artImg");
  if (t) {
    $("#trackTitle").textContent = t.title;
    $("#trackSub").textContent = [t.channel, inRoom() && t.addedBy && `added by ${t.addedBy}`].filter(Boolean).join(" · ");
    const art = thumbOf(t);
    if (img.dataset.src !== art) {
      img.dataset.src = art;
      img.src = art;
      $("#miniThumb").src = art;
    }
    img.classList.remove("hidden");
    $("#artPlaceholder").classList.add("hidden");
    $("#miniTitle").textContent = t.title;
    $("#miniSub").textContent = inRoom() ? `🎧 Room ${code} · ${t.channel || ""}` : t.channel || "";
    document.title = `${playing ? "▶ " : ""}${t.title} · Sync Suno`;
  } else {
    $("#trackTitle").textContent = queue.length ? "Press play to start" : "Nothing playing";
    $("#trackSub").textContent = queue.length ? `${songs(queue.length)} in queue` : "Pick a song from Home or Search";
    img.classList.add("hidden");
    img.dataset.src = "";
    $("#artPlaceholder").classList.remove("hidden");
    document.title = "Sync Suno — Music, together";
  }
  // Imaandaar note: YouTube gaane screen lock pe ruk jaate hain (mobile)
  $("#bgNote").classList.toggle("hidden", !(t && t.src !== "audius" && matchMedia("(hover: none)").matches));
  $("#nowContext").textContent = inRoom() ? `Listening together · ${code}` : playContext ? `Playing from ${playContext}` : "Now playing";

  const locked = !canControl();
  ["#prevBtn", "#playBtn", "#nextBtn", "#shuffleBtn", "#repeatBtn", "#miniPrev", "#miniNext"].forEach((s) => ($(s).disabled = locked));
  $("#miniPlay").disabled = locked && !localHold;
  if (localHold) $("#playBtn").disabled = false;
  $("#lockNote").classList.toggle("hidden", !meta.locked || !inRoom());

  renderMini();
  refreshLikeIcons();
  refreshPlayingRows();
  updateMediaSession(t, playing);
}

function renderMini() {
  const show = !!currentTrack() || queue.length > 0;
  $("#miniPlayer").classList.toggle("hidden", !show);
}

function renderRoomUI() {
  const r = inRoom();
  $("#syncStatus").classList.toggle("hidden", !r);
  $("#reactionsBar").classList.toggle("hidden", !r);
  $("#chatTab").classList.toggle("hidden", !r);
  $("#roomBadge").classList.toggle("hidden", !r);
  if (!r && activeTab === "chat") setTab("queue");
}

function renderSettings() {
  $("#shuffleBtn").classList.toggle("on", !!settings.shuffle);
  $("#repeatBtn").classList.toggle("on", settings.repeat !== "off");
  $("#repeatOne").classList.toggle("hidden", settings.repeat !== "one");
  $("#repeatBtn").title = { off: "Repeat: off", all: "Repeat: all", one: "Repeat: one" }[settings.repeat];
}

function renderQueue() {
  const list = $("#queueList");
  const ci = currentIndex();
  $("#queueCount").textContent = queue.length;
  $("#queueEmpty").classList.toggle("hidden", queue.length > 0);
  $("#clearQueueBtn").classList.toggle("hidden", queue.length < 2 || !canControl());
  $("#saveQueueBtn").classList.toggle("hidden", !queue.length);
  const upcoming = ci >= 0 ? queue.length - ci - 1 : queue.length;
  $("#queueSummary").textContent = queue.length ? `${songs(queue.length)} · ${upcoming} up next` : "Empty";

  const ctl = canControl();
  const playing = isPlaying();
  list.innerHTML = queue
    .map((t, i) => {
      const active = i === ci;
      return `
      <div class="q-item${active ? " active" : ""}${ci >= 0 && i < ci ? " played" : ""}" data-key="${escapeHtml(t.key)}">
        <button class="q-main" data-act="play" title="Play">
          <img class="q-thumb" src="${escapeHtml(thumbOf(t))}" alt="" loading="lazy">
          <div class="q-text">
            <div class="q-title">${active ? `<span class="eq${playing ? "" : " paused"}"><i></i><i></i><i></i></span>` : ""}${escapeHtml(t.title)}</div>
            <div class="q-meta">${escapeHtml(t.channel || "")}${inRoom() && t.addedBy ? ` · by ${escapeHtml(t.addedBy)}` : ""}${t.duration ? ` · ${fmtTime(t.duration)}` : ""}</div>
          </div>
        </button>
        <div class="q-actions">
          ${ctl ? `${!active ? `<button data-act="next" title="Play next" aria-label="Play next">⏭</button>` : ""}
          <button data-act="up" title="Move up" aria-label="Move up" ${i === 0 ? "disabled" : ""}>↑</button>
          <button data-act="down" title="Move down" aria-label="Move down" ${i === queue.length - 1 ? "disabled" : ""}>↓</button>` : ""}
          <button data-act="more" title="More" aria-label="More options">⋯</button>
        </div>
      </div>`;
    })
    .join("");
}

function renderMembers() {
  const ids = Object.keys(members);
  $("#peopleCount").textContent = ids.length || 1;
  $("#roomBadgeText").textContent = `${code} · ${ids.length || 1}`;
  const sorted = ids.sort((a, b) => (a === meta.hostId ? -1 : b === meta.hostId ? 1 : (members[a].joinedAt || 0) - (members[b].joinedAt || 0)));
  $("#peopleList").innerHTML = sorted
    .map((id) => {
      const m = members[id];
      return `<div class="person">
        <div class="avatar" style="background:${escapeHtml(m.color || colorFor(id))}">${escapeHtml(initials(m.name))}</div>
        <div class="name">${escapeHtml(m.name || "Guest")}${id === me.id ? ' <span class="muted-sm">(you)</span>' : ""}</div>
        ${id === meta.hostId ? '<span class="tag host">HOST</span>' : ""}
      </div>`;
    })
    .join("");
  $("#hostBox").classList.toggle("hidden", !isHost());
  $("#lockToggle").checked = !!meta.locked;
  $("#currentRoomCode").textContent = code || "—";
}

function renderChatMessage(m) {
  $("#chatList .empty-state")?.remove();
  const list = $("#chatList");
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const mine = m.uid === me.id;
  const time = new Date(m.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const color = escapeHtml(m.color || colorFor(m.uid));
  const el = document.createElement("div");
  el.className = "msg" + (mine ? " mine" : "");
  el.innerHTML = `
    <div class="avatar" style="background:${color}">${escapeHtml(initials(m.name))}</div>
    <div class="bubble">
      ${mine ? "" : `<div class="who" style="color:${color}">${escapeHtml(m.name)}</div>`}
      <div class="txt">${escapeHtml(m.text)}</div>
      <div class="when">${time}</div>
    </div>`;
  list.appendChild(el);
  if (nearBottom || mine) list.scrollTop = list.scrollHeight;
}

function floatEmoji(emoji, name) {
  const layer = $("#reactionLayer");
  if (layer.childElementCount > 25) return;
  const el = document.createElement("div");
  el.className = "float-emoji";
  el.style.left = 10 + Math.random() * 70 + "%";
  el.innerHTML = `${escapeHtml(emoji)}${name ? `<small>${escapeHtml(name)}</small>` : ""}`;
  layer.appendChild(el);
  setTimeout(() => el.remove(), 2700);
}

function setTab(tab) {
  activeTab = tab;
  $$(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.id !== "panel-" + tab));
  if (tab === "chat") {
    unread = 0;
    updateBadge();
    $("#chatList").scrollTop = $("#chatList").scrollHeight;
  }
}

function updateBadge() {
  const b = $("#chatBadge");
  b.textContent = unread > 9 ? "9+" : unread;
  b.classList.toggle("hidden", unread === 0);
}

// ── Progress + sync status (har 250ms) ──
let lastSave = 0;
function tick() {
  if (!session) return;
  const t = currentTrack();
  const dur = Player.isReady() && Player.videoId() ? Player.duration() : t?.duration || 0;
  const pos = localPosition();
  const pct = dur > 0 && t ? Math.min(100, (pos / dur) * 100) : 0;
  if (!dragging) {
    $("#curTime").textContent = fmtTime(t ? pos : 0);
    $("#durTime").textContent = fmtTime(dur);
    $("#progressFill").style.width = pct + "%";
    $("#progressKnob").style.left = pct + "%";
  }
  $("#miniFill").style.width = pct + "%";

  // Sleep timer
  if (sleepAt) Date.now() >= sleepAt ? goToSleep() : renderSleep();
  // Solo: position save karo taaki reload ke baad wahin se chale
  if (!inRoom() && t && Date.now() - lastSave > 3000) {
    lastSave = Date.now();
    session.savePosition(pos);
  }

  if (!inRoom()) return;
  const dot = $("#syncStatus .dot-live");
  let text;
  if (!t) text = queue.length ? "Ready" : "Waiting for a song…";
  else if (localHold) text = "Paused for you (sleep timer)";
  else if (!pb.playing) {
    const who = pb.by && pb.by !== me.id && members[pb.by] ? ` by ${members[pb.by].name}` : "";
    text = `Paused${who}`;
  } else if (Player.state() === STATE.BUFFERING) text = "Buffering…";
  else if (Player.state() !== STATE.PLAYING) text = "Starting…";
  else {
    const drift = pos - expectedPosition();
    text = Math.abs(drift) < 0.6 ? "In sync ✓" : `Off by ${Math.abs(drift).toFixed(1)}s — fixing`;
  }
  $("#syncText").textContent = text;
  dot.classList.toggle("warn", isPlaying() && text !== "In sync ✓");
}

// ═════════════════════════════════════════════════════════════
//  SESSIONS (solo ↔ room)
// ═════════════════════════════════════════════════════════════
function handlers() {
  return {
    onMeta(m) {
      meta = m;
      if (inRoom()) renderMembers();
      renderQueue();
      renderNowPlaying();
    },
    onSettings(s) {
      settings = { repeat: "off", shuffle: false, ...s };
      renderSettings();
    },
    onQueue(q) {
      // Purane rooms ke tracks me "key" nahi hota — stable key bana do
      queue = q.map((t, i) => (t.key ? t : { ...t, key: `legacy-${i}-${t.id}` }));
      renderQueue();
      applyPlayback();
    },
    onPlayback(p) {
      pb = p || { key: null, playing: false, position: 0, updatedAt: Room.serverNow(), seq: 0 };
      renderQueue();
      applyPlayback();
    },
    onMembers(m) {
      if (inRoom() && membersInit) {
        Object.keys(members)
          .filter((id) => !m[id] && id !== me.id)
          .forEach((id) => toast(`${members[id].name} left`));
      }
      members = m;
      membersInit = true;
      if (inRoom()) renderMembers();
    },
    onMemberJoin(m) {
      toast(`${m.name} joined 🎧`);
    },
    onChat(msg) {
      renderChatMessage(msg);
      const viewingChat = activeTab === "chat" && location.hash === "#now";
      if (msg.uid !== me.id && (!viewingChat || document.hidden)) {
        unread++;
        updateBadge();
        if (!viewingChat) toast(`💬 ${msg.name}: ${msg.text.slice(0, 60)}`);
      }
    },
    onReaction(r) {
      if (r.uid !== me.id) floatEmoji(r.emoji, r.name);
    },
  };
}

function resetState() {
  meta = {};
  queue = [];
  pb = null;
  members = {};
  membersInit = false;
  unread = 0;
  localHold = false;
  updateBadge();
  $("#chatList").innerHTML = '<div class="empty-state">Say hi 👋</div>';
}

function startSolo() {
  if (session) session.leave();
  code = null;
  resetState();
  Player.stop();
  session = soloSession(me, handlers());
  renderRoomUI();
}

function readName() {
  const name = $("#nameInput").value.trim().slice(0, 24);
  if (!name) {
    location.hash = "#together";
    setTimeout(() => $("#nameInput").focus(), 50);
    toast("Pehle apna naam daalo 🙂");
    return false;
  }
  me.name = name;
  store.set("me", { id: me.id, name });
  return true;
}

function ensureFirebase() {
  try {
    return Room.initFirebase();
  } catch (e) {
    toast(e.message, 4000);
    return false;
  }
}

async function createRoom() {
  if (!readName() || !ensureFirebase()) return;
  const btn = $("#createRoomBtn");
  btn.disabled = true;
  btn.textContent = "Creating…";
  try {
    const c = await Room.createRoom(me);
    // Solo queue ko room me le chalo (jo gaana chal raha tha, wahin se)
    if ($("#carryQueue").checked && queue.length) {
      const q = queue.map((t) => ({ ...t, addedBy: me.name }));
      await Room.mutateQueue(c, () => q);
      if (pb && pb.key) await Room.setPlayback(c, me, { key: pb.key, position: localPosition(), playing: pb.playing });
    }
    enterRoom(c);
    toast("Room ready! Tap Invite to share the link 🎉", 3500);
  } catch (e) {
    toast(e.message || "Couldn't create room — check your connection");
  } finally {
    btn.disabled = false;
    btn.textContent = "✦ Create Room";
  }
}

async function joinRoom(raw) {
  if (!readName() || !ensureFirebase()) return;
  const c = normalizeCode(raw || "");
  if (c.length < 3) return toast("Enter a valid room code");
  const btn = $("#joinRoomBtn");
  btn.disabled = true;
  try {
    if (!(await Room.roomExists(c))) return toast("Room not found — check the code");
    enterRoom(c);
  } catch {
    toast("Couldn't join — check your connection");
  } finally {
    btn.disabled = false;
  }
}

function enterRoom(c) {
  if (session) session.leave();
  // Solo me jo chal raha tha uski position save kar lo
  resetState();
  Player.stop();
  code = c;
  session = roomSession(c, me, handlers());
  renderRoomUI();
  $("#roomBadgeText").textContent = c;

  const url = new URL(location.href);
  url.searchParams.set("room", c);
  url.hash = "#now";
  history.replaceState({}, "", url);
  saveRecentRoom(c);
  route();
  Player.ready().catch(() => toast("YouTube player couldn't load"));
}

function exitRoom() {
  releaseWakeLock();
  clearTimeout(autoplayTimer);
  $("#tapOverlay").classList.add("hidden");
  $("#artWrap").classList.remove("playing");
  startSolo();
  const url = new URL(location.href);
  url.searchParams.delete("room");
  url.hash = "#together";
  history.replaceState({}, "", url);
  $("#joinRoomBtn").textContent = "Join Room →";
  route();
  toast("Left the room");
}

async function shareLink(url, title) {
  const data = { title: title || "Sync Suno", text: title, url };
  if (navigator.share) {
    try {
      return await navigator.share(data);
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast("Link copied 📋");
  } catch {
    prompt("Copy this link:", url);
  }
}

function shareRoom() {
  const url = new URL(location.origin + location.pathname);
  url.searchParams.set("room", code);
  shareLink(url.toString(), `Come listen with me 🎧 Room ${code}`);
}

function renderRecent() {
  const list = store.get("recentRooms", []);
  $("#recentCard").classList.toggle("hidden", !list.length);
  $("#recentList").innerHTML = list
    .map((r) => `<button class="recent-item" data-code="${escapeHtml(r.code)}"><strong>${escapeHtml(r.code)}</strong><span>${timeAgo(r.at)}</span></button>`)
    .join("");
}

// ═════════════════════════════════════════════════════════════
//  MEDIA SESSION (lock-screen controls) + WAKE LOCK
// ═════════════════════════════════════════════════════════════
function setupMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const set = (a, fn) => {
    try {
      navigator.mediaSession.setActionHandler(a, fn);
    } catch {}
  };
  set("play", () => !isPlaying() && togglePlay());
  set("pause", () => isPlaying() && togglePlay());
  set("previoustrack", prev);
  set("nexttrack", next);
  set("seekto", (d) => d.seekTime != null && seekTo(d.seekTime));
}

let lastMetaKey = null;
function updateMediaSession(t, playing) {
  if (!("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.playbackState = t ? (playing ? "playing" : "paused") : "none";
    if (t && t.key !== lastMetaKey) {
      lastMetaKey = t.key;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title,
        artist: t.channel || "Sync Suno",
        album: inRoom() ? `Room ${code}` : playContext || "Sync Suno",
        artwork: t.thumb ? [{ src: t.thumb, sizes: "480x480" }] : [],
      });
    }
  } catch {}
}

async function requestWakeLock() {
  if (wakeLock || !("wakeLock" in navigator) || document.hidden) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => (wakeLock = null));
  } catch {}
}
function releaseWakeLock() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}

// ═════════════════════════════════════════════════════════════
//  EVENT WIRING
// ═════════════════════════════════════════════════════════════
function wire() {
  window.addEventListener("hashchange", route);

  // ── Global delegated clicks: track rows, cards, likes, "⋯" ──
  document.addEventListener("click", (e) => {
    const likeBtn = e.target.closest("[data-like-id]");
    const holder = e.target.closest("[data-list][data-i]");
    if (!holder) return;
    const items = lists.get(holder.dataset.list) || [];
    const i = +holder.dataset.i;
    const item = items[i];
    if (!item) return;
    if (likeBtn) return toggleLike(item);
    const isCollection = holder.dataset.list === "collection";
    if (e.target.closest(".tr-more")) {
      return openTrackSheet(item, { playlistId: isCollection ? collection.playlistId : null, context: isCollection ? collection.name : "" });
    }
    const ctxName = { collection: collection.name, search: `"${$("#searchInput").value.trim()}"`, trending: "Trending", free: "Free music", "history-row": "Recently played", quick: "Recently played" }[holder.dataset.list] || "";
    playItems(items, i, ctxName);
  });

  $$("[data-new-playlist]").forEach((b) => b.addEventListener("click", () => newPlaylistSheet()));

  // Collection actions
  $("#listPlay").addEventListener("click", () => playItems(collection.items, 0, collection.name, { all: true }));
  $("#listShuffle").addEventListener("click", () => playItems(collection.items, 0, collection.name, { all: true, shuffle: true }));
  $("#listQueueAll").addEventListener("click", () => addTracks(collection.items, "end"));
  $("#listMenu").addEventListener("click", openPlaylistMenu);

  // Sheet
  $("#sheetBody").addEventListener("click", (e) => {
    const b = e.target.closest("[data-opt]");
    if (!b) return;
    const fn = sheetActions[+b.dataset.opt];
    closeSheet();
    fn && fn();
  });
  $("#sheetCancel").addEventListener("click", closeSheet);
  $("#sheet").addEventListener("click", (e) => e.target.id === "sheet" && closeSheet());

  // Together
  $("#createRoomBtn").addEventListener("click", createRoom);
  $("#joinRoomBtn").addEventListener("click", () => joinRoom($("#joinCodeInput").value));
  $("#joinCodeInput").addEventListener("keydown", (e) => e.key === "Enter" && joinRoom(e.target.value));
  $("#nameInput").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const c = $("#joinCodeInput").value.trim();
    c ? joinRoom(c) : createRoom();
  });
  $("#recentList").addEventListener("click", (e) => {
    const b = e.target.closest("[data-code]");
    if (b) joinRoom(b.dataset.code);
  });
  $("#shareBtn").addEventListener("click", shareRoom);
  $("#leaveBtn").addEventListener("click", () => confirm("Leave this room?") && exitRoom());
  $("#lockToggle").addEventListener("change", (e) => {
    if (!isHost()) return;
    session.setLocked(e.target.checked);
    toast(e.target.checked ? "DJ mode on 🔒" : "Everyone can control now 🔓");
  });

  // Player controls (full + mini)
  $("#playBtn").addEventListener("click", togglePlay);
  $("#miniPlay").addEventListener("click", togglePlay);
  $("#nextBtn").addEventListener("click", next);
  $("#miniNext").addEventListener("click", next);
  $("#prevBtn").addEventListener("click", prev);
  $("#miniPrev").addEventListener("click", prev);
  $("#miniOpen").addEventListener("click", () => (location.hash = "#now"));
  $("#nowClose").addEventListener("click", () => (history.length > 1 ? history.back() : (location.hash = "#home")));
  $("#nowMenu").addEventListener("click", () => {
    const t = currentTrack();
    t ? openTrackSheet(t, { queueKey: t.key }) : toast("Nothing playing");
  });
  $("#likeBtn").addEventListener("click", () => toggleLike(currentTrack()));
  $("#miniLike").addEventListener("click", () => toggleLike(currentTrack()));
  $("#sleepBtn").addEventListener("click", openSleepSheet);
  $("#shuffleBtn").addEventListener("click", () => {
    if (!guard()) return;
    session.updateSettings({ shuffle: !settings.shuffle });
    toast(settings.shuffle ? "Shuffle off" : "Shuffle on 🔀");
  });
  $("#repeatBtn").addEventListener("click", () => {
    if (!guard()) return;
    const nextMode = { off: "all", all: "one", one: "off" }[settings.repeat] || "off";
    session.updateSettings({ repeat: nextMode });
    toast({ off: "Repeat off", all: "Repeat queue 🔁", one: "Repeat this song 🔂" }[nextMode]);
  });
  $("#resyncBtn").addEventListener("click", () => {
    localHold = false;
    applyPlayback();
    toast("Resynced ✓");
  });
  $("#tapToListenBtn").addEventListener("click", () => {
    $("#tapOverlay").classList.add("hidden");
    Player.play();
    setTimeout(() => applyPlayback(), 300);
  });

  // Volume (sirf apne device ka)
  const vol = $("#volume");
  vol.value = store.get("volume", 100);
  const applyVol = () => {
    Player.setVolume(+vol.value);
    $("#muteBtn").textContent = +vol.value === 0 ? "🔇" : +vol.value < 50 ? "🔉" : "🔊";
  };
  vol.addEventListener("input", () => {
    store.set("volume", +vol.value);
    Player.unMute();
    applyVol();
  });
  $("#muteBtn").addEventListener("click", () => {
    if (+vol.value === 0) vol.value = store.get("lastVolume", 80) || 80;
    else {
      store.set("lastVolume", +vol.value);
      vol.value = 0;
    }
    store.set("volume", +vol.value);
    applyVol();
  });
  Player.onStateChange((st) => st === STATE.CUED || st === STATE.PLAYING ? applyVol() : null);

  // Progress bar — tap ya drag karke seek
  const bar = $("#progressBar");
  const pctFromEvent = (e) => {
    const r = bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  };
  const preview = (p) => {
    $("#progressFill").style.width = p * 100 + "%";
    $("#progressKnob").style.left = p * 100 + "%";
    $("#curTime").textContent = fmtTime(p * Player.duration());
  };
  bar.addEventListener("pointerdown", (e) => {
    if (!currentTrack() || !Player.duration()) return;
    if (!canControl()) return guard();
    dragging = true;
    bar.classList.add("dragging");
    bar.setPointerCapture(e.pointerId);
    preview(pctFromEvent(e));
  });
  bar.addEventListener("pointermove", (e) => dragging && preview(pctFromEvent(e)));
  bar.addEventListener("pointerup", (e) => {
    if (!dragging) return;
    dragging = false;
    bar.classList.remove("dragging");
    seekTo(pctFromEvent(e) * Player.duration());
  });
  bar.addEventListener("pointercancel", () => {
    dragging = false;
    bar.classList.remove("dragging");
  });

  // Reactions
  $("#reactionsBar").addEventListener("click", (e) => {
    const b = e.target.closest("[data-emoji]");
    if (!b || !inRoom()) return;
    floatEmoji(b.dataset.emoji, "");
    session.sendReaction(b.dataset.emoji);
  });

  // Search
  $("#searchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    $("#searchInput").blur();
    handleSearch($("#searchInput").value);
  });
  $("#searchInput").addEventListener("input", (e) => {
    const v = e.target.value;
    $("#searchClear").classList.toggle("hidden", !v);
    if (!v.trim()) setSearchBusy("");
    // Link paste kiya → turant dikhao (isme search quota nahi lagta)
    else if (extractVideoId(v) || extractPlaylistId(v)) handleSearch(v);
  });
  $("#searchClear").addEventListener("click", () => {
    $("#searchInput").value = "";
    handleSearch("");
    $("#searchInput").focus();
  });
  $("#searchResults").addEventListener("click", (e) => {
    const imp = e.target.closest("[data-import]");
    if (imp) importPlaylist(imp.dataset.import, imp.dataset.mode, imp);
    if (e.target.closest("[data-try-free]")) {
      setSearchSrc("audius");
      handleSearch($("#searchInput").value);
    }
  });

  // Tabs
  $$(".tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

  // Queue item actions
  $("#queueList").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn || btn.disabled) return;
    const key = btn.closest(".q-item").dataset.key;
    const t = queue.find((x) => x.key === key);
    ({
      play: () => (pb && pb.key === key ? togglePlay() : playKey(key)),
      next: () => playNextTrack(key),
      up: () => moveTrack(key, -1),
      down: () => moveTrack(key, 1),
      more: () => openTrackSheet(t, { queueKey: key }),
    })[btn.dataset.act]();
  });
  $("#clearQueueBtn").addEventListener("click", clearUpcoming);
  $("#saveQueueBtn").addEventListener("click", () => newPlaylistSheet(queue));

  // Chat
  $("#chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("#chatInput");
    if (!input.value.trim()) return;
    session.sendChat(input.value);
    input.value = "";
  });

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#sheet").classList.contains("hidden")) return closeSheet();
    if (!session || e.target.matches("input, textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!$("#sheet").classList.contains("hidden")) return;
    const k = e.key.toLowerCase();
    if (k === " ") {
      e.preventDefault();
      togglePlay();
    } else if (k === "n") next();
    else if (k === "p") prev();
    else if (k === "l") toggleLike(currentTrack());
    else if (k === "arrowright") seekTo(localPosition() + 10);
    else if (k === "arrowleft") seekTo(localPosition() - 10);
    else if (k === "/") {
      e.preventDefault();
      location.hash = "#search";
    }
  });

  // Tab wapas aaya → turant resync (mobile browsers background me throttle karte hain)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (!inRoom() && currentTrack()) session.savePosition(localPosition());
      return;
    }
    applyPlayback();
    if (isPlaying()) requestWakeLock();
  });
  window.addEventListener("pagehide", () => !inRoom() && currentTrack() && session.savePosition(localPosition()));

  Player.onStateChange(onPlayerState);
  Lib.onChange(refreshView);
  Lib.onSyncStatus(() => currentRoute === "library" && renderSyncCard());
  $("#syncCard").addEventListener("click", (e) => {
    const b = e.target.closest("[data-sync]");
    if (b) syncAction(b.dataset.sync);
  });
  $("[data-go-free]").addEventListener("click", () => setSearchSrc("audius"));
  $("#srcTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-src]");
    if (!b) return;
    setSearchSrc(b.dataset.src);
    if ($("#searchInput").value.trim()) handleSearch($("#searchInput").value);
    else $("#searchInput").focus();
  });
}

// ═════════════════════════════════════════════════════════════
//  BOOT
// ═════════════════════════════════════════════════════════════
function boot() {
  wire();
  setupMediaSession();
  renderSidebar();
  renderSleep();
  $("#nameInput").value = me.name || "";

  startSolo();
  setInterval(tick, 250);
  setInterval(() => inRoom() && isPlaying() && applyPlayback(true), SYNC.checkInterval);

  setSearchSrc(searchSrc);
  Lib.resumeSync();
  // Doosre device se "sync" link aaya?
  const syncParam = new URLSearchParams(location.search).get("sync");
  if (syncParam) {
    const url = new URL(location.href);
    url.searchParams.delete("sync");
    url.hash = "#library";
    history.replaceState({}, "", url);
    setTimeout(() => turnOnSync(syncParam, { ask: Lib.syncCode() !== Lib.normalizeSyncCode(syncParam) }), 300);
  }

  // Invite link se aaye ho?
  const roomParam = new URLSearchParams(location.search).get("room");
  if (roomParam) {
    const c = normalizeCode(roomParam);
    $("#joinCodeInput").value = c;
    $("#joinRoomBtn").textContent = `Join ${c} →`;
    if (me.name) joinRoom(c);
    else {
      location.hash = "#together";
      setTimeout(() => $("#nameInput").focus(), 100);
      toast("Apna naam daalo aur Join dabao 🎧", 3500);
    }
  }
  route();

  // Connection badge (sirf room me matlab rakhta hai)
  try {
    if (Room.initFirebase()) {
      let everConnected = false;
      Room.onConnectionChange((ok) => {
        if (ok) everConnected = true;
        $("#netBadge").classList.toggle("hidden", ok || !everConnected || !inRoom());
      });
    }
  } catch {}

  // Player thoda baad me load karo — pehla play turant ho
  setTimeout(() => Player.ready().catch(() => {}), 1500);

  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
}

boot();
