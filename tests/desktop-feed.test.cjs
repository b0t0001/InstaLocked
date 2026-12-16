const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../content.js"), "utf8")
  .replace(/\bstart\(\);\s*$/, "");

class Anchor {
  constructor(href) {
    this.href = href;
  }
}

class Article {
  constructor(id, headerText = "", caption = "") {
    this.link = id === null ? null : new Anchor(`/p/${id}/`);
    this.innerText = [headerText, caption].join("\n");
    this.dataset = {};
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name)
    };
    this.header = { querySelectorAll: () => headerText ? [{
      textContent: headerText,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top: 20, width: 50, height: 20 })
    }] : [] };
  }

  querySelector(selector) {
    if (selector === "header") return this.header;
    return selector === "time" ? null : this.link;
  }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { top: 0, width: 400, height: 400 }; }
  removeAttribute() {}
}

function createFeed(articles, viewport = {}) {
  const context = vm.createContext({
    location: new URL("https://www.instagram.com/"),
    document: { querySelectorAll: () => articles },
    HTMLElement: Article,
    HTMLAnchorElement: Anchor,
    MutationObserver: class {},
    window: viewport,
    URL
  });
  vm.runInContext(source, context);
  return (script = "processArticles()") => vm.runInContext(script, context);
}

test("a late permalink keeps its cap slot, including an earlier duplicate", () => {
  const pending = new Article(null);
  const articles = [pending, ...Array.from({ length: 39 }, (_, i) => new Article(i))];
  const scan = createFeed(articles);
  scan();
  pending.link = new Anchor("/p/late/");
  const duplicate = new Article("late");
  const extra = new Article("extra");
  articles.unshift(duplicate);
  articles.push(extra);
  scan();
  assert.equal(scan("acceptedPostKeysThisVisit.size"), 40);
  assert(pending.classList.contains("igfo-kept"));
  assert(duplicate.classList.contains("igfo-kept"));
  assert(extra.classList.contains("igfo-hidden"));
});

test("a sponsored header is blocked and the same wording in a caption is kept", () => {
  const sponsored = new Article(1, "Sponsored");
  const followed = new Article(2, "", "Sponsored a runner in the local marathon");
  createFeed([sponsored, followed])();
  assert(sponsored.classList.contains("igfo-hidden"));
  assert(followed.classList.contains("igfo-kept"));
});

test("accepted and blocked posts keep their visibility during DOM changes", () => {
  const followed = new Article(1);
  const sponsored = new Article(2, "Sponsored");
  const scan = createFeed([followed, sponsored]);
  scan();
  const originalLink = followed.link;
  followed.link = null;
  followed.header = sponsored.header;
  sponsored.header = { querySelectorAll: () => [] };
  scan("document.querySelectorAll().forEach(markArticleDirty); processArticles()");
  assert(followed.classList.contains("igfo-kept"));
  assert(sponsored.classList.contains("igfo-hidden"));
  assert.equal(scan("acceptedPostKeysThisVisit.size"), 1);
  followed.link = originalLink;
  scan();
  assert(followed.classList.contains("igfo-kept"));
});

test("cap cleanup leaves a progress indicator inside a post alone", () => {
  const scan = createFeed([]);
  assert.equal(scan(`
    allowedArticles = [{
      compareDocumentPosition() { throw new Error("In-post loader reached cleanup"); }
    }];
    for (let i = 0; i < 40; i++) acceptedPostKeysThisVisit.add(String(i));
    document.querySelectorAll = () => [{ closest: () => ({}) }];
    hideLoadingTail();
    true;
  `), true);
});

test("resizing capped Home queues only a cap notice check", () => {
  let resizeCallback;
  const scan = createFeed([], { setTimeout: (callback) => { resizeCallback = callback; return 1; } });
  scan(`
    for (let i = 0; i < 40; i++) acceptedPostKeysThisVisit.add(String(i));
    queueScan = (options) => { globalThis.resizeScan = JSON.stringify(options); };
    handleViewportChange();
  `);
  resizeCallback();
  assert.equal(scan("resizeScan"), '{"end":true}');
});

test("startup retries once the document root exists and marks Home active", () => {
  const scan = createFeed([]);
  assert.equal(scan(`
    let retryStartup;
    document.addEventListener = (type, listener, options) => {
      if (type === "DOMContentLoaded" && options.once) retryStartup = listener;
    };
    start();
    let homeActive = false;
    document.documentElement = {
      classList: {
        toggle(name, active) {
          if (name === "igfo-active") homeActive = active;
        }
      }
    };
    ensureStartupCover = () => {};
    queueVisualScan = () => {};
    observer.observe = () => {};
    window.setTimeout = () => {};
    window.setInterval = () => {};
    window.addEventListener = () => {};
    initializePersistedFeedLock = () => ({ finally() {} });
    retryStartup();
    homeActive;
  `), true);
});

test("a wide red count pill qualifies near Notifications only", () => {
  const scan = createFeed([]);
  assert.equal(scan(`
    const pill = new HTMLElement(1);
    pill.closest = () => null;
    pill.textContent = "1";
    pill.getBoundingClientRect = () => ({
      width: 53, height: 37, top: 459, left: 67, right: 120
    });
    window.getComputedStyle = () => ({
      backgroundColor: "rgb(255, 39, 76)", borderRadius: "18px"
    });
    const heart = { top: 470, height: 24, left: 28, right: 52 };
    globalThis.Element = HTMLElement;
    document.elementFromPoint = (x) => x >= 67 ? pill : null;
    hideNotificationPopup({ getBoundingClientRect: () => ({ ...heart, width: 24 }) });
    pill.classList.contains("igfo-notification-popup") &&
      markRedBadgesInside(pill, heart, new Set()) === 1 &&
      pill.classList.contains("igfo-notification-popup") &&
      !looksLikeRedUnreadBadge(pill) &&
      !looksLikeRedUnreadBadge(pill, { ...heart, top: 200 });
  `), true);
});

test("repost attribution hides its avatar row without hiding the post header", () => {
  const scan = createFeed([]);
  assert.equal(scan(`
    const article = new HTMLElement(1);
    const header = { querySelectorAll: () => [label] };
    const row = {
      textContent: "Reposted by a_friend",
      parentElement: header,
      querySelector: () => null,
      classList: { add: (name) => { row.hidden = name === "igfo-repost-attribution"; } }
    };
    const label = { textContent: row.textContent, parentElement: row };
    article.header = header;
    hideRepostAttribution(article);
    row.hidden;
  `), true);
});
