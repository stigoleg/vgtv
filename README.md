# VG / VGTV Ad-Free Playback

A self-contained Manifest V3 Chrome extension for `vg.no` and `vgtv.no` (including `tv.vg.no`). It is designed around one rule: **give the video player valid "no ad" responses instead of network errors.**

Standard ad blockers often stall the JW Player / Google IMA player because a blocked VAST request is a network failure, not "no ads available." This extension redirects ad requests to local empty VAST/VMAP responses, supplies a consent fallback when the real CMP is missing, and fast-forwards any remaining ads that are visible in the player DOM.

## Folder structure

```text
vgtv-anonse-block/
├── manifest.json              # MV3 manifest: permissions, scripts, DNR ruleset, web-accessible surrogates
├── rules.json                 # declarativeNetRequest redirect rules (never "block")
├── page-world.js              # MAIN-world consent fallback + dead-CMP detection/replacement
├── content.js                 # DOM observer and video fast-forward fallback
├── surrogates/
│   ├── empty-vast.xml         # Valid VAST 4.2 response with zero ads
│   ├── empty-vmap.xml         # Valid VMAP 1.0 response with zero ad breaks
│   └── noop.js                # Inert JavaScript surrogate for non-essential ad scripts
├── tests/
│   ├── validate.mjs           # Zero-dependency manifest/rules/files checks
│   ├── page-world.test.mjs    # Node tests for the consent fallback and TC string
│   └── content-fixture.html   # Offline browser fixture for DOM fast-forward behavior
└── README.md
```

There is no background service worker or popup. Static DNR rules and content scripts do all the work.

## Install

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this folder (the folder containing `manifest.json`).
3. Open `https://www.vgtv.no/` or a video article on `https://www.vg.no/` and reload the page.
4. **Disable or whitelist other ad blockers for `vg.no` and `vgtv.no` while using this extension.** Another blocker can still block the Google IMA runtime, player scripts, or HLS segments and cause the exact stall this extension is meant to avoid.
5. If Chrome asks for site access, allow the extension on `vg.no` and `vgtv.no` (host permissions are declared in the manifest).

Requires Chrome 119 or newer. The extension is disabled in Incognito windows unless you explicitly enable it there.

## How it works

### 1. Redirect to valid no-ad responses instead of blocking

`rules.json` uses `"action": { "type": "redirect" }` for every rule. Blocking an ad request produces a network error; an empty VAST/VMAP document is a valid HTTP 200-style "no ads available" answer that IMA/JW Player can handle and continue to content.

| Ad request surface | Redirect target |
|---|---|
| `vmap.stream.schibsted.media` | `surrogates/empty-vmap.xml` |
| `ib.adnxs.com/vmap` | `surrogates/empty-vmap.xml` |
| `ib.adnxs.com/ptv`, `ib.adnxs.com/cr?...format=vast...` | `surrogates/empty-vast.xml` |
| `delivery.adnuntius.com/i?...tt=vast...` | `surrogates/empty-vast.xml` |
| Google Ad Manager video requests with `output=vmap` / `output=xml_vmap*` | `surrogates/empty-vmap.xml` |
| Google Ad Manager video requests with `output=vast` / `output=xml_vast*` | `surrogates/empty-vast.xml` |
| `adsdk.microsoft.com` scripts | `surrogates/noop.js` |

Safety details:

- Every rule is limited to `initiatorDomains: ["vg.no", "vgtv.no"]`.
- Ad responses use `resourceTypes: ["xmlhttprequest", "other"]`; the JavaScript surrogate uses `["script"]`.
- No rule touches `media`, `main_frame`, or `sub_frame`. Rules must never match `.m3u8`, `.mpd`, `.ts`, `.m4s`, `.mp4`, or the main Akamai stream hosts (`amd-vgtv*.akamaized.net`).
- The Google IMA runtime (`ssl.p.jwpcdn.com/.../googima.js`, `imasdk.googleapis.com/.../ima3.js`) is deliberately **not** redirected. The player needs the real IMA runtime to understand the empty VAST/VMAP responses. `noop.js` is only for non-player ad scripts.
- Google Ad Manager requests with `output=html` (display banners) are intentionally left alone; only video formats are redirected.
- Redirect targets are listed in `web_accessible_resources` and Chrome's required host permissions are declared for both the sites and the ad hosts.

### 2. Consent fallback in the page's main world

`page-world.js` runs at `document_start` with `"world": "MAIN"` in every frame.

- If `window.__tcfapi` is missing or not a function, it installs a lightweight TCF v2 API stub supporting `ping`, `addEventListener`, `removeEventListener`, `getTCData`, and `postRejectAll`.
- If a real CMP later defines `window.__tcfapi`, it simply replaces the stub. The extension never overwrites a working CMP.
- The stub returns a syntactically valid TC string containing **zero consented purposes, zero legitimate interests, and zero disclosed vendors**. This is a privacy-preserving "no consent" answer, not a fake "consent to everything" answer.
  `CQdWToAQdWToAAAABANOBkEgAAAAAAAAABpwAAgAAgAA.IAAg`
  It uses TCF policy version 4, publisher country `NO`, and synthetic CMP ID `0` (it is not a registered CMP).
- The current Schibsted SVP/JW player also reads `window._tcf_` directly. If that object is missing, a small fallback reports all consent categories as denied and implements the methods the player calls (`getPermission`, `getPermissionSync`, `getConsentedToAllSync`, `isConsentedToAll`, `subscribe`, etc.).
- **Blocked-CMP detection:** page scripts (Sourcepoint) overwrite the early stub with their own queueing shim before `DOMContentLoaded`. If an extension or browser blocker stops the CMP script from loading, that shim stays dead forever (`ping` reports `cmpLoaded: false, cmpStatus: "stub"` and listeners never fire). The extension therefore probes any non-fallback `__tcfapi` after `DOMContentLoaded`:
  - A working CMP is left untouched (in testing, the real CMP became ready about 300 ms after `DOMContentLoaded`).
  - A dead Sourcepoint shim is detected immediately by its synchronous `ping` answer; after a short grace period (about 1.1 s after `DOMContentLoaded`) both `__tcfapi` and the non-functional `_tcf_` manager are replaced with the working no-consent fallback. Slower, non-Sourcepoint shims can take up to about 2.3 s before the fallback is forced.
  - A second probe on the window `load` event catches a dead shim installed later.
- If another script removes either API, a ready-state check restores the fallback. A real CMP is never overwritten.

### 3. DOM-based ad fast-forwarding

`content.js` runs in the isolated world at `document_start` in all frames, including `about:blank`/`blob:` frames created by the player. It is a fallback for ads that bypass the network rules.

- A `MutationObserver` watches the document and discovered open shadow roots; media events and DOM mutations schedule a microtask-batched evaluation, so changes are handled before the next frame and also work in hidden tabs.
- Video elements are grouped by player root (`jwplayer`, `svp-player`, `vgtv-player`, `video-player`, `[data-player]`, or the nearest ancestor with an ad signal). Only ad state inside that player's own root is considered, so page-wide banner ads cannot affect video playback.
- Recognized ad-active signals:
  - JW Player flags: `.jw-flag-ads`, `.jw-flag-ads-googleima`, `.jw-flag-ads-vpaid`, `.jw-flag-ads-vpaid-controls`
  - IMA: a visible `.ima-ad-container` (or matching `ima-ad-container` class) containing a video
  - JW IMA plugin: a visible `.jw-plugin-googima.jw-ad-instream` overlay, or any ad video inside `.jw-plugin-googima` / `.jw-plugin-ima` / ad containers
  - Visible `.jw-ad-overlay`, `.video-ad-overlay`, `.ad-overlay`, or `[data-ad-state="playing"]` / `[data-ad-active="true"]` markers inside the player root
- While an ad is active for a player:
  - Original `muted` and `playbackRate` values are snapshotted once.
  - Each video in that player is muted (`video.muted = true`) and sped up (`video.playbackRate = 16`). Unsupported rates are caught safely and retried on media events if the player resets them.
  - A video inside a **dedicated ad container** (for example IMA's ad video) is seeked to just before its end once, when its duration is finite.
  - The **main/content video is never seeked to its end**. A server-side stitched ad shares the content timeline, so jumping to the end would skip the entire video. Muting + 16x is used for that case.
- When ad signals disappear, the saved muted state and playback rate are restored **immediately** — normally unmuted audio and `1x`, while preserving user choices such as pre-ad muted autoplay or a pre-ad `1.5x` speed. Immediate restore is deliberate: delaying it would let resumed content play muted at 16x for a moment. If another ad in the same pod starts, the next evaluation simply fast-forwards it again.
- Removed players are cleaned up automatically. An empty visible IMA shell without a video is ignored to avoid false positives.

## Extension conflicts and startup speed

Chrome does not provide a way to choose which extension runs first on a site. At `document_start`, content scripts from every installed extension can run, in an unspecified order. In the MAIN world, whichever script writes `window.__tcfapi` / `window._tcf_` last wins, and declarativeNetRequest or browser-level blocking happens before any page script runs. This creates two common conflict patterns on `vg.no` / `vgtv.no`:

1. **A cookie-consent extension blocks the CMP loader.** "I still don't care about cookies" (IDCAC), for example, has a DNR rule that blocks `cmp.vg.no/unified/wrapperMessagingWithoutDetection.js` for `vg.no`. The page's inline Sourcepoint shim then replaces the extension's early stub with a queueing function that never receives an answer. Without blocked-CMP detection, the player sits on consent/CMP timeouts for several seconds before initializing, or its ad flow fails and the embedded playlist can move on to the next item. Version 1.1.0 detects and replaces this dead shim/manager after the grace probes described above.
2. **Other extensions run on the same page.** In Dia, the `vg.no` document also receives content scripts from 1Password (isolated + MAIN WebAuthn listener) and Vimium (isolated, all frames), plus Dia's built-in blocker (uBlock, EasyList, EasyPrivacy, CookieMonster, BCNYBlocklists) and built-in extensions. SponsorBlock only targets YouTube and FlowReader's automatic content script only targets `royalroad.com`, so neither normally touches `vg.no`. Ad blockers can still block `cmp.vg.no`, IMA/player scripts, or HLS segments; keep `vg.no` and `vgtv.no` whitelisted in strict blockers.

Performance notes:

- No polling loop or background service worker is used. DOM checks are microtask-batched; consent health checks run only at `DOMContentLoaded`/`load` and stop as soon as a working API answers.
- The DNR redirects prevent the player from waiting on ad-server round trips. In the current player, redirecting `adsdk.microsoft.com/ast/ast.js` also stops the page's additional header-bidding/GPT setup on `vg.no`.
- Measured in a controlled Dia test of a VG article embed with IDCAC active: before blocked-CMP detection the player appeared at about 13.3 s; after the fix it appeared at about 7.7 s, matching the unblocked baseline (~7.8 s). The content started immediately after the click with no `jw-flag-ads` buffering phase.
- Measured on a free `tv.vg.no` video with the CMP wrapper blocked the same way (IDCAC's `vg.no` initiator rule also matches `tv.vg.no`): with the dead CMP left unfixed the player appeared at about 12.0 s and playback began at about 13.6 s; with the blocked-CMP recovery the player appeared at about 8.1 s and playback began at about 8.9 s.

If a VG embed still jumps to the next clip after updating, check whether the current clip itself is available (VG+ subscription, geo-restriction, or expired rights) and try disabling other extensions for `vg.no` to isolate the conflict. Extension load order cannot be configured in Chrome; this extension is designed to recover regardless of when the page's CMP objects overwrite it.

## Finding and adding ad/VAST URLs from Chrome DevTools

The bundled rules cover the ad surfaces used by the current VGTV player. When the site adds a new ad server, add a redirect rule like this.

1. **Capture without the extension.** Temporarily disable this extension for `vg.no`/`vgtv.no` (or use a separate Chrome profile without it) and disable other ad blockers for the capture. With the extension enabled, ad responses are already replaced, so you cannot see the real requests.
2. Open DevTools (`F12` or `Cmd+Option+I`), go to **Network**, check **Preserve log**, and reload the page.
3. Play a video that shows ads. Filter by **Fetch/XHR** (or **All**) and search the filter box for `vast`, `vmap`, `ad`, `doubleclick`, `adnxs`, `adnuntius`, `prebid`, etc.
4. Inspect candidates. Ad responses are usually XML containing `<VAST`, `<vmap:VMAP`, or `<AdBreak`. Requests that load only when an ad plays are also good candidates. **Do not select** media playlists/segments (`.m3u8`, `.mpd`, `.ts`, `.m4s`, `.mp4`), subtitles, core player scripts, or the IMA runtime.
5. Right-click the request and choose **Copy → Copy link address**. Identify the stable parts — host, path, and format parameters — and ignore cache-busters or correlators. Example request:

   ```text
   https://ads.example.com/vast?zone=123&output=vast&correlator=8f3a...
   ```

   Stable part: `ads.example.com`, path `/vast`, `zone=123`, `output=vast`.
6. Add a rule to `rules.json` with the next unused `id`:

   ```json
   {
     "id": 9,
     "priority": 1,
     "action": {
       "type": "redirect",
       "redirect": {
         "extensionPath": "/surrogates/empty-vast.xml"
       }
     },
     "condition": {
       "urlFilter": "||ads.example.com/vast?*zone=123*output=vast*",
       "initiatorDomains": ["vg.no", "vgtv.no"],
       "resourceTypes": ["xmlhttprequest", "other"]
     }
   }
   ```

   Choose the surrogate by response type:
   - VAST response → `/surrogates/empty-vast.xml`
   - VMAP / ad schedule response → `/surrogates/empty-vmap.xml`
   - Harmless non-player ad script → `/surrogates/noop.js` with `"resourceTypes": ["script"]`

   If parameter order varies or the URL needs stricter matching, use `regexFilter` instead of `urlFilter`. Chrome uses RE2 syntax (no lookarounds or backreferences). For example:

   ```json
   "regexFilter": "^https://ads\\.example\\.com/vast\\?(?:.*&)?zone=123(?:&|$)"
   ```

7. **Add the ad domain to `host_permissions` in `manifest.json`:**

   ```json
   "*://ads.example.com/*"
   ```

   Redirect rules require host permission for the request URL and for the initiator. `vg.no` and `vgtv.no` are already covered as initiators. Without the ad host permission, the rule will not apply.
8. Save both files, go to `chrome://extensions`, and click the **reload** button on this extension. Static DNR rules are only reloaded with the extension. Check that the extension card shows no errors (invalid regex or host patterns appear here).
9. Re-enable the extension, reload the page, and play the video. In DevTools the ad request should now return the empty surrogate (it may appear as a redirect to `chrome-extension://<id>/surrogates/...`), and the main video should start without a spinner. In the Network panel, verify `empty-vast.xml`, `empty-vmap.xml`, or `noop.js` is what answered.

Tips:

- Keep `priority` at `1` unless two rules overlap; when they do, the higher priority wins.
- Use `urlFilter` for simple host/path/query matches and `regexFilter` only when necessary. Keep filters specific to ad responses; never create a rule that matches media or an entire content host.
- If the request is initiated by a third-party worker rather than the page, the initiator may not be `vg.no`/`vgtv.no`; check the **Initiator** column in DevTools before adding a rule.

## Testing

Run the static validation and consent tests:

```bash
node tests/validate.mjs
node --test tests/page-world.test.mjs
```

`tests/validate.mjs` checks JSON validity, referenced files, unique rule IDs, redirect-only actions, surrogate contents, JS syntax, web-accessible redirect targets, and host-permission coverage for every rule.

`tests/content-fixture.html` is an offline browser fixture. Open it directly in Chrome (no extension required) and wait for `SUMMARY`:

```text
SUMMARY passed=33 failed=0
```

It exercises JW/IMA ad flags, visible IMA containers, generic overlays, dedicated ad-video seeking, stitched main-video handling (no seek), immediate restore and re-fast-forwarding of a second pod ad, rate resets, pre-muted/1.5x restoration, hidden overlay false positives, empty IMA shells, and players added inside open shadow roots.

Manual check on the real sites:

1. Disable other ad blockers for `vg.no`/`vgtv.no`.
2. Visit a VGTV video with ads and a VG article with an embedded player.
3. Confirm content starts without a spinner, DevTools shows empty VAST/VMAP responses, and after any fallback-skipped ad audio is restored and speed is back to normal.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Player still spins forever | Another blocker is still blocking the Google IMA runtime, a player script, or HLS segments on these sites. Whitelist `vg.no` and `vgtv.no` in that blocker. |
| Rule never fires | Reload the extension after editing static rules; confirm the ad host is in `host_permissions`; confirm `resourceTypes` matches the request type (XHR/Fetch is `xmlhttprequest`, scripts are `script`); check `chrome://extensions` for an invalid regex. |
| Video stays muted or at 16x | The DOM ad marker is still visible or uses a new class name. Inspect the player DOM during an ad and add the marker to the selectors in `content.js`. |
| Ads still appear | They may be server-side stitched into the HLS stream. DNR cannot remove those; the DOM fallback can only fast-forward when the player exposes an ad state. |
| Consent banner still appears | A real CMP is loading, so the fallback correctly stays out of the way. The extension only replaces missing/broken consent APIs; it does not hide the CMP UI. |
| Nothing works in Incognito | Chrome disables extensions in Incognito unless you enable this one in the extension's Details page. |

## Limitations and responsible use

- Server-side stitched ads (SSAI) are part of the video stream and cannot be removed by redirect rules. They are only fast-forwarded when the player shows an ad state in the DOM; ads with no DOM signal cannot be detected.
- Subscription, login, geo-blocking, DRM, and DRM license flows are untouched.
- Consent fallback is synthetic and returns no consent; it is not a real CMP, does not collect data, and should not be treated as a compliant consent implementation. Use this extension only where permitted by applicable law and the sites' terms. Do not use it to bypass paywalls, DRM, or access controls.
- Ad endpoints and player DOM change over time. The DevTools workflow above is the supported way to extend the rules when that happens.
