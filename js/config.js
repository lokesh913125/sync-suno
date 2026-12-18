// ─────────────────────────────────────────────────────────────
//  Sync Suno — configuration
//  Sirf yahi file edit karni hai apni keys daalne ke liye.
// ─────────────────────────────────────────────────────────────

// Firebase Console → Project Settings → General → Your apps → SDK config.
// Realtime Database enable hona chahiye (Build → Realtime Database).
// NOTE: Web API keys public hoti hain (browser me dikhti hi hain). Asli
// security Firebase "Rules" se aati hai — dekho database.rules.json.
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyAHIv_4xsNjH3jY5vo04cr0H_K8U4W7KJc",
  authDomain: "studio-6637376515-46529.firebaseapp.com",
  databaseURL: "https://studio-6637376515-46529-default-rtdb.firebaseio.com",
  projectId: "studio-6637376515-46529",
  storageBucket: "studio-6637376515-46529.firebasestorage.app",
  messagingSenderId: "649473493591",
  appId: "1:649473493591:web:5ee6658c92828dba583112",
};

// YouTube Data API v3 key (search + playlist import ke liye).
// Google Cloud Console me is key ko "HTTP referrer" se restrict zaroor karo,
// taaki koi aur tumhari quota use na kar sake.
export const YT_API_KEY = "AIzaSyBKTJG2Yc8zcYAeAFPMc6BSedefrfLl2ko";

export const SYNC = {
  // Kitne seconds ka farak bardasht hai, uske baad auto-correct
  tolerance: 1.0,
  // Kitni der me drift check hota hai (ms)
  checkInterval: 2500,
};

export const LIMITS = {
  chatHistory: 100,
  queueMax: 200,
  playlistImportMax: 50,
};
