(() => {
  'use strict';

  const AD_PLAYBACK_RATE = 16;

  const KNOWN_PLAYER_SELECTOR = [
    '.jwplayer',
    '.svp-player',
    '.vgtv-player',
    '.video-player',
    '[data-player]',
    '[data-video-player]'
  ].join(', ');

  const PLAYER_AD_FLAG_SELECTOR = [
    '.jw-flag-ads',
    '.jw-flag-ads-googleima',
    '.jw-flag-ads-vpaid',
    '.jw-flag-ads-vpaid-controls'
  ].join(', ');

  const IMA_CONTAINER_SELECTOR =
    '.ima-ad-container, [class*="ima-ad-container"]';

  const AD_VIDEO_CONTAINER_SELECTOR = [
    IMA_CONTAINER_SELECTOR,
    '.jw-ad-container',
    '.jw-ad-media',
    '.jw-plugin-ima',
    '.jw-plugin-googima',
    '.video-ad-container'
  ].join(', ');

  const AD_OVERLAY_SELECTOR = [
    IMA_CONTAINER_SELECTOR,
    '.jw-plugin-googima.jw-ad-instream',
    '.jw-ad-overlay',
    '.video-ad-overlay',
    '.ad-overlay',
    '[data-ad-state="playing"]',
    '[data-ad-active="true"]'
  ].join(', ');

  // Used only to find a scope for players that do not use one of the known
  // player containers. Deliberately stricter than AD_OVERLAY_SELECTOR.
  const FALLBACK_AD_STATE_SELECTOR = [
    PLAYER_AD_FLAG_SELECTOR,
    IMA_CONTAINER_SELECTOR,
    '[data-ad-state="playing"]',
    '[data-ad-active="true"]'
  ].join(', ');

  const OBSERVER_OPTIONS = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'class',
      'style',
      'hidden',
      'aria-hidden',
      'data-ad-state',
      'data-ad-active'
    ]
  };

  const MEDIA_EVENTS = [
    'ratechange',
    'play',
    'playing',
    'loadedmetadata',
    'durationchange',
    'emptied',
    'loadstart'
  ];

  const enqueue =
    typeof queueMicrotask === 'function'
      ? queueMicrotask
      : (callback) => Promise.resolve().then(callback);

  const players = new Map();
  const shadowRoots = new Set();
  const observedVideos = new WeakSet();

  let observer = null;
  let evaluationScheduled = false;

  function isElement(node) {
    return Boolean(node) && node.nodeType === 1;
  }

  function isElementVisible(element) {
    if (!isElement(element) || !element.isConnected) return false;

    const style = window.getComputedStyle(element);
    if (!style) return false;
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (parseFloat(style.opacity || '1') <= 0) return false;

    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findPlayerRoot(video) {
    const knownRoot = video.closest(KNOWN_PLAYER_SELECTOR);
    if (knownRoot) {
      // JW's blocking in-stream ad player can live in a nested player while
      // the outer content player carries the ad flag. Group both together.
      const outerRoot = knownRoot.parentElement
        ? knownRoot.parentElement.closest(KNOWN_PLAYER_SELECTOR)
        : null;
      if (
        outerRoot &&
        (outerRoot.matches(PLAYER_AD_FLAG_SELECTOR) ||
          outerRoot.querySelector(PLAYER_AD_FLAG_SELECTOR))
      ) {
        return outerRoot;
      }
      return knownRoot;
    }

    // Unknown player markup: use the nearest ancestor that currently contains
    // an ad-state signal. If there is none, keep the scope as tight as possible.
    let node = video.parentElement;
    for (let depth = 0; node && depth < 7; depth += 1, node = node.parentElement) {
      if (node === document.body || node === document.documentElement) break;
      if (
        node.matches(FALLBACK_AD_STATE_SELECTOR) ||
        node.querySelector(FALLBACK_AD_STATE_SELECTOR)
      ) {
        return node;
      }
    }

    return video.parentElement;
  }

  function isAdOverlayActive(overlay) {
    if (!isElementVisible(overlay)) return false;

    // An empty IMA container can remain in the DOM. Only count it when an ad
    // video is actually present inside it.
    if (overlay.matches(IMA_CONTAINER_SELECTOR)) {
      return Boolean(overlay.querySelector('video'));
    }

    return true;
  }

  function isDedicatedAdVideo(video) {
    const container = video.closest(AD_VIDEO_CONTAINER_SELECTOR);
    if (!container) return false;
    return isElementVisible(container) || isElementVisible(video);
  }

  function isAdActive(root, rootVideos) {
    if (
      root.matches(PLAYER_AD_FLAG_SELECTOR) ||
      root.querySelector(PLAYER_AD_FLAG_SELECTOR)
    ) {
      return true;
    }

    if (root.matches(AD_OVERLAY_SELECTOR) && isAdOverlayActive(root)) {
      return true;
    }

    for (const overlay of root.querySelectorAll(AD_OVERLAY_SELECTOR)) {
      if (isAdOverlayActive(overlay)) return true;
    }

    for (const video of rootVideos) {
      if (isDedicatedAdVideo(video)) return true;
    }

    return false;
  }

  function collectVideos() {
    const videos = new Set();

    for (const video of document.querySelectorAll('video')) {
      if (video.isConnected) videos.add(video);
    }

    for (const root of Array.from(shadowRoots)) {
      if (!root.host || !root.host.isConnected) {
        shadowRoots.delete(root);
        continue;
      }
      for (const video of root.querySelectorAll('video')) {
        if (video.isConnected) videos.add(video);
      }
    }

    return Array.from(videos);
  }

  function safePlaybackRate(rate) {
    if (!Number.isFinite(rate) || rate <= 0) return 1;
    return Math.min(16, Math.max(0.0625, rate));
  }

  function createState() {
    return {
      active: false,
      snapshots: new Map(),
      seekedVideos: new WeakSet()
    };
  }

  function applyAdOverride(state, video) {
    if (!state.snapshots.has(video)) {
      state.snapshots.set(video, {
        muted: Boolean(video.muted),
        playbackRate: safePlaybackRate(video.playbackRate)
      });
    }

    if (!video.muted) {
      try {
        video.muted = true;
      } catch (error) {
        // Ignore media-element state errors; playback continues unaffected.
      }
    }

    if (video.playbackRate !== AD_PLAYBACK_RATE) {
      try {
        video.playbackRate = AD_PLAYBACK_RATE;
      } catch (error) {
        // Some media elements reject unsupported rates. The next evaluation
        // will try again if the player resets it.
      }
    }

    // A dedicated ad video has its own timeline, so seeking near its end is
    // safe. The main/content video must never be seeked here: a server-side
    // stitched ad shares the content timeline, so jumping to its end would
    // skip the entire video. Muting + 16x remains safe for that case.
    if (isDedicatedAdVideo(video) && !state.seekedVideos.has(video)) {
      const duration = video.duration;
      if (Number.isFinite(duration) && duration > 0 && video.readyState >= 1) {
        const target = Math.max(0, duration - 0.05);

        try {
          if (video.currentTime < target - 0.01) {
            video.currentTime = target;
          }
          state.seekedVideos.add(video);
        } catch (error) {
          // Retry on a later media event (e.g. loadedmetadata).
        }
      }
    }
  }

  function restorePlayer(state) {
    state.active = false;

    for (const [video, snapshot] of state.snapshots) {
      if (!video.isConnected) continue;

      if (video.muted !== snapshot.muted) {
        try {
          video.muted = snapshot.muted;
        } catch (error) {
          // Ignore media-element state errors.
        }
      }

      if (video.playbackRate !== snapshot.playbackRate) {
        try {
          video.playbackRate = snapshot.playbackRate;
        } catch (error) {
          // Ignore unsupported rates; the browser keeps its current rate.
        }
      }
    }

    state.snapshots.clear();
    state.seekedVideos = new WeakSet();
  }

  function observeVideo(video) {
    if (observedVideos.has(video)) return;
    observedVideos.add(video);

    for (const eventName of MEDIA_EVENTS) {
      video.addEventListener(eventName, scheduleEvaluate, { passive: true });
    }
  }

  function evaluate() {
    const videos = collectVideos();
    const grouped = new Map();

    for (const video of videos) {
      observeVideo(video);
      const root = findPlayerRoot(video);
      if (!root) continue;

      let list = grouped.get(root);
      if (!list) {
        list = [];
        grouped.set(root, list);
      }
      list.push(video);
    }

    // Handle players that disappeared or temporarily have no videos.
    for (const [root, state] of Array.from(players.entries())) {
      if (!root.isConnected) {
        players.delete(root);
        continue;
      }

      if (!grouped.has(root)) {
        if (state.active) {
          grouped.set(root, []);
        } else {
          players.delete(root);
        }
      }
    }

    for (const [root, rootVideos] of grouped) {
      let state = players.get(root);
      if (!state) {
        state = createState();
        players.set(root, state);
      }

      for (const video of Array.from(state.snapshots.keys())) {
        if (!video.isConnected) state.snapshots.delete(video);
      }

      if (isAdActive(root, rootVideos)) {
        if (!state.active) {
          state.active = true;
          state.seekedVideos = new WeakSet();
        }

        for (const video of rootVideos) {
          applyAdOverride(state, video);
        }
      } else if (state.active) {
        // Restore immediately: waiting would let resumed content play muted
        // at 16x. If another ad in the same pod starts, the next evaluation
        // simply snapshots and fast-forwards it again.
        restorePlayer(state);
      }
    }
  }

  function scheduleEvaluate() {
    if (evaluationScheduled) return;
    evaluationScheduled = true;

    // Run at the end of the current task, before the next paint/frame. This
    // restores content promptly when an ad ends (waiting for rAF would let
    // resumed content play muted at 16x for a frame) and still coalesces
    // mutation bursts. Microtasks also run in hidden tabs.
    enqueue(() => {
      evaluationScheduled = false;
      evaluate();
    });
  }

  function registerShadowRoot(root) {
    if (!root || shadowRoots.has(root)) return;

    shadowRoots.add(root);
    if (observer) observer.observe(root, OBSERVER_OPTIONS);
    discoverShadowRoots(root);
    scheduleEvaluate();
  }

  function discoverShadowRoots(scope) {
    if (
      !scope ||
      (scope.nodeType !== 1 && scope.nodeType !== 9 && scope.nodeType !== 11)
    ) {
      return;
    }

    if (scope.nodeType === 1 && scope.shadowRoot) {
      registerShadowRoot(scope.shadowRoot);
    }

    if (typeof scope.querySelectorAll !== 'function') return;
    for (const element of scope.querySelectorAll('*')) {
      if (element.shadowRoot) registerShadowRoot(element.shadowRoot);
    }
  }

  function isRelevantAttributeMutation(element) {
    if (!isElement(element)) return false;

    if (
      element.matches(KNOWN_PLAYER_SELECTOR) ||
      element.matches(PLAYER_AD_FLAG_SELECTOR) ||
      element.matches(AD_VIDEO_CONTAINER_SELECTOR) ||
      element.matches(AD_OVERLAY_SELECTOR)
    ) {
      return true;
    }

    if (
      element.closest(KNOWN_PLAYER_SELECTOR) ||
      element.closest(PLAYER_AD_FLAG_SELECTOR) ||
      element.closest(AD_VIDEO_CONTAINER_SELECTOR) ||
      element.closest(AD_OVERLAY_SELECTOR)
    ) {
      return true;
    }

    // Also catch an ad class being removed from a fallback-scoped player.
    for (const root of players.keys()) {
      if (root === element || root.contains(element)) return true;
    }

    return false;
  }

  function onMutations(records) {
    let relevant = false;

    for (const record of records) {
      if (record.type === 'childList') {
        for (const node of record.addedNodes) {
          if (isElement(node)) discoverShadowRoots(node);
        }
        if (record.addedNodes.length > 0 || record.removedNodes.length > 0) {
          relevant = true;
        }
      } else if (record.type === 'attributes') {
        if (isRelevantAttributeMutation(record.target)) relevant = true;
      }
    }

    if (relevant) scheduleEvaluate();
  }

  function onReady() {
    discoverShadowRoots(document);
    scheduleEvaluate();
  }

  function start() {
    if (observer) return;

    observer = new MutationObserver(onMutations);
    observer.observe(document, OBSERVER_OPTIONS);
    discoverShadowRoots(document);
    evaluate();

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onReady, { once: true });
    }
  }

  start();
})();
