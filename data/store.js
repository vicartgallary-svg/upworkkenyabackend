// In-memory data store WITH disk persistence.
// No native modules (avoids better-sqlite3 gyp/make build errors on Render).
// Everything is mirrored to a JSON file on disk (debounced) and loaded back on
// boot, so a free-tier restart/sleep NEVER loses users, payments or messages.
const fs = require('fs');
const path = require('path');
const db = require('./db'); // optional Neon mirror — no-op unless DATABASE_URL is set

const users = new Map();       // userId -> user object
const emails = new Map();      // email -> userId
const messages = [];           // {id, from, to, text, ts, read}
const likes = new Map();       // userId -> Set of liked userIds
const matches = [];            // {id, userA, userB, ts}
const posts = [];              // {id, userId, text, mediaType, mediaData, ts, likes:Set, dislikes:Set, comments:[]}
const notifications = [];      // {id, to, type, text, fromId, fromName, ts, readBy:Set}
const profileViews = [];       // {id, viewerId, viewedId, ts}
const stories = [];            // {id, userId, mediaType, mediaData, caption, ts, viewers:Set}

// ===== Monetization stores (subscription/credits/KCB payments) =====
const payments = new Map();    // paymentId -> {...}
const kcbRefIndex = new Map(); // kcb checkoutRequestID/merchantRequestID -> paymentId
const chatReplies = new Map(); // `${userId}:${otherId}` -> number of free replies used
const hookupChatUnlocks = new Map(); // `${userId}:${targetHookupUserId}` -> { ts } — one-time per-member chat unlock
const pinnedChats = new Map();     // `${userId}:${partnerId}` -> ts pinned at — lets a member pin someone to the top of their conversation list

// ---------------------------------------------------------------------------
// PERSISTENCE (Render free tier has an ephemeral disk, but it survives sleep
// cycles within the same deploy — enough to stop the data-loss on wake).
// ---------------------------------------------------------------------------
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '.data');
const DATA_FILE = path.join(DATA_DIR, 'store.json');
let saveTimer = null;

function serialize() {
  const likesObj = {};
  for (const [k, s] of likes.entries()) likesObj[k] = Array.from(s);
  return {
    savedAt: Date.now(),
    users: Array.from(users.values()),
    emails: Array.from(emails.entries()),
    messages,
    likes: likesObj,
    matches,
    posts: posts.map(p => ({ ...p, likes: Array.from(p.likes || []), dislikes: Array.from(p.dislikes || []) })),
    notifications: notifications.map(n => ({ ...n, readBy: Array.from(n.readBy || []) })),
    profileViews,
    stories: stories.map(s => ({ ...s, viewers: Array.from(s.viewers || []) })),
    payments: Array.from(payments.values()),
    kcbRefIndex: Array.from(kcbRefIndex.entries()),
    chatReplies: Array.from(chatReplies.entries()),
    hookupChatUnlocks: Array.from(hookupChatUnlocks.entries()),
    pinnedChats: Array.from(pinnedChats.entries())
  };
}

// ASYNC save: serializing + writing the whole store SYNCHRONOUSLY blocked
// Node's event loop on every successful write (this fired after every single
// POST/PUT/PATCH/DELETE) and is what made the whole API crawl under load.
// The async version keeps responses instant no matter how many users write
// at the same time. The file replace stays atomic-ish (tmp + rename).
function saveNow() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    const obj = serialize();
    const data = JSON.stringify(obj);
    fs.writeFile(tmp, data, (err) => {
      if (err) { console.error('Store save failed:', err.message); return; }
      fs.rename(tmp, DATA_FILE, (err2) => { if (err2) console.error('Store save failed:', err2.message); });
    });
    // Mirror the same snapshot to Neon so the data survives Render redeploys
    // (fire-and-forget — a Neon hiccup must never break the disk save above).
    if (db.enabled) db.saveKey('store', obj);
  } catch (e) {
    console.error('Store save failed:', e.message);
  }
}

// Synchronous flush used ONLY on process shutdown, where async writes may
// never complete.
function flushSync() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    const obj = serialize();
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, DATA_FILE); // atomic-ish replace
    if (db.enabled) db.saveKey('store', obj); // best-effort Neon mirror on shutdown
  } catch (e) {
    console.error('Store save failed:', e.message);
  }
}

// Debounced save — coalesces bursts of writes into one disk hit.
function persist() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 5000);
}

function loadFromDisk() {
  try {
    if (!fs.existsSync(DATA_FILE)) return false;
    const s = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (Array.isArray(s.users)) for (const u of s.users) if (u && u.id) users.set(u.id, u);
    if (Array.isArray(s.emails)) for (const [e, id] of s.emails) emails.set(e, id);
    if (Array.isArray(s.messages)) messages.push(...s.messages);
    if (s.likes && typeof s.likes === 'object') for (const [k, arr] of Object.entries(s.likes)) likes.set(k, new Set(arr));
    if (Array.isArray(s.matches)) matches.push(...s.matches);
    if (Array.isArray(s.posts)) for (const p of s.posts) posts.push({ ...p, likes: new Set(p.likes || []), dislikes: new Set(p.dislikes || []), comments: p.comments || [] });
    if (Array.isArray(s.notifications)) for (const n of s.notifications) notifications.push({ ...n, readBy: new Set(n.readBy || []) });
    if (Array.isArray(s.profileViews)) profileViews.push(...s.profileViews);
    if (Array.isArray(s.stories)) for (const st of s.stories) stories.push({ ...st, viewers: new Set(st.viewers || []) });
    if (Array.isArray(s.payments)) for (const p of s.payments) if (p && p.id) payments.set(p.id, p);
    if (Array.isArray(s.kcbRefIndex)) for (const [k, v] of s.kcbRefIndex) kcbRefIndex.set(k, v);
    if (Array.isArray(s.chatReplies)) for (const [k, v] of s.chatReplies) chatReplies.set(k, v);
    if (Array.isArray(s.hookupChatUnlocks)) for (const [k, v] of s.hookupChatUnlocks) hookupChatUnlocks.set(k, v);
    if (Array.isArray(s.pinnedChats)) for (const [k, v] of s.pinnedChats) pinnedChats.set(k, v);
    console.log(`Store loaded from disk: ${users.size} users, ${payments.size} payments, ${messages.length} messages`);
    return true;
  } catch (e) {
    console.error('Store load failed:', e.message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Load the store back from NEON (used on boot AFTER loadFromDisk). Unlike
// loadFromDisk — which runs on an empty in-memory store and can simply push —
// this runs when disk data may already be hydrated, so it dedupes by id.
// Returns true when a Neon snapshot was found and applied.
// ---------------------------------------------------------------------------
async function loadFromNeon() {
  if (!db.enabled) return false;
  try {
    const s = await db.loadKey('store');
    if (!s || typeof s !== 'object') { console.log('[neon] no remote store found (first boot with Neon)'); return false; }
    if (Array.isArray(s.users)) for (const u of s.users) if (u && u.id) { users.set(u.id, u); if (u.email) emails.set(String(u.email).toLowerCase().trim(), u.id); }
    if (Array.isArray(s.emails)) for (const [e, id] of s.emails) if (e && id && users.has(id)) emails.set(e, id);
    if (Array.isArray(s.messages)) {
      const seen = new Set(messages.map(m => m.id));
      for (const m of s.messages) if (m && m.id && !seen.has(m.id)) { messages.push(m); seen.add(m.id); }
      messages.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    }
    if (s.likes && typeof s.likes === 'object') for (const [k, arr] of Object.entries(s.likes)) {
      if (!Array.isArray(arr)) continue;
      if (!likes.has(k)) likes.set(k, new Set());
      const set = likes.get(k); for (const v of arr) set.add(v);
    }
    if (Array.isArray(s.matches)) {
      const seen = new Set(matches.map(m => m.id));
      for (const m of s.matches) if (m && m.id && !seen.has(m.id)) { matches.push(m); seen.add(m.id); }
    }
    if (Array.isArray(s.posts)) {
      const seen = new Set(posts.map(p => p.id));
      for (const p of s.posts) if (p && p.id && !seen.has(p.id)) { posts.push({ ...p, likes: new Set(p.likes || []), dislikes: new Set(p.dislikes || []), comments: p.comments || [] }); seen.add(p.id); }
    }
    if (Array.isArray(s.notifications)) {
      const seen = new Set(notifications.map(n => n.id));
      for (const n of s.notifications) if (n && n.id && !seen.has(n.id)) { notifications.push({ ...n, readBy: new Set(n.readBy || []) }); seen.add(n.id); }
    }
    if (Array.isArray(s.profileViews)) {
      const seen = new Set(profileViews.map(v => v.id));
      for (const v of s.profileViews) if (v && v.id && !seen.has(v.id)) { profileViews.push(v); seen.add(v.id); }
    }
    if (Array.isArray(s.stories)) {
      const seen = new Set(stories.map(x => x.id));
      for (const st of s.stories) if (st && st.id && !seen.has(st.id)) { stories.push({ ...st, viewers: new Set(st.viewers || []) }); seen.add(st.id); }
    }
    if (Array.isArray(s.payments)) for (const p of s.payments) {
      if (!p || !p.id) continue;
      const ex = payments.get(p.id);
      if (!ex || (p.updatedAt || 0) >= (ex.updatedAt || 0)) payments.set(p.id, p);
      if (p.checkoutId) kcbRefIndex.set(p.checkoutId, p.id);
      if (p.merchantId) kcbRefIndex.set(p.merchantId, p.id);
    }
    if (Array.isArray(s.kcbRefIndex)) for (const [k, v] of s.kcbRefIndex) kcbRefIndex.set(k, v);
    if (Array.isArray(s.chatReplies)) for (const [k, v] of s.chatReplies) if (k && !chatReplies.has(k)) chatReplies.set(k, v);
    if (Array.isArray(s.hookupChatUnlocks)) for (const [k, v] of s.hookupChatUnlocks) if (k && !hookupChatUnlocks.has(k)) hookupChatUnlocks.set(k, v);
    if (Array.isArray(s.pinnedChats)) for (const [k, v] of s.pinnedChats) if (k && !pinnedChats.has(k)) pinnedChats.set(k, v);
    console.log(`[neon] Store loaded from Neon: ${users.size} users, ${payments.size} payments, ${messages.length} messages`);
    return true;
  } catch (e) {
    console.error('[neon] Store load failed:', e.message);
    return false;
  }
}

// Flush on shutdown so nothing is dropped (sync: async may not finish here).
process.on('SIGTERM', flushSync);
process.on('SIGINT', flushSync);

module.exports = {
  users, emails, messages, likes, matches, posts, notifications, profileViews, stories,
  payments, kcbRefIndex, chatReplies, hookupChatUnlocks, pinnedChats,
  persist, saveNow, loadFromDisk, loadFromNeon
};
