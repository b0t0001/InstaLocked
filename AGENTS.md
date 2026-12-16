# InstaLocked development guide

## Baseline and scope

InstaLocked V1.2.1 is a Firefox Manifest V3 extension for the Instagram website. The shipped implementation defines baseline behavior. Obtain approval before changing behavior or refactoring. See [Architecture and baseline review](ARCHITECTURE.md) for the execution flow and candidate defects.

This repository targets Firefox desktop. Android maintenance is out of scope.

| File | Responsibility |
| --- | --- |
| `manifest.json` | Injects the JS and CSS at `document_start` on `https://www.instagram.com/*`. Declares Gecko ID `instalocked@local`, desktop minimum 109, Android minimum 113, and the storage permission. |
| `content.js` | Owns startup, route detection, Home feed filtering and counting, legacy storage cleanup, and visual detection. |
| `styles.css` | Applies black surfaces, feed visibility rules, Story and badge treatments, and startup and cap UI. |
| `README.md` | Describes the original release and its user-facing features. |

## Conventions and constraints

- Use Windows-compatible commands and paths. The extension loads directly from this directory. There is no build step or dependency installation.
- Match the existing plain JavaScript and CSS style. Settings are frozen constants in `content.js`. Keep content-script and CSS selectors, DOM IDs, and `igfo-` classes in sync.
- Keep feed changes scoped to the exact Instagram Home route. Preserve same-document navigation, full-reload counter reset, and the usability of profiles, search, notifications, messages, and Stories.
- Keep processing local to the browser. Preserve the shipped privacy model and permission scope. The active storage operation removes legacy lock keys.
- Treat Instagram labels, markup, geometry, and timing as heuristics. When changing them with approval, verify both the intended match and nearby content that should remain untouched. Preserve targeted, batched scans.
- Use synthetic or redacted examples in fixtures and bug reports. Leave credentials, account data, and private screenshots out of Git.

## Testing

Follow [TESTING.md](TESTING.md) for the desktop release gate, real Firefox interaction suite, and evidence requirements. Reproduce visual regressions in Firefox before changing behavior when representative markup is available. Distinguish controlled Firefox results from live Instagram verification.

1. Run `node --check content.js` and `node --test tests/desktop-feed.test.cjs` from PowerShell. Parse the manifest with `Get-Content -Raw manifest.json | ConvertFrom-Json` and confirm that its JS and CSS entries exist.
2. On Firefox desktop, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `manifest.json`. Reload the temporary add-on after edits, then fully reload the Instagram tab.
3. At Home, check followed posts remain visible and available sponsored, suggested, header-level Follow, and recommendation examples are hidden. Check the right sidebar on a wide layout. Page through a photo or video carousel and confirm the same post stays visible. A caught-up marker or a stalled loader below the cap should leave the visit open.
4. On an account and session with enough eligible posts, scroll until the cap. Check that duplicate wrappers for one permalink count once, the 41st distinct eligible post is hidden, and the notice appears near the bottom while the first 40 remain scrollable. Scroll up to dismiss it. Navigate away and return in the same document to verify the budget persists, then fully reload to check it resets.
5. Check cold startup, profiles, search, notifications, the Messages inbox, and opening, paging, and closing Stories. Verify navigation, grayscale rings, colored avatars and media, neutral unread badges, and black surfaces. Check Firefox's console for content-script errors.
6. Record Firefox version, Instagram language, and any feed conditions that could not be exercised.

The manual Instagram checks above require a live session and representative feed content.
