# 🎧 Sync Suno

Free music streaming app — akele suno, playlists banao, aur doston ke saath **ek hi second pe** same gaana suno, chahe wo kitni bhi door ho.

**Made by Lokesh Patel · Lopa Studios**

---

## ✨ Features

### 🎵 Music app (akele suno — room ki zaroorat nahi)
- 🏠 **Home** — greeting, quick tiles, "Jump back in", **Trending music** chart, Moods & genres
- 🔍 **Search** — gaane search karo (duration ke saath), ya YouTube link / playlist link paste karo
- 🎭 **12 Moods & genres** — Bollywood, Punjabi, Lo-fi, Romantic, Party, Old is Gold…
- ♥ **Liked Songs** — kisi bhi gaane pe ♡ dabao
- 📃 **Playlists** — banao, rename, delete; har gaane ke ⋯ menu se "Add to playlist"; queue ko playlist me save karo; YouTube playlist import
- 🕘 **Recently played**
- ▶️ **Mini-player** (neeche) + full **Now Playing** screen
- 🌙 **Sleep timer** — 15/30/45/60 min ya "is gaane ke baad"
- 💾 App band karke kholo — queue aur gaana wahin se (paused) milega
- 💻 Desktop pe sidebar + neeche player bar

### 👥 Listen Together (rooms)
- Solo queue ko seedha room me le jao ("Bring my current queue")
- 🎵 **Short room codes** jaise `SUNO-4821` — bolke bhi bata sakte ho
- 🔗 **Invite button** — phone pe share sheet khulti hai (WhatsApp etc.), laptop pe link copy hota hai
- ⏱ **Accurate sync** — Firebase server clock use hota hai, isliye phones ki ghadi alag ho tab bhi gaana same jagah chalta hai
- 🩹 **Auto drift-correction** — har 2.5 sec check, 1 sec se zyada farak hua to apne aap theek
- 🔄 **Resync button** aur "In sync ✓ / Off by 2.3s" live status
- 🔀 **Shuffle** aur 🔁 **Repeat** (off / poori queue / ek gaana)
- 🔊 **Volume + mute** (sirf tumhare device ka)
- 🎧 Audio-only, lock-screen controls (Media Session), screen auto-lock nahi hoti jab gaana chal raha ho

### Queue
- 🔍 YouTube search **ya** seedha link paste karo (search quota bhi nahi lagta)
- 📃 **Playlist import** — playlist link paste karo, 50 gaane tak ek saath add
- ⏭ **Play next**, ↑↓ reorder, remove, "Clear upcoming"
- 👤 Har gaane pe dikhta hai **kisne add kiya**
- 🚫 Jo video embed nahi ho sakti, wo apne aap skip ho jaati hai

### Social
- 💬 **Live chat** with unread badge
- 🔥 **Emoji reactions** jo album art pe sabko udte hue dikhte hain
- 👥 **People list** — kaun-kaun sun raha hai, join/leave notifications
- 🔒 **DJ mode** — host chahe to sirf wahi play/pause/skip kar sake (baaki log songs suggest/add kar sakte hain)

### App
- 📱 **Installable (PWA)** — "Add to Home screen" karke app jaisa use karo
- 🕘 **Recent rooms** — pichhle rooms ek tap me rejoin
- ⌨️ **Keyboard shortcuts** — `Space` play/pause, `←/→` 10s seek, `N` next, `P` previous, `L` like, `/` search
- 💻 Desktop pe 2-column layout, mobile pe single column
- 📶 Offline / reconnecting badge

---

## 🧠 Kaise kaam karta hai (samajhne ke liye)

```
 Tum "Pause" dabate ho
        │
        ▼
 Firebase me likha jata hai:  playback = { playing:false, position:83.2, seq:12 }
        │
        ▼
 Firebase ye change SABKO bhejta hai — tumhe bhi
        │
        ▼
 Har device ka applyPlayback() apne player ko us state pe le aata hai
```

**Kyun aisa design?** Agar har device apne player ke events (play/pause) database me bhejta, to
device A ka event B pe pause karwata → B ka pause event wapas A ko jaata → loop. Yahan
**database hi single source of truth hai**: button sirf database me likhta hai, player sirf
database ko follow karta hai. Isliye loop possible hi nahi.

**Solo vs Room — "adapter pattern":** `js/session.js` me do session hain — `soloSession`
(data phone me) aur `roomSession` (Firebase). Dono ke functions same hain (`setPlayback`,
`mutateQueue`…), isliye player ka logic sirf ek baar likhna pada aur dono jagah chalta hai.

Kuch aur important ideas:

| Problem | Solution | File |
|---|---|---|
| Dono phones ki ghadi alag | Firebase `.info/serverTimeOffset` se common clock | `js/room.js` |
| Do log ek saath song add karein to ek gayab | Queue **transaction** se update hoti hai | `js/room.js` → `mutateQueue` |
| Gaana khatam → dono phone "next" bolein → 2 gaane skip | `playback.seq` counter; sirf jiska `seq` match kare wahi jeetega | `js/room.js` → `advancePlayback` |
| Browser bina tap ke audio nahi chalne deta | "Tap to listen" overlay | `js/app.js` → `watchAutoplay` |

## 📁 Files

```
index.html             Page ka structure
css/style.css          Saari styling
js/config.js           🔑 Keys aur settings — sirf yahi edit karni hai
js/app.js              Main controller (router, views, sync engine)
js/session.js          Solo (local) vs Room (Firebase) — same interface
js/library.js          Liked songs, playlists, history (localStorage)
js/room.js             Firebase: rooms, queue, playback, chat, presence
js/player.js           YouTube IFrame player wrapper
js/search.js           YouTube search, trending, genres, playlist import (with cache)
js/utils.js            Chhote helpers
sw.js                  Service worker (PWA / offline shell)
manifest.webmanifest   PWA manifest
database.rules.json    Firebase security rules
```

Koi build step nahi, koi `npm install` nahi — plain HTML/CSS/JS (ES modules).

---

## ⚙️ Setup

### 1. Firebase (sync ke liye)
1. [console.firebase.google.com](https://console.firebase.google.com) → project banao
2. **Build → Realtime Database → Create Database**
3. **Project settings → Your apps → Web app** → config copy karo
4. `js/config.js` me `FIREBASE_CONFIG` me paste karo
5. **Realtime Database → Rules** tab me `database.rules.json` ka content paste karke **Publish** karo
   (ye validation karta hai, aur koi bhi saare rooms ki list nahi padh sakta)

### 2. YouTube Data API key (search ke liye)
1. [console.cloud.google.com](https://console.cloud.google.com) → project → **YouTube Data API v3** enable
2. **Credentials → Create API key**
3. Key ko **restrict** karo: *Application restrictions → Websites* → apna Vercel domain daalo (`https://your-app.vercel.app/*`)
4. `js/config.js` me `YT_API_KEY` me paste karo

**Quota:** roz 10,000 units free. Search = 100 units (mehenga), trending/durations/playlist = 1 unit (sasta).
Quota bachane ke liye:
- search sirf Enter/🔍 dabane pe hoti hai (har letter pe nahi)
- search results 6 ghante, genres 24 ghante, trending 3 ghante tak **phone me cache** rehte hain
- **link paste karne pe search quota lagta hi nahi**

### 3. Local me chalao
```bash
python3 -m http.server 8000
# phir browser me http://localhost:8000
```
(Seedha `index.html` double-click karke nahi chalega — ES modules ko server chahiye.)

### 4. Deploy (Vercel)
1. Code GitHub pe push karo
2. [vercel.com](https://vercel.com) → **Add New Project** → repo select
3. Framework preset: **Other** → Deploy

---

## 🛣 Aage kya add kar sakte ho (seekhne ke liye ideas)

- **Firebase Anonymous Auth** — taaki rules me `auth.uid` check ho aur DJ mode server pe enforce ho
- **Purane rooms ki safai** — Cloud Function jo 7 din purane rooms delete kare
- **Lyrics panel**, **room themes**, **"vote to skip"**
- **Login + cloud sync** taaki liked songs/playlists sab devices pe dikhein (abhi sirf is phone me save hote hain)

## Tech Stack
Vanilla JS (ES modules) · YouTube IFrame Player API · YouTube Data API v3 · Firebase Realtime Database · Vercel
