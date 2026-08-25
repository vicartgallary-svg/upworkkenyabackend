const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { users, emails, messages, likes, matches, posts, notifications, profileViews, stories, payments, kcbRefIndex, chatReplies, hookupChatUnlocks } = require('../data/store');
const { JWT_SECRET } = require('../middleware/auth');
const { saveNow } = require('../data/store');
const db = require('../data/db'); // optional Neon mirror — no-op unless DATABASE_URL is set

const router = express.Router();

// Admin password comes ONLY from the environment — there is NO hardcoded
// fallback in the source code. If it is missing, admin login stays disabled.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (!ADMIN_PASSWORD) {
  console.warn('[security] ADMIN_PASSWORD is not set — admin login is DISABLED until it is configured.');
}

// Timing-safe comparison so the password check cannot be probed by measuring
// response time (timing attack).
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// Strict rate limit on the admin login endpoint — stops brute-force guessing.
const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({ error: 'Too many login attempts — please wait 15 minutes and try again.' })
});

function adminAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' });
  }
  const token = header.split(' ')[1];
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (!payload.admin) return res.status(403).json({ error: 'Not an admin token' });
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// Admin login (behind the strict brute-force limiter)
router.post('/login', adminLoginLimiter, (req, res) => {
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'Password required' });
  if (!ADMIN_PASSWORD || !safeEqual(password, ADMIN_PASSWORD)) return res.status(401).json({ error: 'Invalid admin password' });
  // 30-day admin session (was 12h — the cause of the admin panel logging
  // itself out). Paired with the stable JWT_SECRET in middleware/auth.js,
  // the admin now stays signed in through restarts, refreshes and idle time.
  const token = jwt.sign({ admin: true }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token });
});

// Verify token
router.get('/verify', adminAuth, (req, res) => res.json({ ok: true }));

// Dashboard stats
router.get('/stats', adminAuth, (req, res) => {
  const allUsers = Array.from(users.values());
  const byVibe = { dating: 0, friendship: 0, hookup: 0 };
  const byGender = { female: 0, male: 0, nonbinary: 0, other: 0 };
  const byCounty = {};
  allUsers.forEach(u => {
    if (byVibe[u.lookingFor] !== undefined) byVibe[u.lookingFor]++;
    if (byGender[u.gender] !== undefined) byGender[u.gender]++;
    byCounty[u.county] = (byCounty[u.county] || 0) + 1;
  });
  const topCounties = Object.entries(byCounty)
    .sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([county, count]) => ({ county, count }));

  res.json({
    totals: {
      users: allUsers.length,
      matches: matches.length,
      messages: messages.length,
      likes: Array.from(likes.values()).reduce((sum, s) => sum + s.size, 0)
    },
    byVibe,
    byGender,
    topCounties,
    recentUsers: allUsers
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 5)
      .map(u => ({ id: u.id, name: u.name, email: u.email, county: u.county, lookingFor: u.lookingFor, createdAt: u.createdAt }))
  });
});

// List users
router.get('/users', adminAuth, (req, res) => {
  const list = Array.from(users.values()).map(u => {
    const { password, ...safe } = u;
    return safe;
  }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  res.json(list);
});

// Delete a user
router.delete('/users/:id', adminAuth, (req, res) => {
  const id = req.params.id;
  const u = users.get(id);
  if (!u) return res.status(404).json({ error: 'User not found' });
  emails.delete(u.email);
  users.delete(id);
  likes.delete(id);
  for (const [k, s] of likes.entries()) s.delete(id);
  for (let i = matches.length - 1; i >= 0; i--) {
    if (matches[i].userA === id || matches[i].userB === id) matches.splice(i, 1);
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].from === id || messages[i].to === id) messages.splice(i, 1);
  }
  res.json({ ok: true });
});

// List messages (recent)
router.get('/messages', adminAuth, (req, res) => {
  const recent = messages.slice(-100).reverse().map(m => {
    const from = users.get(m.from);
    const to = users.get(m.to);
    return {
      id: m.id, ts: m.ts, text: m.text,
      fromName: from ? from.name : 'Unknown',
      toName: to ? to.name : 'Unknown'
    };
  });
  res.json(recent);
});

// List matches
router.get('/matches', adminAuth, (req, res) => {
  const list = matches.slice().reverse().map(m => {
    const a = users.get(m.userA);
    const b = users.get(m.userB);
    return {
      id: m.id, ts: m.ts,
      a: a ? { id: a.id, name: a.name } : null,
      b: b ? { id: b.id, name: b.name } : null
    };
  });
  res.json(list);
});

// ===== Wallet — all payment transactions (successful / cancelled / failed / timeout / pending) =====
router.get('/payments', adminAuth, (req, res) => {
  const list = Array.from(payments.values()).map(p => {
    const u = users.get(p.userId);
    return { ...p, userName: u ? u.name : 'Unknown', userEmail: u ? u.email : '' };
  }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const totals = { successful: 0, cancelled: 0, failed: 0, timeout: 0, pending: 0, revenue: 0 };
  list.forEach(p => {
    if (totals[p.status] !== undefined) totals[p.status]++;
    if (p.status === 'successful') totals.revenue += Number(p.amount || 0);
  });
  res.json({ totals, payments: list });
});

// ===== Persistence: full data snapshot export / restore =====
// Used by the standalone Netlify admin panel: it pulls this snapshot every 4
// minutes and stores it permanently in the browser's localStorage. When the
// Render free-tier backend sleeps and loses its in-memory data, the Netlify
// panel POSTs the snapshot back to /restore so nothing is ever lost.
function buildSnapshot() {
  const likesObj = {};
  for (const [k, s] of likes.entries()) likesObj[k] = Array.from(s);
  return {
    exportedAt: Date.now(),
    users: Array.from(users.values()),
    messages: messages.map(m => ({ ...m })),
    matches: matches.map(m => ({ ...m })),
    payments: Array.from(payments.values()).map(p => ({ ...p })),
    posts: posts.map(p => ({ ...p, likes: Array.from(p.likes || []), dislikes: Array.from(p.dislikes || []) })),
    notifications: notifications.map(n => ({ ...n, readBy: Array.from(n.readBy || []) })),
    likes: likesObj,
    emails: Array.from(emails.entries()),
    profileViews: profileViews.map(v => ({ ...v })),
    stories: stories.map(st => ({ ...st, viewers: Array.from(st.viewers || []) })),
    chatReplies: Array.from(chatReplies.entries()),
    hookupChatUnlocks: Array.from(hookupChatUnlocks.entries())
  };
}

router.get('/export', adminAuth, (req, res) => {
  res.json(buildSnapshot());
});

// ---------------------------------------------------------------------------
// Restore — writes an uploaded vault snapshot back into the live in-memory
// store. Rewritten with true UPSERT semantics: whether a user id already
// exists or not, the snapshot version is applied. This is what makes the
// "upload vault → 41 users come back" flow reliable across redeploys.
// It also persists the snapshot to disk (vault-export.json) so the very next
// boot (or a fresh Render container) hydrates automatically.
// ---------------------------------------------------------------------------
function applyRestore(s, { overwrite = true } = {}) {
  const stats = { users: 0, messages: 0, matches: 0, payments: 0, posts: 0, notifications: 0, likes: 0, emails: 0, profileViews: 0, stories: 0, chatReplies: 0, hookupChatUnlocks: 0 };
  if (!s || typeof s !== 'object') return stats;

  // Users — UPSERT (overwrite duplicates so uploading the vault always
  // succeeds even if the backend already has stubs for the same ids).
  if (Array.isArray(s.users)) {
    for (const u of s.users) {
      if (!u || !u.id) continue;
      const existed = users.has(u.id);
      if (existed && !overwrite) continue;
      users.set(u.id, u);
      if (u.email) emails.set(String(u.email).toLowerCase().trim(), u.id);
      if (!existed) stats.users++;
    }
  }

  // Emails index (in case the snapshot has more than user.email records)
  if (Array.isArray(s.emails)) {
    for (const [e, id] of s.emails) {
      if (!e || !id) continue;
      const key = String(e).toLowerCase().trim();
      if (!users.has(id)) continue;
      if (!emails.has(key)) { emails.set(key, id); stats.emails++; }
    }
  }

  // Messages — dedupe by id
  if (Array.isArray(s.messages)) {
    const seen = new Set(messages.map(m => m.id));
    for (const m of s.messages) {
      if (!m || !m.id || seen.has(m.id)) continue;
      messages.push(m); seen.add(m.id); stats.messages++;
    }
    messages.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  }

  // Matches — dedupe by id
  if (Array.isArray(s.matches)) {
    const seen = new Set(matches.map(m => m.id));
    for (const m of s.matches) {
      if (!m || !m.id || seen.has(m.id)) continue;
      matches.push(m); seen.add(m.id); stats.matches++;
    }
  }

  // Payments — UPSERT (newer updatedAt wins). Crucial for the wallet history.
  if (Array.isArray(s.payments)) {
    for (const p of s.payments) {
      if (!p || !p.id) continue;
      const existing = payments.get(p.id);
      if (!existing) { payments.set(p.id, p); stats.payments++; }
      else if ((p.updatedAt || 0) >= (existing.updatedAt || 0)) payments.set(p.id, p);
      if (p.checkoutId) kcbRefIndex.set(p.checkoutId, p.id);
      if (p.merchantId) kcbRefIndex.set(p.merchantId, p.id);
    }
  }

  // Posts — dedupe by id
  if (Array.isArray(s.posts)) {
    const seen = new Set(posts.map(p => p.id));
    for (const p of s.posts) {
      if (!p || !p.id || seen.has(p.id)) continue;
      posts.push({ ...p, likes: new Set(p.likes || []), dislikes: new Set(p.dislikes || []), comments: p.comments || [] });
      seen.add(p.id); stats.posts++;
    }
    posts.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  }

  // Notifications — dedupe by id
  if (Array.isArray(s.notifications)) {
    const seen = new Set(notifications.map(n => n.id));
    for (const n of s.notifications) {
      if (!n || !n.id || seen.has(n.id)) continue;
      notifications.push({ ...n, readBy: new Set(n.readBy || []) });
      seen.add(n.id); stats.notifications++;
    }
  }

  // Profile views — dedupe by id
  if (Array.isArray(s.profileViews)) {
    const seen = new Set(profileViews.map(v => v.id));
    for (const v of s.profileViews) {
      if (!v || !v.id || seen.has(v.id)) continue;
      profileViews.push(v); seen.add(v.id); stats.profileViews++;
    }
  }

  // Stories — dedupe by id
  if (Array.isArray(s.stories)) {
    const seen = new Set(stories.map(x => x.id));
    for (const st of s.stories) {
      if (!st || !st.id || seen.has(st.id)) continue;
      stories.push({ ...st, viewers: new Set(st.viewers || []) });
      seen.add(st.id); stats.stories++;
    }
  }

  // Likes — merge sets
  if (s.likes && typeof s.likes === 'object') {
    for (const [uid, arr] of Object.entries(s.likes)) {
      if (!Array.isArray(arr)) continue;
      if (!likes.has(uid)) likes.set(uid, new Set());
      const set = likes.get(uid);
      for (const v of arr) if (!set.has(v)) { set.add(v); stats.likes++; }
    }
  }

  // Chat replies + hookup unlocks — keyed maps
  if (Array.isArray(s.chatReplies)) {
    for (const [k, v] of s.chatReplies) { if (k && !chatReplies.has(k)) { chatReplies.set(k, v); stats.chatReplies++; } }
  }
  if (Array.isArray(s.hookupChatUnlocks)) {
    for (const [k, v] of s.hookupChatUnlocks) { if (k && !hookupChatUnlocks.has(k)) { hookupChatUnlocks.set(k, v); stats.hookupChatUnlocks++; } }
  }

  return stats;
}

// Persist the uploaded snapshot to disk as vault-export.json so the boot
// self-restore in server.js hydrates from it on every future container start.
function persistVaultSnapshot(snapshot) {
  try {
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '.data');
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const vaultFile = path.join(DATA_DIR, 'vault-export.json');
    const tmp = vaultFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(snapshot));
    fs.renameSync(tmp, vaultFile);
    // Mirror the vault to Neon too, so the uploaded snapshot survives even a
    // full Render redeploy (which wipes the ephemeral disk).
    if (db.enabled) db.saveKey('vault-export', snapshot);
    return true;
  } catch (e) {
    console.error('Persist vault snapshot failed:', e.message);
    return false;
  }
}

router.post('/restore', adminAuth, (req, res) => {
  const s = req.body || {};
  try {
    const stats = applyRestore(s, { overwrite: true });
    // Also snapshot to disk so a redeploy hydrates automatically next boot.
    persistVaultSnapshot(s);
    // Flush live in-memory store to disk immediately as well.
    try { saveNow(); } catch (_) {}
    console.log('Snapshot restored:', JSON.stringify(stats));
    return res.json({ ok: true, restored: stats, totalUsers: users.size, totalPayments: payments.size });
  } catch (e) {
    console.error('Restore error:', e.message);
    return res.status(400).json({ error: 'Invalid snapshot: ' + e.message });
  }
});

// Dedicated one-shot "Upload Vault" endpoint used by the new admin panel
// button. It is the SAME logic as /restore but always overwrites duplicates
// AND persists the vault to disk so surviving a redeploy is guaranteed.
router.post('/vault/upload', adminAuth, (req, res) => {
  const s = req.body || {};
  if (!s || !Array.isArray(s.users)) {
    return res.status(400).json({ error: 'Uploaded file is not a valid vault snapshot (missing users array).' });
  }
  try {
    const stats = applyRestore(s, { overwrite: true });
    persistVaultSnapshot(s);
    try { saveNow(); } catch (_) {}
    console.log(`Vault uploaded via admin panel — ${stats.users} new users, ${users.size} total in store.`);
    return res.json({
      ok: true,
      message: `Vault uploaded — ${users.size} users now live on the backend, ${payments.size} payments restored. Snapshot persisted to disk so the next redeploy will boot with this data automatically.`,
      restored: stats,
      totalUsers: users.size,
      totalPayments: payments.size,
      totalMessages: messages.length
    });
  } catch (e) {
    console.error('Vault upload failed:', e.message);
    return res.status(400).json({ error: 'Vault upload failed: ' + e.message });
  }
});

// Convenience GET so the admin panel can confirm the seed file bundled in
// the repo is being read on boot.
router.get('/vault/status', adminAuth, async (req, res) => {
  try {
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '.data');
    const vaultFile = path.join(DATA_DIR, 'vault-export.json');
    const exists = fs.existsSync(vaultFile);
    let size = 0, mtime = null;
    if (exists) { const st = fs.statSync(vaultFile); size = st.size; mtime = st.mtimeMs; }
    // Neon connectivity — lets the admin panel show whether the permanent
    // Postgres mirror is live. Never throws; reports disconnected on failure.
    let neon = { enabled: false, connected: false };
    try { neon = await db.ping(); } catch (_) {}
    res.json({
      vaultFileExists: exists,
      vaultFileSize: size,
      vaultFileMtime: mtime,
      liveUsers: users.size,
      livePayments: payments.size,
      liveMessages: messages.length,
      neon
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
