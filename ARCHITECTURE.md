# InstaLocked V1.2.1 architecture and baseline review

## Runtime flow

Firefox injects one stylesheet and one content script into Instagram's top-level matching pages. There is no background worker, options page, build tooling, or extension-originated network traffic. The active startup storage operation asynchronously requests removal of `igfo-finished-until` and `igfo-finished-local-date` from extension-local storage. The current feed budget lives in a JavaScript Set for the lifetime of the document.

Startup mounts a black cover with a white camera mark and marks Home articles pending so they stay invisible until classified. When a main or navigation shell appears, the cover starts fading after 1.2 seconds. A 15-second fallback covers cases where the shell is missing. A subtree child-list MutationObserver queues feed and recommendation work through a shared 90 ms timer. Visual work is batched separately through requestAnimationFrame, with local Story scan roots when possible. URL changes are detected through mutations, popstate, hashchange, and a 750 ms poll. Pointer and click heuristics also request route-transition updates. Leaving Home clears the feed presentation. The per-document Set survives single-page navigation.

## Home feed and presentation

- Only `www.instagram.com/` gets Home feed filtering. The script scans `main article` in DOM order. It rejects recognized ad or suggestion labels and visible exact-English Follow controls in the header region. The absence of those signals is treated as eligibility. There is no following-list lookup.
- Post identity is the pathname of the first matching post, reel, or TV link, with an extension-assigned article-node ID as fallback. An in-memory Set caps acceptance at 40 distinct keys for the whole document. Multiple eligible wrappers for one key can stay visible. WeakMap caches track classification and acceptance by article node and key. Mutations can dirty the classification during a four-second grace period. After that, acceptance of the same key is stable to tolerate carousel changes.
- Recommendation modules and the right-hand rail are hidden using English labels, ancestor geometry, and structural safeguards. At the cap, qualifying loaders after the last eligible article can be hidden. Near the document bottom, the script shows a fixed, non-interactive notice asking the user to refresh. Moving up dismisses it. A full reload resets the budget. The caught-up marker and loader stalls do not end the visit.
- The stylesheet forces black on major Instagram surfaces across routes. CSS and JavaScript target Story ring canvases, SVGs, and gradients. Script heuristics mark small red unread badges and the native route progress gradient for neutral styling. Normal navigation remains available. The active cap keeps accepted posts scrollable.

## Potential defects and technical debt

These findings are from source inspection. Live impact depends on Instagram's markup and timing.

| Finding | Impact and reproduction condition |
| --- | --- |
| One post can consume two slots, or two posts can share one slot | An accepted article keyed by its fallback node ID can later acquire a permalink and count again on a subsequent feed scan. Conversely, if Instagram reuses a node for another post and neither has a recognizable link, both use the same fallback. |
| Late labels and in-place updates can bypass classification | The observer watches child-list updates only. Changes to existing text-node data or attributes alone may leave classification stale. Once four seconds elapse, a block signal added to an accepted node with the same identity is ignored even if another scan runs. A key also stays counted if its article is later rejected during the grace period. |
| Visible caption text can trigger ad filtering | The first 20 nonblank lines of an article's rendered text are checked without geometry. A followed post with a caption line beginning with a recognized term such as “Sponsored” can match. |
| Filtering depends on language and layout | English labels and fixed geometry thresholds may miss localized Follow or ad labels, compact layouts, or changed desktop modules. Alternative DOM layouts may also bypass the `main article` scan. |
| Cap notice can lag a resize | The resize handler reaches its layout work only in the legacy locked state. If resize changes whether the user is near the bottom, notice eligibility may remain stale until a feed or scroll-triggered scan. |
| Retired lock and exhaustion code complicate maintenance | The 12-hour lock never activates in V1.2.1. It still has dormant storage helpers, state, timers, geometry logic, CSS, and comments. Old exhaustion scaffolding and disabled caught-up handling also remain. Several comments describe behavior that the active code no longer performs. |
| Frequent DOM changes can still be expensive | Feed scans enumerate all Home articles. Recommendation and badge passes can scan broad subtrees, and several heuristics read rendered text, styles, or geometry. This is a performance risk to measure on Firefox for Android before tuning. |

See [AGENTS.md](AGENTS.md) for the desktop and Android regression checklist.
