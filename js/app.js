// ─────────────────────────────────────────────────────────────
//  Sync Suno — main controller
//
//  Flow samjho:
//   1. User button dabata hai  →  hum Firebase me "playback" likhte hain
//   2. Firebase sab devices ko (humein bhi) naya playback bhejta hai
//   3. applyPlayback() player ko us state pe le aata hai
//  Isliye har device exactly same tarah behave karta hai, aur
//  "kaun kisko follow kare" wala jhagda hi nahi hota.
// ─────────────────────────────────────────────────────────────
import { SYNC } from "./config.js";
import * as Player from "./player.js";
import * as Room from "./room.js";
import * as Search from "./search.js";
import {
  $, $$, toast, fmtTime, escapeHtml, extractVideoId, extractPlaylistId, normalizeCode,
  colorFor, initials, store, getMe, saveRecentRoom, timeAgo,
} from "./utils.js";

const { STATE } = Player;

// ── State ─────────────────────────────────────────────────────
const me = getMe();
me.color = colorFor(me.id);

let code = null;
let leaveRoom = null;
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

// ── Derived helpers ───────────────────────────────────────────
const currentIndex = () => (pb && pb.key ? queue.findIndex((t) => t.key === pb.key) : -1);
const currentTrack = () => queue[currentIndex()] || null;
const isHost = () => meta.hostId === me.id;
const canControl = () => !meta.locked || isHost();

/** Room ke hisaab se gaana abhi kis second pe hona chahiye */
function expectedPosition() {
  if (!pb) return 0;
  if (!pb.playing) return pb.position || 0;
  return (pb.position || 0) + (Room.serverNow() - pb.updatedAt) / 1000;
}

/** Is device pe abhi asli position (player se), warna room ka expected */
function localPosition() {
  const t = currentTrack();
  return t && Player.isReady() && Player.videoId() === t.id ? Player.time() : expectedPosition();
}

function guard() {
  if (canControl()) return true;
  toast("🔒 DJ mode is on — only the host can control playback");
  return false;
}

const setPlayback = (patch) => Room.setPlayback(code, me, patch).catch(() => toast("Couldn't sync — check your connection"));

// ═════════════════════════════════════════════════════════════
//  SYNC ENGINE
// ═════════════════════════════════════════════════════════════
async function applyPlayback(fromTimer = false) {
  const track = currentTrack();
  renderNowPlaying();
  if (!track) {
    if (Player.isReady() && Player.videoId()) Player.stop();
    return;
  }
  try {
    await Player.ready();
  } catch {
    toast("YouTube player couldn't load — check your internet");
    return;
  }
  // await ke dauran state badal gayi ho sakti hai
  if (currentTrack() !== track) return;

  const want = expectedPosition();

  // 1) Galat gaana loaded hai → sahi wala load karo
  if (Player.videoId() !== track.id) {
    Player.load(track.id, want, pb.playing);
    if (pb.playing) watchAutoplay();
    return;
  }

  const st = Player.state();
  // Timer se aaye ho aur gaana khatam/buffer ho raha hai → chhed-chhaad mat karo
  if (fromTimer && (st === STATE.ENDED || st === STATE.BUFFERING)) return;

  if (pb.playing) {
    if (st !== STATE.PLAYING && st !== STATE.BUFFERING) {
      Player.seek(want);
      Player.play();
      watchAutoplay();
    } else if (st === STATE.PLAYING && Math.abs(Player.time() - want) > SYNC.tolerance) {
      Player.seek(want);
    }
  } else {
    if (st === STATE.PLAYING || st === STATE.BUFFERING) Player.pause();
    const off = Math.abs(Player.time() - pb.position) > SYNC.tolerance;
    if (off) {
      // CUED/ENDED state me seekTo() gaana chala deta hai — isliye re-cue karo
      if (st === STATE.CUED || st === STATE.UNSTARTED || st === STATE.ENDED) Player.load(track.id, pb.position, false);
      else Player.seek(pb.position);
    }
  }
}

/** Browser ne autoplay block kiya? To "Tap to listen" dikhao */
function watchAutoplay() {
  clearTimeout(autoplayTimer);
  autoplayTimer = setTimeout(() => {
    if (!pb || !pb.playing || !currentTrack()) return;
    const st = Player.state();
    if (st !== STATE.PLAYING && st !== STATE.BUFFERING && st !== STATE.ENDED) {
      $("#tapOverlay").classList.remove("hidden");
    }
  }, 2500);
}

function onPlayerState(st, errCode) {
  if (st === "error") {
    // 100 = video hata diya gaya, 101/150 = owner ne embedding band ki hai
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

/** Gaana khatam → agla. Saare devices try karte hain, transaction sirf ek ko jeetne deta hai. */
function onTrackEnded() {
  if (!pb || !code) return;
  let patch;
  if (settings.repeat === "one") {
    patch = { position: 0, playing: true };
  } else {
    const k = nextKey(true);
    patch = k ? { key: k, position: 0, playing: true } : { position: 0, playing: false };
  }
  Room.advancePlayback(code, me, pb.seq, patch).catch(() => {});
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
  return auto ? null : undefined; // undefined = manual next at end
}

// ═════════════════════════════════════════════════════════════
//  USER ACTIONS
// ═════════════════════════════════════════════════════════════
async function togglePlay() {
  if (!code || !guard()) return;
  const track = currentTrack();
  if (!track) {
    if (queue.length) return playKey(queue[0].key);
    return toast("Add a song first 🎵");
  }
  if (pb.playing) {
    const pos = localPosition();
    Player.pause(); // turant feel ho
    setPlayback({ playing: false, position: pos });
  } else {
    Player.play(); // user ke tap ke andar hi play → autoplay block nahi hota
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
  if (k === undefined || k === null) return toast("End of queue");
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

async function addTracks(items, mode = "end") {
  if (!items.length) return;
  const tracks = items.map((it) => Room.makeTrack(it, me));
  const wasIdle = !currentTrack();
  try {
    await Room.mutateQueue(code, (arr) => {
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
  toast(tracks.length > 1 ? `Added ${tracks.length} songs 🎶` : mode === "next" ? "Playing next ⏭" : "Added to queue 🎵");
  // Room khaali tha → seedha baja do
  if (wasIdle) setPlayback({ key: tracks[0].key, position: 0, playing: true });
}

async function removeTrack(key) {
  if (!guard()) return;
  if (pb && pb.key === key) {
    const k = queue.length > 1 ? nextKey(true) || queue.find((t) => t.key !== key)?.key : null;
    await setPlayback(k ? { key: k, position: 0, playing: pb.playing } : { key: null, position: 0, playing: false });
  }
  Room.mutateQueue(code, (arr) => arr.filter((t) => t.key !== key));
}

function moveTrack(key, dir) {
  if (!guard()) return;
  Room.mutateQueue(code, (arr) => {
    const i = arr.findIndex((t) => t.key === key);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= arr.length) return arr;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    return arr;
  });
}

function playNextTrack(key) {
  if (!guard()) return;
  Room.mutateQueue(code, (arr) => {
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
  Room.mutateQueue(code, (arr) => arr.filter((t) => cur && t.key === cur.key));
}

// ═════════════════════════════════════════════════════════════
//  RENDERING
// ═════════════════════════════════════════════════════════════
const PLAY_ICON = '<path d="M8 5v14l11-7z"/>';
const PAUSE_ICON = '<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>';

function renderNowPlaying() {
  const t = currentTrack();
  const playing = !!(pb && pb.playing && t);
  $("#playIcon").innerHTML = playing ? PAUSE_ICON : PLAY_ICON;
  $("#playBtn").setAttribute("aria-label", playing ? "Pause" : "Play");

  const img = $("#artImg");
  if (t) {
    $("#trackTitle").textContent = t.title;
    $("#trackSub").textContent = [t.channel, t.addedBy && `added by ${t.addedBy}`].filter(Boolean).join(" · ");
    if (img.dataset.src !== t.thumb) {
      img.dataset.src = t.thumb;
      img.src = t.thumb;
    }
    img.classList.remove("hidden");
    $("#artPlaceholder").classList.add("hidden");
    document.title = `${playing ? "▶ " : ""}${t.title} · Sync Suno`;
  } else {
    $("#trackTitle").textContent = queue.length ? "Press play to start" : "Add a song to get started";
    $("#trackSub").textContent = queue.length ? `${queue.length} songs in queue` : "Search above, or paste a YouTube link";
    img.classList.add("hidden");
    img.dataset.src = "";
    $("#artPlaceholder").classList.remove("hidden");
    document.title = "Sync Suno — Listen Together";
  }

  // Lock / permission UI
  const locked = !canControl();
  ["#prevBtn", "#playBtn", "#nextBtn", "#shuffleBtn", "#repeatBtn"].forEach((s) => ($(s).disabled = locked));
  $("#lockNote").classList.toggle("hidden", !meta.locked);

  updateMediaSession(t, playing);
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
  const upcoming = ci >= 0 ? queue.length - ci - 1 : queue.length;
  $("#queueSummary").textContent = queue.length ? `${queue.length} songs · ${upcoming} up next` : "Empty";

  const ctl = canControl();
  const playing = pb && pb.playing;
  list.innerHTML = queue
    .map((t, i) => {
      const active = i === ci;
      return `
      <div class="q-item${active ? " active" : ""}${ci >= 0 && i < ci ? " played" : ""}" data-key="${escapeHtml(t.key)}">
        <button class="q-main" data-act="play" title="Play">
          <img class="q-thumb" src="${escapeHtml(t.thumb)}" alt="" loading="lazy">
          <div class="q-text">
            <div class="q-title">${active ? `<span class="eq${playing ? "" : " paused"}"><i></i><i></i><i></i></span>` : ""}${escapeHtml(t.title)}</div>
            <div class="q-meta">${escapeHtml(t.channel || "")}${t.addedBy ? ` · by ${escapeHtml(t.addedBy)}` : ""}</div>
          </div>
        </button>
        ${ctl ? `<div class="q-actions">
          ${!active ? `<button data-act="next" title="Play next" aria-label="Play next">⏭</button>` : ""}
          <button data-act="up" title="Move up" aria-label="Move up" ${i === 0 ? "disabled" : ""}>↑</button>
          <button data-act="down" title="Move down" aria-label="Move down" ${i === queue.length - 1 ? "disabled" : ""}>↓</button>
          <button data-act="remove" title="Remove" aria-label="Remove">✕</button>
        </div>` : ""}
      </div>`;
    })
    .join("");
}

function renderMembers() {
  const ids = Object.keys(members);
  $("#peopleCount").textContent = ids.length || 1;
  $("#roomBadgeText").textContent = `${code} · ${ids.length || 1} listening`;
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
}

function renderChatMessage(m) {
  $("#chatEmpty")?.remove();
  const list = $("#chatList");
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const mine = m.uid === me.id;
  const time = new Date(m.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const el = document.createElement("div");
  el.className = "msg" + (mine ? " mine" : "");
  el.innerHTML = `
    <div class="avatar" style="background:${escapeHtml(m.color || colorFor(m.uid))}">${escapeHtml(initials(m.name))}</div>
    <div class="bubble">
      ${mine ? "" : `<div class="who" style="color:${escapeHtml(m.color || colorFor(m.uid))}">${escapeHtml(m.name)}</div>`}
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
    const list = $("#chatList");
    list.scrollTop = list.scrollHeight;
  }
}

function updateBadge() {
  const b = $("#chatBadge");
  b.textContent = unread > 9 ? "9+" : unread;
  b.classList.toggle("hidden", unread === 0);
}

// ── Progress + sync status (har 250ms) ──
function tick() {
  if (!code) return;
  const t = currentTrack();
  const dur = Player.isReady() && Player.videoId() ? Player.duration() : 0;
  const pos = localPosition();
  if (!dragging) {
    $("#curTime").textContent = fmtTime(t ? pos : 0);
    $("#durTime").textContent = fmtTime(dur);
    const pct = dur > 0 && t ? Math.min(100, (pos / dur) * 100) : 0;
    $("#progressFill").style.width = pct + "%";
    $("#progressKnob").style.left = pct + "%";
  }

  const dot = $("#syncStatus .dot-live");
  let text;
  if (!t) text = queue.length ? "Ready" : "Waiting for a song…";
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
  dot.classList.toggle("warn", !!(pb && pb.playing) && text !== "In sync ✓");
}

// ═════════════════════════════════════════════════════════════
//  SEARCH
// ═════════════════════════════════════════════════════════════
let searchToken = 0;

async function handleSearch(query) {
  const box = $("#searchResults");
  query = query.trim();
  if (!query) return (box.innerHTML = "");
  const token = ++searchToken;
  const vid = extractVideoId(query);
  const list = extractPlaylistId(query);

  if (list && !vid) return showPlaylistImport(list);
  box.innerHTML = '<div class="search-msg">Searching…</div>';

  try {
    let items;
    if (vid) items = [await Search.videoDetails(vid)];
    else if (query.length < 2) return (box.innerHTML = "");
    else items = await Search.searchVideos(query);
    if (token !== searchToken) return;
    if (!items.length) return (box.innerHTML = '<div class="search-msg">No results — try another search</div>');
    renderResults(items, list);
  } catch (e) {
    if (token !== searchToken) return;
    box.innerHTML = `<div class="search-msg">${escapeHtml(e.message)}</div>`;
  }
}

function renderResults(items, playlistId) {
  const box = $("#searchResults");
  box.innerHTML =
    (playlistId ? `<div class="import-bar"><span>This link is part of a playlist</span><button class="mini-btn primary" data-import="${escapeHtml(playlistId)}">Import playlist</button></div>` : "") +
    items
      .map(
        (it, i) => `
      <div class="result" data-i="${i}">
        <img src="${escapeHtml(it.thumb || `https://i.ytimg.com/vi/${it.id}/mqdefault.jpg`)}" alt="" loading="lazy">
        <div class="result-info">
          <div class="result-title">${escapeHtml(it.title || "YouTube video")}</div>
          <div class="result-sub">${escapeHtml(it.channel || "")}</div>
        </div>
        <div class="result-actions">
          <button class="mini-btn primary" data-add="end">+ Add</button>
          <button class="mini-btn" data-add="next">Next</button>
        </div>
      </div>`
      )
      .join("");
  box._items = items;
}

function showPlaylistImport(listId) {
  $("#searchResults").innerHTML = `<div class="import-bar"><span>📃 Playlist link detected</span><button class="mini-btn primary" data-import="${escapeHtml(listId)}">Import up to 50 songs</button></div>`;
}

async function importPlaylist(listId, btn) {
  btn.disabled = true;
  btn.textContent = "Importing…";
  try {
    const items = await Search.playlistItems(listId);
    if (!items.length) throw new Error("Playlist is empty or private");
    await addTracks(items, "end");
    $("#searchResults").innerHTML = "";
    $("#searchInput").value = "";
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
    btn.textContent = "Retry import";
  }
}

// ═════════════════════════════════════════════════════════════
//  ROOM LIFECYCLE
// ═════════════════════════════════════════════════════════════
function readName() {
  const name = $("#nameInput").value.trim().slice(0, 24);
  if (!name) {
    $("#nameInput").focus();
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
  code = c;
  meta = {};
  queue = [];
  pb = null;
  members = {};
  membersInit = false;
  unread = 0;
  $("#chatList").innerHTML = '<div class="empty-state" id="chatEmpty">Say hi 👋</div>';
  $("#searchResults").innerHTML = "";

  $("#landing").classList.add("hidden");
  $("#room").classList.remove("hidden");
  $("#roomBadge").classList.remove("hidden");
  $("#currentRoomCode").textContent = code;
  $("#roomBadgeText").textContent = code;

  const url = new URL(location.href);
  url.searchParams.set("room", code);
  history.replaceState({}, "", url);
  saveRecentRoom(code);

  leaveRoom = Room.joinRoom(code, me, {
    onMeta(m) {
      meta = m;
      renderMembers();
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
      if (membersInit) {
        Object.keys(members)
          .filter((id) => !m[id] && id !== me.id)
          .forEach((id) => toast(`${members[id].name} left`));
      }
      members = m;
      membersInit = true;
      renderMembers();
    },
    onMemberJoin(m) {
      toast(`${m.name} joined 🎧`);
    },
    onChat(msg) {
      renderChatMessage(msg);
      if (msg.uid !== me.id && (activeTab !== "chat" || document.hidden)) {
        unread++;
        updateBadge();
        if (activeTab !== "chat") toast(`💬 ${msg.name}: ${msg.text.slice(0, 60)}`);
      }
    },
    onReaction(r) {
      // Apna reaction click pe hi dikh chuka hai — do baar mat dikhao
      if (r.uid !== me.id) floatEmoji(r.emoji, r.name);
    },
  });

  // Player pehle se tayyar kar lo, taaki pehla play turant ho
  Player.ready().catch(() => toast("YouTube player couldn't load"));
}

function exitRoom() {
  if (leaveRoom) leaveRoom();
  leaveRoom = null;
  code = null;
  pb = null;
  queue = [];
  Player.stop();
  releaseWakeLock();
  clearTimeout(autoplayTimer);
  $("#tapOverlay").classList.add("hidden");
  $("#room").classList.add("hidden");
  $("#roomBadge").classList.add("hidden");
  $("#landing").classList.remove("hidden");
  $("#artWrap").classList.remove("playing");
  document.title = "Sync Suno — Listen Together";
  const url = new URL(location.href);
  url.searchParams.delete("room");
  history.replaceState({}, "", url);
  $("#joinRoomBtn").textContent = "Join Room →";
  renderRecent();
}

async function shareRoom() {
  const url = new URL(location.origin + location.pathname);
  url.searchParams.set("room", code);
  const data = { title: "Sync Suno", text: `Come listen with me 🎧 Room ${code}`, url: url.toString() };
  if (navigator.share) {
    try {
      return await navigator.share(data);
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(data.url);
    toast("Invite link copied! Send it to your friends 🎵");
  } catch {
    prompt("Copy this link:", data.url);
  }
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
  set("play", () => pb && !pb.playing && togglePlay());
  set("pause", () => pb && pb.playing && togglePlay());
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
        album: `Room ${code}`,
        artwork: [{ src: t.thumb, sizes: "480x360", type: "image/jpeg" }],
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
  // Landing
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
  $("#brandLink").addEventListener("click", (e) => {
    if (code) {
      e.preventDefault();
      if (confirm("Leave this room?")) exitRoom();
    }
  });

  // Room header
  $("#shareBtn").addEventListener("click", shareRoom);
  $("#leaveBtn").addEventListener("click", () => confirm("Leave this room?") && exitRoom());

  // Controls
  $("#playBtn").addEventListener("click", togglePlay);
  $("#nextBtn").addEventListener("click", next);
  $("#prevBtn").addEventListener("click", prev);
  $("#shuffleBtn").addEventListener("click", () => {
    if (!guard()) return;
    Room.updateSettings(code, { shuffle: !settings.shuffle });
    toast(settings.shuffle ? "Shuffle off" : "Shuffle on 🔀");
  });
  $("#repeatBtn").addEventListener("click", () => {
    if (!guard()) return;
    const nextMode = { off: "all", all: "one", one: "off" }[settings.repeat] || "off";
    Room.updateSettings(code, { repeat: nextMode });
    toast({ off: "Repeat off", all: "Repeat queue 🔁", one: "Repeat this song 🔂" }[nextMode]);
  });
  $("#resyncBtn").addEventListener("click", () => {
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
  Player.ready().then(applyVol).catch(() => {});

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
    if (!currentTrack() || !Player.duration() || !canControl()) return guard();
    dragging = true;
    bar.classList.add("dragging");
    bar.setPointerCapture(e.pointerId);
    preview(pctFromEvent(e));
  });
  bar.addEventListener("pointermove", (e) => dragging && preview(pctFromEvent(e)));
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    bar.classList.remove("dragging");
    seekTo(pctFromEvent(e) * Player.duration());
  };
  bar.addEventListener("pointerup", endDrag);
  bar.addEventListener("pointercancel", () => {
    dragging = false;
    bar.classList.remove("dragging");
  });

  // Reactions
  $("#reactionsBar").addEventListener("click", (e) => {
    const b = e.target.closest("[data-emoji]");
    if (!b || !code) return;
    floatEmoji(b.dataset.emoji, "");
    Room.sendReaction(code, me, b.dataset.emoji);
  });

  // Search
  $("#searchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    $("#searchInput").blur();
    handleSearch($("#searchInput").value);
  });
  $("#searchInput").addEventListener("input", (e) => {
    const v = e.target.value;
    if (!v.trim()) $("#searchResults").innerHTML = "";
    // Link paste kiya → turant dikhao (isme search quota nahi lagta)
    else if (extractVideoId(v) || extractPlaylistId(v)) handleSearch(v);
  });
  $("#searchInput").addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.target.value = "";
      $("#searchResults").innerHTML = "";
    }
  });
  $("#searchResults").addEventListener("click", (e) => {
    const imp = e.target.closest("[data-import]");
    if (imp) return importPlaylist(imp.dataset.import, imp);
    const btn = e.target.closest("[data-add]");
    if (!btn) return;
    const item = $("#searchResults")._items[+btn.closest(".result").dataset.i];
    addTracks([item], btn.dataset.add);
    btn.closest(".result-actions").innerHTML = '<span class="muted-sm">Added ✓</span>';
  });

  // Tabs
  $$(".tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

  // Queue item actions
  $("#queueList").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn || btn.disabled) return;
    const key = btn.closest(".q-item").dataset.key;
    ({
      play: () => (pb && pb.key === key ? togglePlay() : playKey(key)),
      next: () => playNextTrack(key),
      up: () => moveTrack(key, -1),
      down: () => moveTrack(key, 1),
      remove: () => removeTrack(key),
    })[btn.dataset.act]();
  });
  $("#clearQueueBtn").addEventListener("click", clearUpcoming);

  // Chat
  $("#chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("#chatInput");
    if (!input.value.trim()) return;
    Room.sendChat(code, me, input.value);
    input.value = "";
  });

  // Host: DJ mode
  $("#lockToggle").addEventListener("change", (e) => {
    if (!isHost()) return;
    Room.setLocked(code, e.target.checked);
    toast(e.target.checked ? "DJ mode on 🔒" : "Everyone can control now 🔓");
  });

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (!code || e.target.matches("input, textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === " ") {
      e.preventDefault();
      togglePlay();
    } else if (k === "n") next();
    else if (k === "p") prev();
    else if (k === "arrowright") seekTo(localPosition() + 10);
    else if (k === "arrowleft") seekTo(localPosition() - 10);
    else if (k === "/") {
      e.preventDefault();
      $("#searchInput").focus();
    }
  });

  // Tab wapas aaya → turant resync (mobile browsers background me throttle karte hain)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !code) return;
    applyPlayback();
    if (pb && pb.playing) requestWakeLock();
  });

  // Player events
  Player.onStateChange(onPlayerState);
}

// ═════════════════════════════════════════════════════════════
//  BOOT
// ═════════════════════════════════════════════════════════════
function boot() {
  wire();
  setupMediaSession();
  renderRecent();
  $("#nameInput").value = me.name || "";

  setInterval(tick, 250);
  setInterval(() => code && pb && pb.playing && applyPlayback(true), SYNC.checkInterval);

  // Connection badge
  if (ensureFirebaseSilently()) {
    let everConnected = false;
    Room.onConnectionChange((ok) => {
      if (ok) everConnected = true;
      $("#netBadge").classList.toggle("hidden", ok || !everConnected);
    });
  }

  // Invite link se aaye ho?
  const roomParam = new URLSearchParams(location.search).get("room");
  if (roomParam) {
    const c = normalizeCode(roomParam);
    $("#joinCodeInput").value = c;
    $("#joinRoomBtn").textContent = `Join ${c} →`;
    if (me.name) joinRoom(roomParam);
    else {
      $("#nameInput").focus();
      toast("Apna naam daalo aur Join dabao 🎧", 3500);
    }
  }

  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
}

function ensureFirebaseSilently() {
  try {
    return Room.initFirebase();
  } catch {
    return false;
  }
}

boot();
