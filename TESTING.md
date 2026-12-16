# Firefox desktop testing

## Before updating the preview

1. For a reported visual bug, identify the affected element or transition from an actual capture, documented Instagram markup, or a Firefox reproduction. Write down which evidence the fixture represents.
2. Add a targeted failing check when the issue can be reproduced. Run it against the current build, make the smallest fix, then rerun the same check.
3. Run the unit checks and load the exact unpacked candidate in a separate Firefox instance. Run the desktop interaction suite against that candidate before updating the reusable preview. Preserve the preview add-on ID and folder so the user can click **Reload**.
4. Report what each check proved and which behavior still needs a live Instagram session. A mock DOM test checks the code path. A controlled Firefox test checks browser behavior against the fixture. Neither establishes that Instagram used the same markup in the user's session.

## Commands

Use PowerShell from the repository root. The extension has no build step. The tests use Node's built-in test runner and WebSocket client. Use Node 22 or later.

```powershell
node --check content.js
node --test tests/desktop-feed.test.cjs
node --test tests/desktop-browser.test.cjs
```

The browser suite launches headless Firefox with a disposable profile. It defaults to `C:\Program Files\Mozilla Firefox\firefox.exe`. Set `INSTALOCKED_FIREFOX` for a different Firefox installation. Set `INSTALOCKED_PREVIEW` to point the suite at an unpacked preview candidate. Clear that variable to test the repository root.

```powershell
$env:INSTALOCKED_PREVIEW = 'C:\path\to\unpacked-preview'
node --test tests/desktop-browser.test.cjs
Remove-Item Env:INSTALOCKED_PREVIEW
```

## Coverage

| Check | What it exercises |
| --- | --- |
| Node regressions | Feed identity and deduplication, the 40-post cap, ad labels versus captions, stable decisions during DOM updates, in-post loaders, startup retry, cap notice resizing, Stories state, and repost attribution. |
| Firefox interaction suite | Temporarily installs the actual extension, injects no Instagram credentials, and serves a controlled feed at the matching Instagram origin. Uses browser pointer and wheel input to scroll Home, open and close Notifications, open Messages and Reels, return Home, and open and close Stories. |
| Render-frame checks | Samples visibility on animation frames. Checks that the `Relationships` notification tooltip never appears at startup. Opens and closes Stories after real wheel input at three distinct scroll depths. At each depth it checks that all 40 admitted posts stay visible, sponsored and over-cap posts stay hidden, and no follow recommendations appear on entry or exit. |

The sample feed in [tests/fixtures/desktop.html](tests/fixtures/desktop.html) models only the Instagram structures needed for these regressions. It uses the documented `Relationships` tooltip structure from the [Instagram Distraction Free source](https://greasyfork.org/de/scripts/593258-instagram-distraction-free/code). The Stories fixture retains Home under the viewer, mounts a follow-recommendation module on both sides of the transition, and rebuilds the post wrappers on close. The browser suite reproduced a hidden admitted-post frame on 1.2.14 and a recommendation flash on exit at all three scroll depths on 1.2.15.

## Live desktop checks

In the same reusable preview, click **Reload** in `about:debugging#/runtime/this-firefox` and refresh Instagram. Scroll through Home, open and dismiss Notifications, visit Messages and Reels, and enter and exit Stories at least twice. Check the feed as it returns and while scrolling, especially whether a whole post or its media disappears while its caption remains. Check carousel navigation and the cap on a feed with enough eligible posts. Record which route and action preceded any flash, whether Instagram replaced the content, and the Firefox and preview versions.

The automated suite does not use a signed-in Instagram session. Instagram account-specific feed swaps, pixel-level flashes outside the sampled checks, and layouts absent from the fixture still need live verification. Do not label a release or change as verified on live Instagram solely because this suite passes.
