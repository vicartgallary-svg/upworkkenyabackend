// ============================================================
// CampusConnect — Monetization helpers
// Subscription plans, credits pricing, and per-user gating rules.
// Kept in ONE file so plans / prices can be tuned in one place.
// ============================================================

// Subscription plans (KES). Verified users get the Instagram-style blue badge
// and unlock unrestricted DM starts, unlimited photos/videos, and no free-reply cap.
const PLANS = {
  weekly:  { id: 'weekly',  label: 'Weekly',  price: 60, durationMs: 7  * 24 * 60 * 60 * 1000 },
  monthly: { id: 'monthly', label: 'Monthly', price: 99, durationMs: 30 * 24 * 60 * 60 * 1000 }
};

// Credit bundles — 1 credit = 1 message beyond the free allowance.
// Fixed bundle table (KES -> credits): 10=12, 20=24, 30=32, 40=44, 50=60.
const CREDIT_BUNDLES = [
  { kes: 10, credits: 12 },
  { kes: 20, credits: 24 },
  { kes: 30, credits: 32 },
  { kes: 40, credits: 44 },
  { kes: 50, credits: 60 }
].map(({ kes, credits }) => ({
  id: 'c' + kes,
  amount: kes,
  credits,
  label: `${kes} KES · ${credits} credits`
}));

// One-time price (KES) to unlock the dedicated Hookup page.
const HOOKUP_PRICE = 100;

// How long a KES 100 Hookup unlock lasts: 7 days (one whole week).
const HOOKUP_UNLOCK_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

// One-time price (KES) to unlock CHATTING with a specific Hookup member.
// After this single payment the member can keep chatting with that person
// forever (no per-message charge on that thread).
const HOOKUP_CHAT_PRICE = 100;

// Free-tier limits (per Instagram-style restrictions)
const FREE_LIMITS = {
  dmStarts: 3,          // legacy counter, kept for backwards compatibility
  freeMessagesTotal: 5, // verified members get 5 free messages per subscription period...
  freeRepliesPerChat: 2,// ...of which at most 2 free messages per chat thread; then 1 credit per message
  maxPhotos: 2,         // profile gallery cap for unpaid users (0..maxPhotos)
  maxPostMedia: 2       // unpaid users may post at most 2 media posts total
};

// Is this user's subscription still active?
function isSubscribed(user) {
  if (!user) return false;
  return !!(user.subscription && user.subscription.active && user.subscription.expiresAt > Date.now());
}
function isVerified(user) { return isSubscribed(user); } // verified badge follows the subscription

// Is this user's Hookup page unlock still within its 7-day window?
function isHookupActive(user) {
  if (!user) return false;
  return !!(
    user.hookupUnlocked &&
    user.hookupUnlockedAt &&
    (user.hookupUnlockedAt + HOOKUP_UNLOCK_DURATION_MS) > Date.now()
  );
}
// Milliseconds remaining on the current 7-day hookup unlock (0 when inactive).
function hookupExpiresAt(user) {
  return isHookupActive(user) ? (user.hookupUnlockedAt + HOOKUP_UNLOCK_DURATION_MS) : null;
}

// Public shape returned to the client
function billingSummary(user) {
  const active = isSubscribed(user);
  return {
    subscribed: active,
    verified: active,
    plan: active ? user.subscription.plan : null,
    expiresAt: active ? user.subscription.expiresAt : null,
    credits: user.credits || 0,
    limits: FREE_LIMITS,
    hookupUnlocked: isHookupActive(user),   // now 7-day, not permanent
    hookupExpiresAt: hookupExpiresAt(user), // countdown for the UI
    hookupDurationDays: 7,
    hookupPrice: HOOKUP_PRICE,
    hookupChatPrice: HOOKUP_CHAT_PRICE,
    plans: Object.values(PLANS),
    bundles: CREDIT_BUNDLES
  };
}

// Apply a successful subscription payment to a user
function applySubscription(user, planId) {
  const plan = PLANS[planId];
  if (!plan) return;
  const now = Date.now();
  // If they already have an active plan, extend from the current expiry
  const base = (user.subscription && user.subscription.active && user.subscription.expiresAt > now)
    ? user.subscription.expiresAt
    : now;
  user.subscription = {
    active: true,
    plan: plan.id,
    activatedAt: now,
    expiresAt: base + plan.durationMs
  };
  // Each new subscription period refreshes the free-message allowance, so a
  // renewal gives the member 5 fresh free messages again.
  user.freeMessagesUsed = 0;
  user.verified = true;
}

// Apply a successful credit bundle payment
function applyCredits(user, credits) {
  user.credits = Number(user.credits || 0) + Number(credits || 0);
}

// Apply a successful Hookup-page unlock payment.
// Now grants 7 days of access (HOOKUP_UNLOCK_DURATION_MS) instead of permanent.
// Re-paying while still active simply restarts the 7-day window from now.
function applyHookupUnlock(user) {
  user.hookupUnlocked = true;
  user.hookupUnlockedAt = Date.now(); // 7-day window is derived from this timestamp
}

// ---- Per-member Hookup chat unlock ------------------------------------------
// A hookup member's PROFILE can be browsed by anyone who unlocked the Hookup
// page, but TEXTING a hookup member costs a one-time HOOKUP_CHAT_PRICE. Once
// paid, that thread stays open forever. We track unlocks in a shared store
// keyed `${payerId}:${targetId}`.
const { hookupChatUnlocks } = require('../data/store');
const threadKey = (a, b) => `${a}:${b}`;

function hasHookupChatUnlock(payerId, targetId) {
  return hookupChatUnlocks.has(threadKey(payerId, targetId));
}
function applyHookupChatUnlock(payerId, targetId) {
  hookupChatUnlocks.set(threadKey(payerId, targetId), { ts: Date.now() });
}

// ---- Feature gates (server-side authoritative) ----
// Returns { ok:true } or { ok:false, code, reason } — code is a machine tag
// the frontend uses to decide whether to open Subscribe or Buy Credits.
function checkPostMedia(user, hasMedia, currentMediaPostCount) {
  if (!hasMedia) return { ok: true };
  if (isSubscribed(user)) return { ok: true };
  if (currentMediaPostCount >= FREE_LIMITS.maxPostMedia) {
    return { ok: false, code: 'need_subscription', reason: `Free members can only post up to ${FREE_LIMITS.maxPostMedia} pictures/videos. Subscribe to post unlimited.` };
  }
  return { ok: true };
}

function checkPhotoGallery(user, incomingCount) {
  if (isSubscribed(user)) return { ok: true };
  if (incomingCount > FREE_LIMITS.maxPhotos) {
    return { ok: false, code: 'need_subscription', reason: `Free members can only keep ${FREE_LIMITS.maxPhotos} gallery photos. Subscribe to add unlimited.` };
  }
  return { ok: true };
}

// Chat gating — messaging is a verified (subscribed) feature.
// Free members can only VIEW profiles; sending any message requires an active
// subscription. Verified members get FREE_LIMITS.freeMessagesTotal free messages
// per subscription period, capped at FREE_LIMITS.freeRepliesPerChat free messages
// per chat thread — beyond that each message costs 1 credit.
// threadFreeUsed = number of free messages already used in this chat thread.
function checkChatSend(user, threadFreeUsed) {
  if (!isSubscribed(user)) {
    return { ok: false, code: 'need_subscription', reason: 'Messaging is a verified feature. Subscribe to start chatting with members.' };
  }
  const totalFreeUsed = user.freeMessagesUsed || 0;
  if (totalFreeUsed < FREE_LIMITS.freeMessagesTotal && (threadFreeUsed || 0) < FREE_LIMITS.freeRepliesPerChat) {
    return { ok: true, chargeCredit: false, consumeFree: true };
  }
  if ((user.credits || 0) > 0) {
    return { ok: true, chargeCredit: true };
  }
  return { ok: false, code: 'need_credits', reason: `Your ${FREE_LIMITS.freeMessagesTotal} free messages are used up. Buy credits to keep chatting (1 credit = 1 message).` };
}

// ---- Hookup-section chat gate --------------------------------------------
// Applies ONLY when texting a member on the Hookup page. After the member has
// unlocked the Hookup page (KES 100, valid for the whole 7-day week) they can
// chat freely — NO subscription and NO extra per-member unlock — but each
// message costs 1 credit. Once the week expires they must unlock again.
function checkHookupChatSend(user) {
  if (!isHookupActive(user)) {
    return { ok: false, code: 'need_hookup', reason: 'Your Hookup access has expired. Unlock it again with KES 100 to keep chatting for the week.' };
  }
  if ((user.credits || 0) > 0) {
    return { ok: true, chargeCredit: true };
  }
  return { ok: false, code: 'need_credits', reason: 'Chatting on the Hookup page is free of any subscription — it only costs 1 credit per message. Buy credits to keep chatting.' };
}

module.exports = {
  PLANS, CREDIT_BUNDLES, HOOKUP_PRICE, HOOKUP_CHAT_PRICE, HOOKUP_UNLOCK_DURATION_MS, FREE_LIMITS,
  isSubscribed, isVerified, isHookupActive, hookupExpiresAt, billingSummary,
  applySubscription, applyCredits, applyHookupUnlock,
  applyHookupChatUnlock, hasHookupChatUnlock,
  checkPostMedia, checkPhotoGallery, checkChatSend, checkHookupChatSend
};
