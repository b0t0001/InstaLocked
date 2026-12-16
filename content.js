"use strict";

/*
 * InstaLocked
 *
 * Privacy: this script runs entirely in the browser. It makes no network
 * requests, reads no cookies, stores no Instagram data, and does not maintain
 * a copy of your following list.
 *
 * Behavior:
 *   1. Keeps Instagram's home page usable.
 *   2. Removes posts labeled Sponsored or Suggested.
 *   3. Removes posts with a top-of-post Follow button (normally non-followed
 *      accounts).
 *   4. Removes recommendation modules and the right-hand suggestion rail.
 *   5. Keeps already-seen followed-account posts eligible, but caps each full
 *      page load at 40 unique followed posts. Refreshing resets the cap.
 */

const SETTINGS = Object.freeze({
  // Keep a finite Home feed, but reset it only on a full page refresh.
  finiteFeedEnabled: true,

  // Count unique followed-account posts accepted since this page load.
  maxFollowedPostsPerVisit: 40,

  // Do not stop at Instagram's “caught up” marker; already-seen followed posts
  // are still eligible until the 40-post cap is reached.
  respectCaughtUpBoundary: false,

  // Keep Stories because they normally come from accounts you follow.
  keepStories: true,

  // Set false if you want Instagram's right-side suggestion panel back.
  hideSuggestionSidebar: true,

  // Once the user reaches the bottom, wait this long for another accepted
  // followed-account post. A stalled Instagram spinner does not prevent the
  // feed from ending; only real accepted-post progress resets this timer.
  endDetectionDelayMs: 6500
});

const HIDDEN_CLASS = "igfo-hidden";
const KEPT_CLASS = "igfo-kept";
const NEUTRAL_UNREAD_BADGE_CLASS = "igfo-neutral-unread-badge";
const NOTIFICATION_POPUP_CLASS = "igfo-notification-popup";
const NATIVE_ROUTE_BAR_CLASS = "igfo-native-route-progress";
const STARTUP_COVER_ID = "igfo-startup-cover";
const END_CARD_ID = "igfo-end-card";
const FINISHED_UNTIL_STORAGE_KEY = "igfo-finished-until";
const LEGACY_FINISHED_DATE_STORAGE_KEY = "igfo-finished-local-date";
const FEED_LOCK_DURATION_MS = 12 * 60 * 60 * 1000;

const EXACT_BLOCK_TEXT = new Set([
  "sponsored",
  "ad",
  "advertisement",
  "promoted",
  "paid partnership",
  "suggested for you",
  "suggested posts",
  "because you watched",
  "because you follow",
  "recommended for you"
]);

const BLOCK_TEXT_PREFIXES = [
  "sponsored",
  "advertisement",
  "promoted",
  "paid partnership with",
  "about this ad"
];

const CAUGHT_UP_EXACT_TEXT = new Set([
  "you're all caught up",
  "you’re all caught up",
  "you've seen all new posts",
  "you’ve seen all new posts",
  "you've seen all recent posts",
  "you’ve seen all recent posts",
  "all caught up"
]);

const CAUGHT_UP_TEXT_PREFIXES = [
  "you've seen all new posts",
  "you’ve seen all new posts",
  "you've seen all recent posts",
  "you’ve seen all recent posts",
  "you're all caught up",
  "you’re all caught up"
];

const REMOVABLE_MODULE_LABELS = new Set([
  "sponsored",
  "advertisement",
  "promoted",
  "suggested for you",
  "suggested posts",
  "recommended for you"
]);

const SHORT_UI_TEXT_SELECTOR =
  'span, h1, h2, h3, a, button, div[role="button"]';

let scanTimer = null;
let appReadyTimer = null;
let endCheckTimer = null;
let homeLockReadyTimer = null;
let pendingHomeAnchorSignature = "";
let currentUrl = location.href;
let allowedArticles = [];
let caughtUpMarker = null;
let feedLocked = false;
let feedLockedUntil = 0;
let completionStateReady = false;
let completionCardFocused = false;
let nextArticleId = 1;
let acceptedFeedFingerprint = "";
const acceptedPostKeysThisVisit = new Set();
let bottomProbeStartedAt = null;
let bottomProbeFingerprint = "";

let scanNeedsFeed = false;
let scanNeedsModules = false;
let scanNeedsEndCheck = false;
let visualScanFrame = null;
let visualScanNeedsRouteBar = false;
let visualScanNeedsBadges = false;
let visualScanNeedsStories = false;
const pendingStoryScanRoots = new Set();
let scrollScanTimer = null;
let viewportChangeTimer = null;
let caughtUpSearchNeeded = true;
let lastHomeAnchorGeometry = null;

// Classification entries are keyed by the post identity currently rendered
// by an article node. Acceptance state prevents carousel-only DOM churn from
// making a followed post repeatedly disappear and reappear.
const articleClassification = new WeakMap();
const articleAcceptance = new WeakMap();
const dirtyArticles = new WeakSet();

function normalizeText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isHomePage() {
  return location.hostname === "www.instagram.com" && location.pathname === "/";
}

function viewportWidth() {
  return Math.max(1, window.visualViewport?.width || window.innerWidth || 1);
}

function viewportHeight() {
  return Math.max(1, window.visualViewport?.height || window.innerHeight || 1);
}

function usesCompactLayout() {
  return window.matchMedia?.("(max-width: 900px), (pointer: coarse)").matches ||
    viewportWidth() <= 900;
}

async function readStoredFinishedUntil() {
  try {
    const stored = await browser.storage.local.get([
      FINISHED_UNTIL_STORAGE_KEY,
      LEGACY_FINISHED_DATE_STORAGE_KEY
    ]);

    // V0.8 stored only a calendar date, so its original completion time cannot
    // be recovered accurately. Remove that legacy marker rather than silently
    // creating a fresh 12-hour lock during the upgrade.
    if (stored[LEGACY_FINISHED_DATE_STORAGE_KEY]) {
      browser.storage.local
        .remove(LEGACY_FINISHED_DATE_STORAGE_KEY)
        .catch(() => {});
    }

    const finishedUntil = Number(stored[FINISHED_UNTIL_STORAGE_KEY] || 0);
    return Number.isFinite(finishedUntil) ? finishedUntil : 0;
  } catch (_) {
    return 0;
  }
}

function writeFinishedUntil(finishedUntil) {
  browser.storage.local
    .set({ [FINISHED_UNTIL_STORAGE_KEY]: finishedUntil })
    .catch(() => {
      // The in-memory lock still works if extension storage is unavailable.
    });
}

function clearStoredFinishedUntil() {
  browser.storage.local
    .remove([
      FINISHED_UNTIL_STORAGE_KEY,
      LEGACY_FINISHED_DATE_STORAGE_KEY
    ])
    .catch(() => {
      // Nothing else is required when extension storage is unavailable.
    });
}

async function initializePersistedFeedLock() {
  // V1.2.1 uses a per-page-load 40-post cap only. Never restore or create the
  // old 12-hour lock; a browser refresh naturally starts a fresh 40-post visit.
  feedLocked = false;
  feedLockedUntil = 0;
  clearStoredFinishedUntil();
}

function feedLockIsCurrent() {
  return false;
}

function rememberFinishedFor12Hours() {
  // Legacy no-op. V1.2.1 never persists a Home-feed lock.
}

function clearLockedHomePresentation() {
  if (homeLockReadyTimer !== null) {
    window.clearTimeout(homeLockReadyTimer);
    homeLockReadyTimer = null;
  }
  pendingHomeAnchorSignature = "";
  lastHomeAnchorGeometry = null;
  document.documentElement.classList.remove("igfo-home-lock-ready");
}

function applyImmediateRouteClasses() {
  const onHomePage = isHomePage();
  document.documentElement.classList.toggle("igfo-active", onHomePage);
  document.documentElement.classList.toggle(
    "igfo-state-pending",
    onHomePage && !completionStateReady
  );

  document.documentElement.classList.toggle(
    "igfo-feed-finished",
    completionStateReady && feedLockIsCurrent()
  );

  // A URL change to / happens before Instagram has replaced Messages/Profile
  // with the real Home DOM. Never let the completion card key off the URL
  // alone. It becomes visible only after enforceLockedFeed() measures an
  // actual Home article column and adds igfo-home-lock-ready.
  if (!onHomePage) clearLockedHomePresentation();
}

function setPageState() {
  const active = isHomePage();

  if (feedLocked && !feedLockIsCurrent()) {
    unlockFiniteFeed({ clearPersistence: true });
    removeEndCard();
    revealManagedElements();
    allowedArticles = [];
    caughtUpMarker = null;
    caughtUpSearchNeeded = true;
    acceptedFeedFingerprint = "";
    resetBottomProbe();
  }

  document.documentElement.classList.toggle("igfo-active", active);
  document.documentElement.classList.remove("igfo-state-pending");
  document.documentElement.classList.toggle(
    "igfo-feed-finished",
    feedLockIsCurrent()
  );

  if (!active && !feedLocked) {
    unlockFiniteFeed();
    removeEndCard();
    revealManagedElements();
    allowedArticles = [];
    caughtUpMarker = null;
  }

  // When the feed is inside its 12-hour lock, navigating into Stories
  // must not clear its hidden nodes, feed region, or completion card. The
  // finished flag stays present, but its CSS is scoped to igfo-active (Home),
  // so Story media is unaffected and returning to / blocks Home immediately.
  return active;
}

function revealManagedElements() {
  document.querySelectorAll(`.${HIDDEN_CLASS}`).forEach((element) => {
    element.classList.remove(HIDDEN_CLASS);
    element.removeAttribute("data-igfo-reason");
  });

  document.querySelectorAll(`.${KEPT_CLASS}`).forEach((element) => {
    element.classList.remove(KEPT_CLASS);
  });

}

function hideElement(element, reason) {
  if (!(element instanceof HTMLElement)) return;
  element.classList.add(HIDDEN_CLASS);
  element.classList.remove(KEPT_CLASS);
  element.dataset.igfoReason = reason;
}

function keepElement(element) {
  if (!(element instanceof HTMLElement)) return;
  element.classList.remove(HIDDEN_CLASS);
  element.removeAttribute("data-igfo-reason");
  element.classList.add(KEPT_CLASS);
}

function exactVisibleTextElements(root, wantedText) {
  if (!(root instanceof Element)) return [];

  // Restrict checks to elements Instagram normally uses for short UI labels.
  // Reading innerText from every container in the page would repeatedly walk
  // large subtrees and become expensive on a live feed.
  return Array.from(
    root.querySelectorAll('span, h1, h2, h3, a, button, div[role="button"]')
  ).filter((element) => normalizeText(element.textContent) === wantedText);
}

function isBlockedLabel(value) {
  const text = normalizeText(value);
  if (!text || text.length > 180) return false;
  if (EXACT_BLOCK_TEXT.has(text)) return true;
  return BLOCK_TEXT_PREFIXES.some(
    (prefix) => text === prefix || text.startsWith(`${prefix} `)
  );
}

function articleHasBlockedLabel(article) {
  const header = article.querySelector("header");
  const articleRect = article.getBoundingClientRect();
  const articleHasGeometry =
    articleRect.width > 0 && articleRect.height > 0;
  const candidates = (header || article).querySelectorAll(
    'span, a, button, div[role="button"], [aria-label], [title]'
  );

  for (const element of candidates) {
    const rect = element.getBoundingClientRect();

    // During a carousel rebuild, detached or transitional controls can briefly
    // report zero-sized rectangles. Never treat those as header labels.
    if (
      !articleHasGeometry ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      continue;
    }

    const relativeTop = rect.top - articleRect.top;

    // shortcut: without a header element, use geometry until a better feed marker is verified.
    if (relativeTop < -20 || relativeTop > 300) continue;

    if (
      isBlockedLabel(element.textContent) ||
      isBlockedLabel(element.getAttribute("aria-label")) ||
      isBlockedLabel(element.getAttribute("title"))
    ) {
      return true;
    }
  }

  return false;
}

function articleHasHeaderFollowButton(article) {
  const articleRect = article.getBoundingClientRect();

  // A transitional or detached carousel subtree can report every rectangle at
  // (0, 0). Without this guard, an unrelated Follow control lower in the post
  // can be mistaken for a header-level Follow button.
  if (articleRect.width <= 0 || articleRect.height <= 0) return false;

  const controls = article.querySelectorAll('button, div[role="button"]');

  for (const control of controls) {
    if (normalizeText(control.textContent) !== "follow") continue;

    const rect = control.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;

    const relativeTop = rect.top - articleRect.top;

    // Suggested posts place the Follow control in the post header. Limiting the
    // search to the first 220 px avoids matching unrelated controls lower down.
    if (relativeTop >= -10 && relativeTop <= 220) {
      return true;
    }
  }

  return false;
}

function isCaughtUpText(value) {
  const text = normalizeText(value);
  if (!text || text.length > 220) return false;

  return (
    CAUGHT_UP_EXACT_TEXT.has(text) ||
    CAUGHT_UP_TEXT_PREFIXES.some((prefix) => text.startsWith(prefix))
  );
}

function findCaughtUpMarker() {
  const candidates = document.querySelectorAll(
    'main span, main div, main h1, main h2, main h3, main [dir="auto"], main [role="heading"]'
  );

  for (const candidate of candidates) {
    if (isCaughtUpText(candidate.textContent)) return candidate;
  }

  return null;
}

function isAfterCaughtUpMarker(article) {
  if (!caughtUpMarker || !caughtUpMarker.isConnected) return false;
  return Boolean(
    caughtUpMarker.compareDocumentPosition(article) & Node.DOCUMENT_POSITION_FOLLOWING
  );
}

function articleKey(article) {
  if (!(article instanceof HTMLElement)) return "";

  const postLinks = 'a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]';
  const permalink = article.querySelector("time")?.closest(postLinks) ||
    article.querySelector("header")?.querySelector?.(postLinks) ||
    article.querySelector(postLinks);

  if (permalink instanceof HTMLAnchorElement) {
    try {
      return new URL(permalink.href, location.origin).pathname;
    } catch (_) {
      // Fall through to a stable per-node identifier.
    }
  }

  // Carousel updates can temporarily remove a link from an accepted post.
  const accepted = articleAcceptance.get(article);
  if (accepted) return accepted.key;

  if (!article.dataset.igfoArticleId) {
    article.dataset.igfoArticleId = String(nextArticleId);
    nextArticleId += 1;
  }

  return `node:${article.dataset.igfoArticleId}`;
}

function resetBottomProbe() {
  bottomProbeStartedAt = null;
  bottomProbeFingerprint = "";
}

function updateAcceptedFeedProgress() {
  const nextFingerprint = allowedArticles.map(articleKey).join("|");

  if (nextFingerprint !== acceptedFeedFingerprint) {
    acceptedFeedFingerprint = nextFingerprint;
    resetBottomProbe();
  }
}

function resetArticleStateForNewIdentity(article, key) {
  const cached = articleClassification.get(article);
  const accepted = articleAcceptance.get(article);

  if (
    (cached && cached.key !== key) ||
    (accepted && accepted.key !== key)
  ) {
    articleClassification.delete(article);
    articleAcceptance.delete(article);
    dirtyArticles.add(article);
  }
}

function rememberAcceptedArticle(article, key) {
  const accepted = articleAcceptance.get(article);

  if (!accepted || accepted.key !== key) {
    articleAcceptance.set(article, { key });
  }
}

function classifyArticleContent(article, key) {
  if (!(article instanceof HTMLElement)) return "";

  resetArticleStateForNewIdentity(article, key);

  const accepted = articleAcceptance.get(article);

  // Keep admitted posts stable throughout interaction and same-document navigation.
  if (accepted?.key === key || acceptedPostKeysThisVisit.has(key)) {
    dirtyArticles.delete(article);
    return "";
  }

  const cached = articleClassification.get(article);
  // A hidden article reports zero geometry, so rescanning can clear its own
  // reason to be hidden and make it flash back into the feed.
  if (cached?.reason && cached.key === key) return cached.reason;
  if (
    !dirtyArticles.has(article) &&
    cached &&
    cached.key === key
  ) {
    return cached.reason;
  }

  let reason = "";

  if (articleHasBlockedLabel(article)) {
    reason = "Instagram labeled this post as sponsored or suggested.";
  } else if (articleHasHeaderFollowButton(article)) {
    reason = "The post header offers Follow, indicating a non-followed account.";
  }

  articleClassification.set(article, { key, reason });
  dirtyArticles.delete(article);

  if (reason) {
    articleAcceptance.delete(article);
  }

  return reason;
}

function hideRepostAttribution(article) {
  const header = article.querySelector("header");
  if (!header) return;

  for (const label of header.querySelectorAll("span")) {
    const text = normalizeText(label.textContent);
    if (!/^(?:reposted by .+|.+ reposted(?: this(?: post| reel)?)?)$/.test(text)) continue;

    let row = label;
    // Include avatars beside the label without hiding the rest of the header.
    while (
      row.parentElement &&
      row.parentElement !== header &&
      normalizeText(row.parentElement.textContent) === text &&
      !row.parentElement.querySelector("button, [role='button']")
    ) {
      row = row.parentElement;
    }
    row.classList.add("igfo-repost-attribution");
  }
}

function processArticles() {
  const articles = Array.from(document.querySelectorAll("main article:not(article article)"));

  if (feedLocked) {
    enforceLockedFeed();
    return;
  }

  if (SETTINGS.finiteFeedEnabled && SETTINGS.respectCaughtUpBoundary) {
    if (
      caughtUpSearchNeeded ||
      (caughtUpMarker && !caughtUpMarker.isConnected)
    ) {
      caughtUpMarker = findCaughtUpMarker();
      caughtUpSearchNeeded = false;
    }
  } else {
    // Already-seen followed posts remain eligible. The only Home-feed boundary
    // is the 40 unique followed posts accepted during this page load.
    caughtUpMarker = null;
    caughtUpSearchNeeded = false;
  }

  allowedArticles = [];
  const acceptedKeysThisPass = new Set();
  const keys = articles.map(articleKey);

  // Reconcile before applying the cap so an earlier duplicate can use the slot.
  articles.forEach((article, index) => {
    const key = keys[index];
    const fallbackKey = `node:${article.dataset.igfoArticleId}`;
    if (key && key !== fallbackKey && acceptedPostKeysThisVisit.delete(fallbackKey)) {
      acceptedPostKeysThisVisit.add(key);
    }
  });

  articles.forEach((article, index) => {
    const key = keys[index];
    const blockedReason = classifyArticleContent(article, key);

    if (blockedReason) {
      hideElement(article, blockedReason);
      return;
    }

    hideRepostAttribution(article);

    // Instagram can briefly mount two article wrappers for the same carousel
    // during a media transition. Keep both wrappers visually stable, but count
    // the post only once toward the finite-feed limit.
    if (acceptedKeysThisPass.has(key)) {
      keepElement(article);
      rememberAcceptedArticle(article, key);
      return;
    }

    if (
      SETTINGS.finiteFeedEnabled &&
      SETTINGS.respectCaughtUpBoundary &&
      isAfterCaughtUpMarker(article)
    ) {
      hideElement(article, "This post appears after Instagram's caught-up boundary.");
      return;
    }

    const alreadyCountedThisVisit = acceptedPostKeysThisVisit.has(key);
    if (
      SETTINGS.finiteFeedEnabled &&
      !alreadyCountedThisVisit &&
      acceptedPostKeysThisVisit.size >= SETTINGS.maxFollowedPostsPerVisit
    ) {
      hideElement(article, `Finite feed cap reached (${SETTINGS.maxFollowedPostsPerVisit} posts).`);
      return;
    }

    keepElement(article);
    rememberAcceptedArticle(article, key);
    acceptedKeysThisPass.add(key);
    acceptedPostKeysThisVisit.add(key);
    allowedArticles.push(article);
  });

  updateAcceptedFeedProgress();
}

function closestSafeModule(element) {
  let current = element;

  for (let depth = 0; current && depth < 7; depth += 1) {
    if (!(current instanceof HTMLElement)) return null;
    if (current.matches("main, body, html")) return null;

    const articleCount = current.querySelectorAll("article").length;
    const textLength = normalizeText(current.innerText).length;

    // Recommendation blocks are generally compact and contain no real posts.
    if (articleCount === 0 && textLength > 0 && textLength < 1800) {
      const rect = current.getBoundingClientRect();
      if (rect.height >= 60 && rect.height <= 1200) return current;
    }

    current = current.parentElement;
  }

  return null;
}

function removeRecommendationModules() {
  const candidates = document.body.querySelectorAll(SHORT_UI_TEXT_SELECTOR);

  for (const element of candidates) {
    const label = normalizeText(element.textContent);
    if (!REMOVABLE_MODULE_LABELS.has(label) || element.closest("article")) continue;

    const module = closestSafeModule(element);
    if (module) hideElement(module, `Removed blocked module: ${label}`);
  }
}

function removeSuggestionSidebar() {
  if (!SETTINGS.hideSuggestionSidebar) return;

  const main = document.querySelector("main");
  if (!main) return;

  const pageWidth = document.documentElement.clientWidth;
  const labels = exactVisibleTextElements(document.body, "suggested for you");

  for (const label of labels) {
    if (label.closest("article")) continue;

    const rect = label.getBoundingClientRect();
    if (rect.left < pageWidth * 0.55) continue;

    let candidate = label.parentElement;
    for (let depth = 0; candidate && depth < 8; depth += 1) {
      const candidateRect = candidate.getBoundingClientRect();
      if (
        candidateRect.width >= 220 &&
        candidateRect.width <= 520 &&
        candidateRect.height >= 100 &&
        !candidate.contains(main)
      ) {
        hideElement(candidate, "Removed Instagram's suggestion sidebar.");
        break;
      }
      candidate = candidate.parentElement;
    }
  }
}

function hideLoadingTail() {
  if (!SETTINGS.finiteFeedEnabled) return;

  const reachedCap = acceptedPostKeysThisVisit.size >= SETTINGS.maxFollowedPostsPerVisit;
  const boundary = allowedArticles.at(-1) || caughtUpMarker;

  // Keep Instagram's loader alive while it may still find new posts from
  // followed accounts. Hide it only after Instagram says there are no new
  // posts, or after the finite safety cap has actually been reached.
  if (!boundary || (!caughtUpMarker && !reachedCap)) return;

  const loaders = document.querySelectorAll(
    'main svg[aria-label*="Loading" i], main [role="progressbar"]'
  );

  for (const loader of loaders) {
    if (loader.closest("article")) continue;
    const position = boundary.compareDocumentPosition(loader);
    if (!(position & Node.DOCUMENT_POSITION_FOLLOWING)) continue;

    let wrapper = loader.parentElement;
    for (let depth = 0; wrapper && depth < 4; depth += 1) {
      const rect = wrapper.getBoundingClientRect();
      if (wrapper.querySelectorAll("article").length === 0 && rect.height <= 320) {
        hideElement(wrapper, "Removed the infinite-feed loading sentinel.");
        break;
      }
      wrapper = wrapper.parentElement;
    }
  }
}

function isVisible(element) {
  if (!(element instanceof Element)) return false;
  if (element.closest(`.${HIDDEN_CLASS}`)) return false;

  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;

  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function hasVisibleFeedLoader() {
  const loaders = document.querySelectorAll(
    'main [role="progressbar"], main [aria-label*="loading" i], main svg[aria-label*="loading" i]'
  );
  return Array.from(loaders).some(isVisible);
}

function isAtDocumentBottom() {
  const root = document.documentElement;
  const scrollBottom = window.scrollY + window.innerHeight;
  return scrollBottom >= root.scrollHeight - 220;
}

function feedLooksExhausted() {
  // V1.2.1 does not end the feed because Instagram says the user is caught up
  // or because loading stalls. Only the explicit 40-post cap ends this visit.
  return false;
}

function scheduleEndCheck() {
  if (!SETTINGS.finiteFeedEnabled) return;
  if (endCheckTimer !== null) window.clearTimeout(endCheckTimer);
  if (!isAtDocumentBottom()) return;

  const elapsed = bottomProbeStartedAt === null
    ? 0
    : Date.now() - bottomProbeStartedAt;
  const delay = bottomProbeStartedAt === null
    ? 250
    : Math.max(150, SETTINGS.endDetectionDelayMs - elapsed + 80);

  endCheckTimer = window.setTimeout(() => {
    endCheckTimer = null;
    if (!isHomePage()) return;
    queueScan({ end: true });
  }, delay);
}

function buildEndCard() {
  const card = document.createElement("section");
  card.id = END_CARD_ID;
  card.setAttribute("aria-live", "polite");
  card.setAttribute("aria-label", "End of finite Instagram feed");

  const title = document.createElement("strong");
  title.className = "igfo-end-title";

  const message = document.createElement("p");
  message.className = "igfo-end-message";

  card.append(title, message);
  return card;
}

function mountEndCard(card) {
  if (!(card instanceof HTMLElement)) return;
  const mount = document.body || document.documentElement;
  if (card.parentElement !== mount) mount.append(card);
}

function ensureEndCard() {
  if (!SETTINGS.finiteFeedEnabled) {
    removeEndCard();
    return;
  }

  const reachedCap =
    acceptedPostKeysThisVisit.size >= SETTINGS.maxFollowedPostsPerVisit;

  if (!reachedCap || !isAtDocumentBottom()) {
    removeEndCard();
    return;
  }

  if (endCheckTimer !== null) {
    window.clearTimeout(endCheckTimer);
    endCheckTimer = null;
  }

  const card = document.getElementById(END_CARD_ID) || buildEndCard();
  const title = card.querySelector(".igfo-end-title");
  const message = card.querySelector(".igfo-end-message");

  if (title) title.textContent = `${SETTINGS.maxFollowedPostsPerVisit}-post limit reached.`;
  if (message) message.textContent = "Refresh Instagram to check for new posts.";

  mountEndCard(card);
  document.documentElement.classList.add("igfo-cap-reached");
}

function storySelector() {
  return 'a[href^="/stories/"], a[href*="/stories/"], button[aria-label*="story" i], [role="button"][aria-label*="story" i]';
}

function lockFiniteFeed(card) {
  if (!SETTINGS.finiteFeedEnabled) return;
  if (!(card instanceof HTMLElement)) return;

  rememberFinishedFor12Hours();
  completionCardFocused = false;
  document.documentElement.classList.add("igfo-feed-finished");
  enforceLockedFeed();
}

function unlockFiniteFeed({ clearPersistence = false } = {}) {
  feedLocked = false;
  feedLockedUntil = 0;
  completionCardFocused = false;
  clearLockedHomePresentation();
  document.documentElement.classList.remove(
    "igfo-feed-finished",
    "igfo-route-transitioning"
  );

  if (clearPersistence) clearStoredFinishedUntil();
}

function validHomeArticleRect(article) {
  if (!(article instanceof HTMLElement)) return null;
  const rect = article.getBoundingClientRect();
  const compact = usesCompactLayout();
  const minimumWidth = compact ? Math.min(220, viewportWidth() * 0.65) : 280;
  const lowerLookahead = compact ? 480 : 800;

  if (rect.width < minimumWidth || rect.height < 180) return null;
  if (rect.right <= 0 || rect.left >= viewportWidth()) return null;
  if (rect.bottom <= (compact ? 40 : 70)) return null;
  if (rect.top >= viewportHeight() + lowerLookahead) return null;
  return rect;
}

function findHomeFeedAnchor() {
  const candidates = Array.from(document.querySelectorAll("main article"))
    .map((article) => ({ article, rect: validHomeArticleRect(article) }))
    .filter((entry) => entry.rect);

  if (candidates.length === 0) return null;

  // Prefer the first real feed article in document order. Its horizontal
  // center matches the Stories/feed column much more reliably than viewport
  // centering, especially with Instagram's left navigation rail.
  return candidates[0].rect;
}

function applyHomeCardGeometry(rect = null) {
  const availableWidth = viewportWidth();
  const availableHeight = viewportHeight();
  const root = document.documentElement;

  // Firefox for Android uses a narrow, dynamically resized visual viewport.
  // Center the completion card directly in that viewport rather than applying
  // desktop feed-column minimums that can push the card off-screen.
  if (usesCompactLayout()) {
    const horizontalInset = 12;
    const maximumWidth = Math.max(1, availableWidth - horizontalInset * 2);
    const measuredWidth = rect?.width || maximumWidth;
    const width = Math.min(maximumWidth, Math.max(240, measuredWidth));
    const desiredTop = rect?.top ?? 120;
    const top = Math.min(
      Math.max(104, desiredTop),
      Math.max(104, availableHeight - 220)
    );

    root.style.setProperty("--igfo-end-card-left", `${Math.round(availableWidth / 2)}px`);
    root.style.setProperty("--igfo-end-card-top", `${Math.round(top)}px`);
    root.style.setProperty("--igfo-end-card-width", `${Math.round(width)}px`);
    return;
  }

  if (!rect) return;

  const width = Math.min(585, Math.max(420, rect.width));
  const halfWidth = width / 2;
  const center = Math.min(
    availableWidth - halfWidth - 24,
    Math.max(halfWidth + 24, rect.left + rect.width / 2)
  );
  const top = Math.min(
    Math.max(150, rect.top),
    Math.max(150, availableHeight - 190)
  );

  root.style.setProperty("--igfo-end-card-left", `${Math.round(center)}px`);
  root.style.setProperty("--igfo-end-card-top", `${Math.round(top)}px`);
  root.style.setProperty("--igfo-end-card-width", `${Math.round(width)}px`);
}

function scheduleLockedHomePresentation(anchorRect) {
  lastHomeAnchorGeometry = {
    left: anchorRect.left,
    top: anchorRect.top,
    width: anchorRect.width,
    height: anchorRect.height
  };

  const signature = [
    Math.round(anchorRect.left),
    Math.round(anchorRect.top),
    Math.round(anchorRect.width),
    Math.round(anchorRect.height)
  ].join(":");

  applyHomeCardGeometry(anchorRect);

  if (homeLockReadyTimer !== null && pendingHomeAnchorSignature === signature) {
    return;
  }

  if (homeLockReadyTimer !== null) window.clearTimeout(homeLockReadyTimer);
  pendingHomeAnchorSignature = signature;

  // Instagram changes the URL before the Home page exists. Waiting briefly
  // after a real article column appears gives the Stories row and Home shell a
  // paint opportunity, while all posts remain visibility:hidden underneath.
  homeLockReadyTimer = window.setTimeout(() => {
    homeLockReadyTimer = null;
    if (!feedLockIsCurrent() || !isHomePage()) return;

    const freshAnchor = findHomeFeedAnchor();
    if (!freshAnchor) {
      pendingHomeAnchorSignature = "";
      queueScan({ feed: true, end: true });
      return;
    }

    lastHomeAnchorGeometry = {
      left: freshAnchor.left,
      top: freshAnchor.top,
      width: freshAnchor.width,
      height: freshAnchor.height
    };
    applyHomeCardGeometry(freshAnchor);
    document.documentElement.classList.add("igfo-home-lock-ready");
    document.documentElement.classList.remove("igfo-route-transitioning");

    document.querySelectorAll("main article").forEach((article) => {
      hideElement(article, "Post feed is locked for 12 hours.");
    });
  }, 160);
}

function enforceLockedFeed() {
  if (!feedLocked || !isHomePage()) return;

  let card = document.getElementById(END_CARD_ID);
  if (!card) card = buildEndCard();

  const title = card.querySelector(".igfo-end-title");
  const message = card.querySelector(".igfo-end-message");
  if (title) title.textContent = "You’ve seen all the new posts.";
  if (message) message.textContent = "Instagram’s home feed is blocked for 12 hours.";
  mountEndCard(card);

  // If this is a retained Instagram DOM, release article-level helper classes
  // only for measurement. The finished-state CSS still keeps every article
  // invisible, so this cannot create a post flash.
  if (!document.documentElement.classList.contains("igfo-home-lock-ready")) {
    document.querySelectorAll("main article").forEach((article) => {
      article.classList.remove(HIDDEN_CLASS);
      article.classList.remove(KEPT_CLASS);
    });

    const anchor = findHomeFeedAnchor();
    if (!anchor) {
      clearLockedHomePresentation();
      homeLockReadyTimer = window.setTimeout(() => {
        homeLockReadyTimer = null;
        if (feedLockIsCurrent() && isHomePage()) queueScan({ feed: true, end: true });
      }, 180);
      return;
    }

    scheduleLockedHomePresentation(anchor);
    return;
  }

  document.querySelectorAll("main article").forEach((article) => {
    hideElement(article, "Post feed is locked for 12 hours.");
  });

  // Hide only small loading indicators beneath the measured feed column.
  document
    .querySelectorAll(
      'main [role="progressbar"], main [aria-label*="loading" i], main svg[aria-label*="loading" i]'
    )
    .forEach((loader) => {
      if (!(loader instanceof HTMLElement || loader instanceof SVGElement)) return;
      const rect = loader.getBoundingClientRect();
      if (rect.width > 360 || rect.height > 360) return;
      if (loader instanceof HTMLElement) {
        hideElement(loader, "Disabled Instagram's post-feed loader.");
      } else {
        loader.classList.add(HIDDEN_CLASS);
      }
    });
}

function removeEndCard() {
  document.getElementById(END_CARD_ID)?.remove();
  document.documentElement.classList.remove("igfo-cap-reached");
}

function isStoryViewerPage() {
  return location.hostname === "www.instagram.com" &&
    location.pathname.startsWith("/stories/");
}

function looksLikeAvatarImage(image) {
  if (!(image instanceof HTMLImageElement)) return false;

  const rect = image.getBoundingClientRect();
  if (rect.width < 18 || rect.height < 18) return false;
  if (rect.width > 140 || rect.height > 140) return false;

  const ratio = rect.width / rect.height;
  return ratio >= 0.78 && ratio <= 1.22;
}

function markRingSurfaces(root, avatarImage = null) {
  if (!(root instanceof Element)) return;

  root.querySelectorAll("canvas").forEach((canvas) => {
    const rect = canvas.getBoundingClientRect();

    // Only neutralize small, roughly square canvases. This prevents a story's
    // actual photo/video canvas from being desaturated in the viewer.
    if (
      rect.width >= 18 &&
      rect.height >= 18 &&
      rect.width <= 160 &&
      rect.height <= 160 &&
      Math.abs(rect.width - rect.height) <= 24
    ) {
      canvas.classList.add("igfo-story-ring-canvas");
    }
  });

  root.querySelectorAll("svg defs linearGradient stop").forEach((stop) => {
    stop.classList.add("igfo-story-ring-stop");
  });

  root.querySelectorAll("svg circle, svg path").forEach((shape) => {
    const svg = shape.closest("svg");
    const rect = svg?.getBoundingClientRect();
    if (!rect || rect.width > 170 || rect.height > 170) return;

    const stroke = shape.getAttribute("stroke") || getComputedStyle(shape).stroke;
    if (stroke && stroke !== "none" && stroke !== "rgba(0, 0, 0, 0)") {
      shape.classList.add("igfo-story-ring-shape");
    }
  });

  if (!(avatarImage instanceof HTMLImageElement)) return;

  // Some Instagram builds draw the ring as a CSS gradient on a wrapper around
  // the avatar. Touch only a small wrapper surrounding the image, never the
  // image itself, so the profile picture stays in full color.
  let wrapper = avatarImage.parentElement;
  for (let depth = 0; wrapper && depth < 6; depth += 1) {
    const rect = wrapper.getBoundingClientRect();
    const backgroundImage = getComputedStyle(wrapper).backgroundImage;
    const closeToAvatarSize = rect.width <= 180 && rect.height <= 180;

    if (closeToAvatarSize && backgroundImage && /gradient/i.test(backgroundImage)) {
      wrapper.classList.add("igfo-story-ring-background");
      break;
    }

    if (wrapper === root) break;
    wrapper = wrapper.parentElement;
  }
}

function elementsMatchingWithin(root, selector) {
  const matches = [];
  if (!(root instanceof Document || root instanceof Element)) return matches;

  if (root instanceof Element && root.matches(selector)) {
    matches.push(root);
  }

  root.querySelectorAll(selector).forEach((element) => matches.push(element));
  return matches;
}

function markStoryRings(root = document) {
  if (!(root instanceof Document || root instanceof Element)) return;

  // Scan only the Story subtree that changed. Instagram rebuilds the viewer in
  // many small mutation bursts while media loads; rescanning the whole document
  // on every burst can delay the Story itself, especially on Android Firefox.
  const controls = new Set(
    elementsMatchingWithin(
      root,
      'a[href^="/stories/"], a[href*="/stories/"], button[aria-label*="story" i], [role="button"][aria-label*="story" i], [aria-label*="story by" i]'
    )
  );

  for (const control of controls) {
    if (!(control instanceof HTMLElement)) continue;

    const avatars = Array.from(control.querySelectorAll("img")).filter(
      looksLikeAvatarImage
    );

    markRingSurfaces(control, avatars[0] || null);
  }

  if (!isStoryViewerPage()) return;

  // Some neighboring-story avatars have no useful href or aria-label. Inspect
  // only images inside the changed subtree instead of every image on the page.
  elementsMatchingWithin(root, "img").forEach((image) => {
    if (!looksLikeAvatarImage(image)) return;

    let candidate = image.parentElement;
    for (let depth = 0; candidate && depth < 5; depth += 1) {
      const rect = candidate.getBoundingClientRect();
      if (rect.width <= 190 && rect.height <= 190) {
        markRingSurfaces(candidate, image);
      }

      if (rect.width > 220 || rect.height > 220) break;
      candidate = candidate.parentElement;
    }
  });
}


function parseCssColor(value) {
  const match = String(value || "").match(
    /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i
  );
  if (!match) return null;

  return {
    red: Number(match[1]),
    green: Number(match[2]),
    blue: Number(match[3]),
    alpha: match[4] === undefined ? 1 : Number(match[4])
  };
}

function looksLikeRedUnreadBadge(element) {
  if (!(element instanceof HTMLElement)) return false;
  if (element.closest("article")) return false;

  const rect = element.getBoundingClientRect();
  if (
    rect.width < 3 ||
    rect.width > 42 ||
    rect.height < 3 ||
    rect.height > 42
  ) {
    return false;
  }

  const style = window.getComputedStyle(element);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    Number(style.opacity || 1) <= 0
  ) {
    return false;
  }

  const color = parseCssColor(style.backgroundColor);
  if (!color || color.alpha <= 0.15) return false;

  const redDominant =
    color.red >= 175 &&
    color.red >= color.green + 55 &&
    color.red >= color.blue + 35 &&
    color.green <= 155 &&
    color.blue <= 170;
  if (!redDominant) return false;

  const text = normalizeText(element.innerText ?? element.textContent);
  if (text && !/^\d{1,3}\+?$/.test(text)) return false;

  const radiusText = style.borderTopLeftRadius || style.borderRadius || "";
  const numericRadius = Number.parseFloat(radiusText) || 0;
  const circleLike =
    radiusText.includes("%") ||
    numericRadius >= Math.min(rect.width, rect.height) * 0.28;

  return circleLike;
}

function semanticAlertText(element) {
  if (!(element instanceof Element)) return "";

  return normalizeText([
    element.getAttribute("aria-label"),
    element.getAttribute("title"),
    element.getAttribute("href"),
    element.textContent
  ].filter(Boolean).join(" "));
}

function isNotificationOrMessageSemantic(element) {
  const text = semanticAlertText(element);
  if (!text) return false;

  return (
    text.includes("/direct/inbox") ||
    /\bnotifications?\b/.test(text) ||
    /\bmessages?\b/.test(text) ||
    /\bmessenger\b/.test(text)
  );
}

function hasRedPopupPaint(style) {
  const paint = [style.backgroundColor, style.backgroundImage, style.fill].join(" ");
  const colors = paint.match(/rgba?\([^)]*\)|color\(srgb [^)]*\)/gi) || [];
  return colors.some((value) => {
    const color = parseCssColor(value.replace(/^color\(srgb (.*)\)$/i, (_, channels) => {
      const [rgb, alpha = "1"] = channels.split("/");
      return `rgba(${rgb.trim().split(/\s+/).map((channel) => Number(channel) * 255).join(",")},${alpha})`;
    }));
    return color && color.alpha > 0.15 && color.red >= 160 &&
      color.red >= color.green + 48 && color.red >= color.blue + 28;
  });
}

function isRedNotificationPopup(node, anchor) {
  if (!(node instanceof Element) || node.closest("main, article")) return false;
  const rect = node.getBoundingClientRect();
  const center = anchor.top + anchor.height / 2;
  if (
    rect.width < 30 || rect.width > 110 || rect.height < 18 || rect.height > 64 ||
    rect.left < anchor.right - 2 || rect.left > anchor.right + 84 ||
    rect.top > center + 24 || rect.bottom < center - 24
  ) return false;

  const style = window.getComputedStyle(node);
  return hasRedPopupPaint(style) || ["::before", "::after"].some((pseudo) => {
    const paint = window.getComputedStyle(node, pseudo);
    return paint.content !== "normal" && paint.content !== "none" && hasRedPopupPaint(paint);
  });
}

function markRedBadgesInside(root, notificationAnchor, seen) {
  if (!(root instanceof Element)) return 0;

  let marked = 0;
  const candidates = [root, ...root.querySelectorAll("div, span")];

  candidates.forEach((candidate) => {
    if (seen.has(candidate)) return;
    seen.add(candidate);
    if (notificationAnchor && isRedNotificationPopup(candidate, notificationAnchor)) {
      candidate.classList.add(NOTIFICATION_POPUP_CLASS);
    } else if (looksLikeRedUnreadBadge(candidate)) {
      candidate.classList.add(NEUTRAL_UNREAD_BADGE_CLASS);
      marked += 1;
    }
  });

  return marked;
}

function hideNotificationPopup(anchor) {
  const rect = anchor.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || rect.width > 140) return;

  // Instagram can mount the popup outside the notification control's subtree.
  const center = rect.top + rect.height / 2;
  const seen = new Set();
  for (const offset of [8, 24, 42, 60, 80, 100]) {
    for (const vertical of [0, -12, 12]) {
      for (const hit of document.elementsFromPoint(rect.right + offset, center + vertical)) {
        for (let node = hit; node && !seen.has(node); node = node.parentElement) {
          seen.add(node);
          if (isRedNotificationPopup(node, rect)) {
            node.classList.add(NOTIFICATION_POPUP_CLASS);
            return;
          }
        }
      }
    }
  }
}

function markNotificationAndMessageBadges() {
  // Instagram places the accessible Notifications/Messages label on nested
  // SVGs or spans, while the red badge is often a sibling several wrappers
  // above. Walk upward from every semantic label and recolor only the tiny red
  // badge itself, leaving icons and message-profile thumbnails untouched.
  const semanticTargets = new Set(
    document.querySelectorAll(
      '[aria-label*="notification" i], [aria-label*="message" i], ' +
      '[aria-label*="messenger" i], [title*="notification" i], ' +
      '[title*="message" i], [title*="messenger" i], ' +
      'a[href*="/direct/inbox"]'
    )
  );

  document
    .querySelectorAll('a, button, [role="link"], [role="button"]')
    .forEach((control) => {
      if (isNotificationOrMessageSemantic(control)) {
        semanticTargets.add(control);
      }
    });

  semanticTargets.forEach((target) => {
    if (target.closest("article")) return;
    const notificationAnchor = /\bnotifications?\b/.test(semanticAlertText(target))
      ? target.getBoundingClientRect()
      : null;
    if (notificationAnchor) hideNotificationPopup(target);
    const seen = new Set();
    let node = target;

    // The notification dot and the wider count pill can live in different wrappers.
    for (let depth = 0; node && depth < 7; depth += 1) {
      if (node.matches("body, html")) break;
      if (markRedBadgesInside(node, notificationAnchor, seen) > 0 && !notificationAnchor) break;
      node = node.parentElement;
    }
  });
}



function looksLikeNativeInstagramRouteBar(element) {
  if (!(element instanceof HTMLElement)) return false;
  if (
    element.id === STARTUP_COVER_ID ||
    element.id === END_CARD_ID ||
    element.closest(`#${STARTUP_COVER_ID}, #${END_CARD_ID}`)
  ) {
    return false;
  }

  const rect = element.getBoundingClientRect();
  if (rect.top < -1.5 || rect.top > 1.5) return false;
  if (rect.height < 2 || rect.height > 5) return false;
  if (rect.width < window.innerWidth * 2.5) return false;
  if (rect.left > 1 || rect.right < window.innerWidth * 0.05) return false;

  const backgroundImage = getComputedStyle(element).backgroundImage || "";
  return /(?:linear|radial|conic)-gradient\(/i.test(backgroundImage);
}

function markNativeInstagramRouteBar() {
  const candidates = new Set();
  const width = Math.max(1, window.innerWidth);

  for (const y of [0, 1, 2, 3, 4]) {
    for (const fraction of [0.02, 0.2, 0.5, 0.8, 0.98]) {
      const x = Math.min(width - 1, Math.max(0, Math.round(width * fraction)));
      document.elementsFromPoint(x, y).forEach((element) => {
        if (!(element instanceof HTMLElement)) return;
        candidates.add(element);
        let parent = element.parentElement;
        for (let depth = 0; parent && depth < 3; depth += 1) {
          candidates.add(parent);
          parent = parent.parentElement;
        }
      });
    }
  }

  candidates.forEach((candidate) => {
    if (looksLikeNativeInstagramRouteBar(candidate)) {
      candidate.classList.add(NATIVE_ROUTE_BAR_CLASS);
    }
  });
}

function queueVisualScan({
  routeBar = false,
  badges = false,
  stories = false,
  storyRoots = null
} = {}) {
  visualScanNeedsRouteBar ||= routeBar;
  visualScanNeedsBadges ||= badges;
  visualScanNeedsStories ||= stories;

  if (stories) {
    const roots = storyRoots && storyRoots.length ? storyRoots : [document];
    roots.forEach((root) => {
      if (root instanceof Document || (root instanceof Element && root.isConnected)) {
        pendingStoryScanRoots.add(root);
      }
    });
  }

  if (
    !visualScanNeedsRouteBar &&
    !visualScanNeedsBadges &&
    !visualScanNeedsStories
  ) {
    return;
  }

  if (visualScanFrame !== null) return;

  visualScanFrame = window.requestAnimationFrame(() => {
    visualScanFrame = null;

    const shouldScanRouteBar = visualScanNeedsRouteBar;
    const shouldScanBadges = visualScanNeedsBadges;
    const shouldScanStories = visualScanNeedsStories;

    visualScanNeedsRouteBar = false;
    visualScanNeedsBadges = false;
    visualScanNeedsStories = false;

    if (shouldScanRouteBar) markNativeInstagramRouteBar();
    if (shouldScanBadges) markNotificationAndMessageBadges();
    if (shouldScanStories) {
      const roots = pendingStoryScanRoots.size
        ? Array.from(pendingStoryScanRoots)
        : [document];
      pendingStoryScanRoots.clear();

      // If a full-document scan is pending, smaller roots are redundant.
      if (roots.includes(document)) {
        markStoryRings(document);
      } else {
        roots.forEach((root) => {
          if (root instanceof Element && root.isConnected) markStoryRings(root);
        });
      }
    }
  });
}

function sameOriginDestination(anchor) {
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  try {
    const url = new URL(anchor.href, location.href);
    if (url.origin !== location.origin) return null;
    if (anchor.hasAttribute("download")) return null;
    if (anchor.target && anchor.target !== "_self") return null;
    return url;
  } catch (_) {
    return null;
  }
}

function isHomeStoryTrayPager(target) {
  if (!isHomePage() || !(target instanceof Element)) return false;

  const control = target.closest('button, [role="button"]');
  if (!(control instanceof Element)) return false;
  if (control.closest('a[href^="/stories/"], a[href*="/stories/"]')) return false;

  // Instagram labels the horizontal Story-tray arrows as controls such as
  // “Previous stories” or “Back”. They scroll the tray in place and must not
  // be treated as SPA navigation, because doing so briefly hides the finished
  // card and used to trigger the extension-owned loading strip.
  const label = normalizeText([
    control.getAttribute("aria-label"),
    control.getAttribute("title")
  ].filter(Boolean).join(" "));
  if (!/\b(next|previous|back)\b/.test(label)) return false;

  const controlRect = control.getBoundingClientRect();
  if (controlRect.width > 90 || controlRect.height > 90) return false;
  if (controlRect.top < 20 || controlRect.top > 320) return false;

  let container = control.parentElement;
  for (let depth = 0; container && depth < 7; depth += 1) {
    const storyLinks = container.querySelectorAll(
      'a[href^="/stories/"], a[href*="/stories/"]'
    );
    if (storyLinks.length >= 2) return true;
    container = container.parentElement;
  }

  return false;
}

function isLikelyInstagramNavigationTarget(target) {
  if (!(target instanceof Element)) return false;

  const anchor = target.closest("a[href]");
  const destination = sameOriginDestination(anchor);
  if (destination && destination.href !== location.href) return true;

  if (isHomeStoryTrayPager(target)) return false;

  // Story circles are not consistently exposed as anchors in every Instagram
  // build. Match their semantic controls directly.
  if (target.closest(storySelector())) return true;

  const clickable = target.closest('button, [role="button"], [role="link"]');
  if (!(clickable instanceof Element)) return false;

  // Closing/backing out of the Story viewer is a route change even when the
  // control has neither an href nor stable text.
  if (isStoryViewerPage()) return true;

  // Cover sidebar, floating Messages, profile-avatar, and other SPA route
  // controls without maintaining a route-by-route list.
  if (clickable.closest('nav, [role="navigation"]')) return true;

  const label = normalizeText(
    `${clickable.getAttribute("aria-label") || ""} ${clickable.textContent || ""}`
  );
  return /\b(home|messages?|profile|explore|reels?|search|notifications?)\b/.test(label);
}

function handlePotentialRouteNavigation(event) {
  if (event.defaultPrevented) return;
  if ("button" in event && event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (!isLikelyInstagramNavigationTarget(event.target)) return;

  // Hide the Home-only completion UI synchronously, before Instagram handles
  // the click. This prevents the card from being painted over Messages/Profile
  // during the URL/DOM mismatch window measured by the diagnostic.
  document.documentElement.classList.add("igfo-route-transitioning");
  clearLockedHomePresentation();
  queueVisualScan({ routeBar: true });
  queueScan({ feed: true, end: true });
}

function applyStoryPreference() {
  if (SETTINGS.keepStories) return;

  const labels = document.querySelectorAll('[aria-label*="Stories" i], [aria-label="Stories"]');
  labels.forEach((label) => {
    const module = closestSafeModule(label);
    if (module) hideElement(module, "Stories are disabled in this extension's settings.");
  });
}

function buildStartupCover() {
  const cover = document.createElement("div");
  cover.id = STARTUP_COVER_ID;
  cover.setAttribute("aria-hidden", "true");

  const instagramMark = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  instagramMark.id = "igfo-startup-instagram-mark";
  instagramMark.setAttribute("viewBox", "0 0 24 24");
  instagramMark.setAttribute("aria-hidden", "true");

  const roundedSquare = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  roundedSquare.setAttribute("x", "3.25");
  roundedSquare.setAttribute("y", "3.25");
  roundedSquare.setAttribute("width", "17.5");
  roundedSquare.setAttribute("height", "17.5");
  roundedSquare.setAttribute("rx", "4.8");

  const lens = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  lens.setAttribute("cx", "12");
  lens.setAttribute("cy", "12");
  lens.setAttribute("r", "4.15");

  const flash = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  flash.setAttribute("cx", "17.15");
  flash.setAttribute("cy", "6.85");
  flash.setAttribute("r", "0.65");

  instagramMark.append(roundedSquare, lens, flash);
  cover.append(instagramMark);
  return cover;
}

function ensureStartupCover() {
  let cover = document.getElementById(STARTUP_COVER_ID);
  if (cover instanceof HTMLElement) return cover;

  cover = buildStartupCover();
  (document.body || document.documentElement).append(cover);
  return cover;
}

function releaseStartupCover() {
  const cover = document.getElementById(STARTUP_COVER_ID);
  if (!(cover instanceof HTMLElement)) return;

  cover.classList.add("igfo-startup-cover-leaving");
  window.setTimeout(() => cover.remove(), 220);
}

function scheduleSplashRelease() {
  if (document.documentElement.classList.contains("igfo-app-ready")) return;
  if (!document.querySelector('main, nav, [role="navigation"]')) return;
  if (appReadyTimer !== null) return;

  // Instagram can mount the real app underneath the branded splash and then
  // repaint the Instagram/Meta marks during its fade-out. Waiting for the app
  // shell to settle prevents that final colored frame from ever being shown.
  appReadyTimer = window.setTimeout(() => {
    appReadyTimer = null;
    document.documentElement.classList.add("igfo-app-ready");
    releaseStartupCover();
  }, 1200);
}

function scan() {
  scanTimer = null;

  const needsFeed = scanNeedsFeed;
  const needsModules = scanNeedsModules;
  const needsEndCheck = scanNeedsEndCheck;

  scanNeedsFeed = false;
  scanNeedsModules = false;
  scanNeedsEndCheck = false;

  if (!document.body || !completionStateReady) return;

  scheduleSplashRelease();

  const onHomePage = setPageState();
  if (!onHomePage) return;

  if (needsFeed) {
    processArticles();
    hideLoadingTail();
  }

  if (needsModules) {
    removeRecommendationModules();
    removeSuggestionSidebar();
    applyStoryPreference();
  }

  if (needsFeed || needsEndCheck) {
    ensureEndCard();
  }
}

function queueScan({
  feed = false,
  modules = false,
  end = false
} = {}) {
  scanNeedsFeed ||= feed;
  scanNeedsModules ||= modules;
  scanNeedsEndCheck ||= end;

  if (scanTimer !== null) return;

  // Instagram can add many DOM nodes in one burst. A brief debounce folds those
  // mutations into one pass and avoids spending a frame on every inserted node.
  scanTimer = window.setTimeout(scan, 90);
}

function watchUrlChanges() {
  const urlChanged = location.href !== currentUrl;
  let expiredLock = false;

  // The lightweight interval reaches this function even when the URL is
  // unchanged, allowing an expired 12-hour lock to reopen close to its exact
  // expiration without repeatedly touching page classes.
  if (completionStateReady && feedLocked && !feedLockIsCurrent()) {
    expiredLock = true;
    unlockFiniteFeed({ clearPersistence: true });
    removeEndCard();
    revealManagedElements();
    allowedArticles = [];
    caughtUpMarker = null;
    caughtUpSearchNeeded = true;
    acceptedFeedFingerprint = "";
    resetBottomProbe();
  }

  if (!urlChanged) {
    if (expiredLock) {
      applyImmediateRouteClasses();
      if (isHomePage()) {
        queueScan({ feed: true, modules: true, end: true });
      }
    }
    return false;
  }

  // Covers browser Back/Forward and Instagram-initiated route changes that do
  // not originate from a pointer event. The card is hidden in the same task as
  // the URL change, before the next paint.
  document.documentElement.classList.add("igfo-route-transitioning");
  clearLockedHomePresentation();

  currentUrl = location.href;
  applyImmediateRouteClasses();
  queueVisualScan({ routeBar: true, badges: true, stories: true });

  if (!isHomePage() || !feedLockIsCurrent()) {
    window.setTimeout(() => {
      if (!isHomePage() || !feedLockIsCurrent()) {
        document.documentElement.classList.remove("igfo-route-transitioning");
      }
    }, 220);
  }

  // popstate/hashchange and MutationObserver callbacks run before paint. The
  // immediate route classes above therefore hide Home before a Story can close
  // onto a visible post feed.
  if (!feedLocked) {
    allowedArticles = [];
    caughtUpMarker = null;
    caughtUpSearchNeeded = true;
    acceptedFeedFingerprint = "";
    resetBottomProbe();
    removeEndCard();
  }

  if (endCheckTimer !== null) {
    window.clearTimeout(endCheckTimer);
    endCheckTimer = null;
  }

  queueScan({ feed: true, modules: true, end: true });
  return true;
}

function nodeIsOnlyOurEndCard(node) {
  return node instanceof Element && (
    node.id === END_CARD_ID || Boolean(node.closest?.(`#${END_CARD_ID}`))
  );
}

function markArticleDirty(article) {
  if (!(article instanceof HTMLElement)) return;
  dirtyArticles.add(article);
}

function nodeMayContainCaughtUpMarker(node) {
  if (node instanceof Text) {
    return !node.parentElement?.closest?.("article") &&
      isCaughtUpText(node.textContent);
  }
  if (!(node instanceof Element)) return false;
  if (node.matches("article") || node.closest("article")) return false;

  if (isCaughtUpText(node.textContent)) return true;

  return Array.from(
    node.querySelectorAll?.(
      'span, div, h1, h2, h3, [dir="auto"], [role="heading"]'
    ) || []
  ).some((candidate) => isCaughtUpText(candidate.textContent));
}

function mutationMayChangeCaughtUpMarker(record) {
  if (
    caughtUpMarker &&
    [...record.removedNodes].some((node) => (
      node === caughtUpMarker ||
      (node instanceof Element && node.contains(caughtUpMarker))
    ))
  ) {
    return true;
  }

  return [...record.addedNodes].some(nodeMayContainCaughtUpMarker);
}

function elementCarriesArticleClassificationSignal(element) {
  if (!(element instanceof Element)) return false;

  const values = [
    element.textContent,
    element.getAttribute("aria-label"),
    element.getAttribute("title")
  ];

  if (
    values.some((value) => (
      isBlockedLabel(value) || normalizeText(value) === "follow"
    ))
  ) {
    return true;
  }

  const candidates = element.querySelectorAll?.(
    'span, a, button, div[role="button"], [aria-label], [title]'
  );

  if (!candidates) return false;

  // Header insertions are small. Limiting this scan avoids walking a freshly
  // mounted caption or media tree just because the carousel changed slides.
  for (let index = 0; index < Math.min(candidates.length, 24); index += 1) {
    const candidate = candidates[index];
    if (
      isBlockedLabel(candidate.textContent) ||
      isBlockedLabel(candidate.getAttribute("aria-label")) ||
      isBlockedLabel(candidate.getAttribute("title")) ||
      normalizeText(candidate.textContent) === "follow"
    ) {
      return true;
    }
  }

  return false;
}

function elementIsNearArticleHeader(element, article) {
  if (!(element instanceof Element) || !(article instanceof HTMLElement)) {
    return false;
  }

  const articleRect = article.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();

  if (
    articleRect.width <= 0 ||
    articleRect.height <= 0 ||
    elementRect.width <= 0 ||
    elementRect.height <= 0
  ) {
    return false;
  }

  const relativeTop = elementRect.top - articleRect.top;
  const relativeBottom = elementRect.bottom - articleRect.top;

  return (
    relativeTop >= -20 &&
    relativeTop <= 240 &&
    relativeBottom <= 340 &&
    elementRect.height <= 300
  );
}

function mutationMayChangeArticleClassification(record, article) {
  if (!(article instanceof HTMLElement)) return false;

  const target = record.target instanceof Element
    ? record.target
    : record.target.parentElement;

  const nodes = [
    target,
    ...record.addedNodes,
    ...record.removedNodes
  ];

  for (const node of nodes) {
    if (node instanceof Text) {
      const text = normalizeText(node.textContent);
      if (isBlockedLabel(text) || text === "follow") return true;
      continue;
    }

    if (!(node instanceof Element)) continue;

    if (elementCarriesArticleClassificationSignal(node)) return true;

    // Only header geometry can alter Sponsored/Suggested/Follow
    // classification. Media, captions, comments, and carousel controls no
    // longer dirty an already accepted article.
    if (
      node !== article &&
      article.contains(node) &&
      elementIsNearArticleHeader(node, article)
    ) {
      return true;
    }
  }

  return false;
}

function mutationTouchesFeed(record) {
  const target = record.target instanceof Element
    ? record.target
    : record.target.parentElement;
  const changedNodes = [...record.addedNodes, ...record.removedNodes];

  if (changedNodes.length === 0) return false;
  if (changedNodes.every(nodeIsOnlyOurEndCard)) return false;

  let touchesFeed = false;
  const affectedArticles = new Set();
  const targetArticle = target?.closest?.("article");

  if (targetArticle instanceof HTMLElement) {
    affectedArticles.add(targetArticle);
  }

  if (!targetArticle && mutationMayChangeCaughtUpMarker(record)) {
    caughtUpSearchNeeded = true;
    touchesFeed = true;
  }

  for (const node of changedNodes) {
    if (!(node instanceof Element)) continue;

    const closestArticle = node.closest("article");
    if (closestArticle instanceof HTMLElement) {
      affectedArticles.add(closestArticle);
    }

    if (node.matches("article")) {
      affectedArticles.add(node);
      touchesFeed = true;
    }

    node.querySelectorAll?.("article").forEach((article) => {
      affectedArticles.add(article);
      touchesFeed = true;
    });

    if (
      node.matches(
        "main, [role='progressbar'], [aria-label*='loading' i]"
      ) ||
      node.querySelector?.(
        "main article, main [role='progressbar'], main [aria-label*='loading' i]"
      )
    ) {
      if (node.matches("main") || node.querySelector?.("main")) {
        caughtUpSearchNeeded = true;
      }
      touchesFeed = true;
    }
  }

  for (const article of affectedArticles) {
    const wholeArticleChanged = changedNodes.some((node) => (
      node === article ||
      (node instanceof Element && node.contains(article))
    ));

    if (
      wholeArticleChanged ||
      mutationMayChangeArticleClassification(record, article)
    ) {
      markArticleDirty(article);
      touchesFeed = true;
    }
  }

  return touchesFeed;
}

function rootContainsRemovableModuleLabel(root) {
  if (!(root instanceof Element)) return false;
  if (root.closest("article")) return false;

  if (
    root.matches(SHORT_UI_TEXT_SELECTOR) &&
    REMOVABLE_MODULE_LABELS.has(normalizeText(root.textContent))
  ) {
    return true;
  }

  return Array.from(
    root.querySelectorAll?.(SHORT_UI_TEXT_SELECTOR) || []
  ).some((element) => (
    !element.closest("article") &&
    REMOVABLE_MODULE_LABELS.has(normalizeText(element.textContent))
  ));
}

function mutationMayContainRemovableModule(record) {
  const target = record.target instanceof Element
    ? record.target
    : record.target.parentElement;

  if (target?.closest?.("article")) return false;

  for (const node of record.addedNodes) {
    if (!(node instanceof Element)) continue;

    // A new Home/aside shell needs one complete pass. Smaller updates are
    // scanned locally for the exact recommendation labels used by the filter.
    if (
      node.matches("main, aside") ||
      node.querySelector?.("main, aside") ||
      rootContainsRemovableModuleLabel(node)
    ) {
      return true;
    }
  }

  return Boolean(
    target &&
    target.matches?.(SHORT_UI_TEXT_SELECTOR) &&
    REMOVABLE_MODULE_LABELS.has(normalizeText(target.textContent))
  );
}

function mutationMayContainBadgeUI(record) {
  const target = record.target instanceof Element
    ? record.target
    : record.target.parentElement;

  const clickable = target?.closest?.('a, button, [role="link"], [role="button"]');
  if (clickable && isNotificationOrMessageSemantic(clickable)) return true;
  if (target?.closest?.('nav, [role="navigation"]')) return true;

  return [...record.addedNodes, ...record.removedNodes].some((node) => {
    if (!(node instanceof Element)) return false;

    return (
      node.matches?.(
        '[aria-label*="notification" i], [aria-label*="message" i], ' +
        '[aria-label*="messenger" i], [title*="notification" i], ' +
        '[title*="message" i], [title*="messenger" i], ' +
        'a[href*="/direct/inbox"]'
      ) ||
      Boolean(
        node.querySelector?.(
          '[aria-label*="notification" i], [aria-label*="message" i], ' +
          '[aria-label*="messenger" i], [title*="notification" i], ' +
          '[title*="message" i], [title*="messenger" i], ' +
          'a[href*="/direct/inbox"]'
        )
      )
    );
  });
}

function hideNewNotificationPopup(record) {
  for (const node of record.addedNodes) {
    if (!(node instanceof HTMLElement) || !node.isConnected || node.closest("main, article")) continue;
    if (node.textContent.length > 80) continue;

    const anchor = document.querySelector('svg[aria-label*="notification" i], [aria-label="Notifications" i]');
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    for (const candidate of [node, ...node.querySelectorAll("div, span, svg")]) {
      if (isRedNotificationPopup(candidate, rect)) {
        candidate.classList.add(NOTIFICATION_POPUP_CLASS);
      }
    }
  }
}

function storyRootsFromMutation(record) {
  const roots = [];
  const changedNodes = [...record.addedNodes, ...record.removedNodes];

  for (const node of changedNodes) {
    if (!(node instanceof Element) || !node.isConnected) continue;

    if (isStoryViewerPage() && (
      node.matches?.("img, canvas, svg") ||
      node.querySelector?.("img, canvas, svg")
    )) {
      // Use the nearest reasonably local viewer branch. This catches rings
      // added around the media without traversing the entire Story overlay.
      roots.push(node.parentElement || node);
      continue;
    }

    if (
      node.matches?.(
        'a[href^="/stories/"], a[href*="instagram.com/stories/"], button[aria-label*="story" i], [role="button"][aria-label*="story" i], [aria-label*="story by" i]'
      ) ||
      node.querySelector?.(
        'a[href^="/stories/"], a[href*="instagram.com/stories/"], button[aria-label*="story" i], [role="button"][aria-label*="story" i], [aria-label*="story by" i]'
      )
    ) {
      roots.push(node);
    }
  }

  return roots;
}



function handleViewportChange() {
  if (viewportChangeTimer !== null) {
    window.clearTimeout(viewportChangeTimer);
  }

  // The bottom threshold changes with the viewport even without a scroll event.
  viewportChangeTimer = window.setTimeout(() => {
    viewportChangeTimer = null;
    if (!isHomePage()) return;
    if (feedLockIsCurrent()) {
      applyHomeCardGeometry(lastHomeAnchorGeometry);
    } else if (acceptedPostKeysThisVisit.size >= SETTINGS.maxFollowedPostsPerVisit) {
      queueScan({ end: true });
    }
  }, 120);
}

const observer = new MutationObserver((records) => {
  if (!document.documentElement.classList.contains("igfo-app-ready")) {
    ensureStartupCover();
    scheduleSplashRelease();
  }

  let feedChanged = false;
  let modulesChanged = false;
  let badgesChanged = false;
  const storyRoots = [];

  for (const record of records) {
    hideNewNotificationPopup(record);
    if (mutationTouchesFeed(record)) feedChanged = true;
    if (mutationMayContainRemovableModule(record)) modulesChanged = true;
    if (mutationMayContainBadgeUI(record)) badgesChanged = true;
    storyRoots.push(...storyRootsFromMutation(record));
  }

  const urlChanged = watchUrlChanges();

  queueVisualScan({
    badges: badgesChanged,
    stories: storyRoots.length > 0,
    storyRoots
  });

  if (!urlChanged && (feedChanged || modulesChanged)) {
    queueScan({
      feed: feedChanged,
      modules: modulesChanged,
      end: feedChanged
    });
  }
});

function start() {
  if (!document.documentElement) {
    document.addEventListener("DOMContentLoaded", start, { once: true });
    return;
  }

  // Keep unclassified Home articles invisible before mounting the splash.
  applyImmediateRouteClasses();

  // Cover Instagram's colored startup artwork with an extension-owned black
  // splash. The fallback prevents a failed or logged-out page from remaining
  // covered forever.
  ensureStartupCover();
  queueVisualScan({ routeBar: true, badges: true, stories: true });
  // Catch the independently mounted startup popup without rescanning the feed.
  for (const delay of [250, 750, 1500, 3000, 6000]) {
    window.setTimeout(() => {
      const anchor = document.querySelector('svg[aria-label*="notification" i], [aria-label="Notifications" i]');
      if (anchor) hideNotificationPopup(anchor);
    }, delay);
  }
  window.setTimeout(() => {
    if (appReadyTimer !== null) {
      window.clearTimeout(appReadyTimer);
      appReadyTimer = null;
    }
    document.documentElement.classList.add("igfo-app-ready");
    releaseStartupCover();
  }, 15000);

  // Capture before Instagram handles the click so Home-only completion UI is
  // hidden before a real SPA route change. Story-tray paging is excluded.
  document.addEventListener("pointerdown", handlePotentialRouteNavigation, true);
  document.addEventListener("click", handlePotentialRouteNavigation, true);

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true
  });

  window.addEventListener("popstate", watchUrlChanges, true);
  window.addEventListener("hashchange", watchUrlChanges, true);
  window.addEventListener("resize", handleViewportChange, { passive: true });
  window.addEventListener("orientationchange", handleViewportChange, { passive: true });
  window.addEventListener(
    "scroll",
    () => {
      if (
        SETTINGS.finiteFeedEnabled &&
        acceptedPostKeysThisVisit.size >= SETTINGS.maxFollowedPostsPerVisit &&
        !isAtDocumentBottom()
      ) {
        removeEndCard();
      }

      if (
        !SETTINGS.finiteFeedEnabled ||
        feedLocked ||
        !completionStateReady ||
        !isHomePage() ||
        !isAtDocumentBottom() ||
        scrollScanTimer !== null
      ) {
        return;
      }

      // Scrolling through ordinary posts no longer rescans the document.
      // Only a throttled near-bottom check is needed to start/complete the
      // existing exhaustion timer when Instagram has stopped appending posts.
      scrollScanTimer = window.setTimeout(() => {
        scrollScanTimer = null;
        if (!feedLocked && isHomePage() && isAtDocumentBottom()) {
          queueScan({ end: true });
        }
      }, 180);
    },
    { passive: true }
  );
  window.setInterval(watchUrlChanges, 750);

  initializePersistedFeedLock().finally(() => {
    completionStateReady = true;
    applyImmediateRouteClasses();
    queueScan({ feed: true, modules: true, end: true });
  });
}

start();
