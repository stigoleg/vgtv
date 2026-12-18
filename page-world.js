(() => {
  'use strict';

  /*
   * Synthetic, privacy-preserving TCF v2 fallback. It encodes:
   *   - zero purposes consented, zero legitimate interests established
   *   - zero vendors consented, zero vendors disclosed
   *   - TCF policy version 4, publisher country "NO"
   *   - CMP ID 0 (synthetic; this is not a registered CMP)
   *
   * Core segment (44 chars) + mandatory DisclosedVendors segment (4 chars).
   * No optional PublisherTC segment is needed.
   */
  const TC_STRING =
    'CQdWToAQdWToAAAABANOBkEgAAAAAAAAABpwAAgAAgAA.IAAg';

  const TCF_POLICY_VERSION = 4;
  const CMP_ID = 0;
  const CMP_VERSION = 1;
  const VENDOR_LIST_VERSION = 100;
  const PUBLISHER_COUNTRY_CODE = 'NO';

  const PURPOSE_IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  const SPECIAL_FEATURE_IDS = [1, 2];
  const DENIED_PERMISSION = '0';

  // Health-check timing. The Sourcepoint page shim usually appears just before
  // DOMContentLoaded, while the real CMP becomes ready a few hundred ms later.
  // If it is still a dead stub after these probes, the CMP script was blocked
  // or removed and the player must get a working fallback.
  const PROBE_STEPS = [
    { delay: 0, timeout: 300 },
    { delay: 450, timeout: 300 },
    { delay: 700, timeout: 300 }
  ];
  const FINAL_PROBE_TIMEOUT = 200;
  const LOAD_PROBE_TIMEOUT = 350;

  const enqueue =
    typeof queueMicrotask === 'function'
      ? queueMicrotask
      : (callback) => Promise.resolve().then(callback);

  const tcfListeners = new Map();
  let nextListenerId = 1;
  let fallbackLocked = false;
  let healthSequenceInProgress = false;

  function wait(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  function falseMap(ids) {
    const map = {};
    for (const id of ids) map[id] = false;
    return map;
  }

  function buildTcData(listenerId, eventStatus) {
    const tcData = {
      tcString: TC_STRING,
      tcfPolicyVersion: TCF_POLICY_VERSION,
      cmpId: CMP_ID,
      cmpVersion: CMP_VERSION,
      gdprApplies: true,
      eventStatus,
      cmpStatus: 'loaded',
      isServiceSpecific: true,
      useNonStandardStacks: false,
      specialFeatureOptins: falseMap(SPECIAL_FEATURE_IDS),
      purposeConsents: falseMap(PURPOSE_IDS),
      purposeLegitimateInterests: falseMap(PURPOSE_IDS),
      purposeOneTreatment: false,
      publisherCountryCode: PUBLISHER_COUNTRY_CODE,
      vendorConsents: {},
      vendorLegitimateInterests: {},
      publisherConsents: falseMap(PURPOSE_IDS),
      publisherLegitimateInterests: falseMap(PURPOSE_IDS),
      publisherRestrictions: {},
      vendorsDisclosed: {}
    };

    if (listenerId !== undefined && listenerId !== null) {
      tcData.listenerId = listenerId;
    }

    return tcData;
  }

  function buildPingData() {
    return {
      gdprApplies: true,
      cmpLoaded: true,
      cmpStatus: 'loaded',
      apiVersion: '2.2',
      gvlVersion: VENDOR_LIST_VERSION,
      tcfPolicyVersion: TCF_POLICY_VERSION,
      cmpId: CMP_ID,
      cmpVersion: CMP_VERSION,
      displayStatus: 'hidden'
    };
  }

  function deliver(callback, value, success) {
    if (typeof callback !== 'function') return;
    enqueue(() => callback(value, success));
  }

  function tcfApi(command, version, callback, parameter) {
    switch (command) {
      case 'ping':
        deliver(callback, buildPingData(), true);
        return;

      case 'addEventListener': {
        if (typeof callback !== 'function') return;
        const listenerId = nextListenerId++;
        const listener = {
          callback,
          eventStatus: 'tcloaded'
        };
        tcfListeners.set(listenerId, listener);
        enqueue(() => {
          if (tcfListeners.get(listenerId) !== listener) return;
          callback(buildTcData(listenerId, listener.eventStatus), true);
        });
        return;
      }

      case 'removeEventListener': {
        const listenerId = Number(parameter);
        const removed = tcfListeners.delete(listenerId);
        if (typeof callback === 'function') {
          enqueue(() => callback(removed));
        }
        return;
      }

      case 'getTCData':
        deliver(callback, buildTcData(null, 'tcloaded'), true);
        return;

      case 'postRejectAll':
        deliver(callback, { success: true }, true);
        return;

      default:
        deliver(callback, null, false);
    }
  }

  /*
   * The current Schibsted SVP/JW player also reads window._tcf_ directly.
   * This small fallback only exists if the page's own CMP did not define a
   * working one. Every permission is reported as denied, which is enough for
   * the player to proceed with content while disabling ad consent.
   */
  function pulseFallbackConsents() {
    return {
      purposes: {
        CMP_ANALYTICS: { optIn: false, status: 'rejected' },
        CMP_MARKETING: { optIn: false, status: 'rejected' },
        CMP_ADVERTISING: { optIn: false, status: 'rejected' },
        CMP_PERSONALIZATION: { optIn: false, status: 'rejected' }
      },
      source: 'fallback'
    };
  }

  function createSchibstedFallback() {
    return {
      TCFCallbacks: [],
      consentedCallback: [],
      subscribers: {
        'CMP:advertising': [],
        'CMP:analytics': [],
        'CMP:marketing': [],
        'CMP:personalisation': [],
        'CMP:performance_marketing': []
      },

      getPermissionSync() {
        return DENIED_PERMISSION;
      },

      getPermission(category, callback) {
        if (typeof callback === 'function') {
          enqueue(() => callback(DENIED_PERMISSION));
        }
      },

      subscribe(category, callback) {
        if (typeof callback === 'function') {
          enqueue(() => callback(DENIED_PERMISSION));
        }
        return () => {};
      },

      subscribeAny() {
        return () => {};
      },

      notify() {},

      getCachedOrDefaultConsentsForPulse() {
        return pulseFallbackConsents();
      },

      isConsentedToAll(callback) {
        if (typeof callback === 'function') {
          enqueue(() => callback(false));
        }
      },

      getConsentedToAllSync() {
        return false;
      },

      getConsentedToAll() {
        return Promise.resolve(false);
      },

      onTcfReady(callback) {
        if (typeof callback === 'function') {
          enqueue(() => callback());
        }
      },

      showPrivacyManager() {}
    };
  }

  function readTcfApi() {
    try {
      return window.__tcfapi;
    } catch (error) {
      // Some privacy scriptlets replace properties with throwing getters.
      return undefined;
    }
  }

  function readSchibstedManager() {
    try {
      return window._tcf_;
    } catch (error) {
      return undefined;
    }
  }

  function defineTcfStub() {
    try {
      Object.defineProperty(window, '__tcfapi', {
        value: tcfApi,
        writable: true,
        configurable: true,
        enumerable: true
      });
      return true;
    } catch (error) {
      return false;
    }
  }

  function defineSchibstedFallback() {
    try {
      Object.defineProperty(window, '_tcf_', {
        value: createSchibstedFallback(),
        writable: true,
        configurable: true,
        enumerable: true
      });
      return true;
    } catch (error) {
      return false;
    }
  }

  function installMissingFallbacks() {
    if (fallbackLocked) return;

    if (typeof readTcfApi() !== 'function') {
      defineTcfStub();
    }

    const manager = readSchibstedManager();
    if (manager === undefined || manager === null) {
      defineSchibstedFallback();
    }
  }

  function forceFallback() {
    if (fallbackLocked) return;
    fallbackLocked = true;

    // Overwrite the dead Sourcepoint queueing shim and/or dead Schibsted
    // manager. Both properties are normally writable/configurable globals.
    defineTcfStub();
    defineSchibstedFallback();
  }

  function probeTcfApi(timeout) {
    return new Promise((resolve) => {
      const api = readTcfApi();

      if (typeof api !== 'function') {
        resolve('missing');
        return;
      }

      if (api === tcfApi || fallbackLocked) {
        resolve('ready');
        return;
      }

      let settled = false;
      let timer = null;

      function finish(result) {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve(result);
      }

      function armTimeout() {
        if (settled || timer !== null) return;
        timer = setTimeout(() => finish('timeout'), timeout);
      }

      armTimeout();

      try {
        api('ping', 2, (data, success) => {
          if (success !== true || !data) return;
          if (data.cmpLoaded === true) {
            finish('ready');
          } else if (data.cmpLoaded === false || data.cmpStatus === 'stub') {
            // Sourcepoint's queueing shim answers synchronously with this.
            // A real CMP starts reporting cmpLoaded: true once it is ready.
            finish('stub');
          }
        });
      } catch (error) {
        // The addEventListener probe below or the timeout handles it.
      }

      if (!settled) {
        try {
          api('addEventListener', 2, (data, success) => {
            if (success === true && data) finish('ready');
          });
        } catch (error) {
          // The timeout handles it.
        }
      }
    });
  }

  async function resolveConsentFallback() {
    installMissingFallbacks();

    for (const step of PROBE_STEPS) {
      if (step.delay > 0) await wait(step.delay);
      if (fallbackLocked) return;

      const state = await probeTcfApi(step.timeout);

      if (state === 'ready') return;

      if (state === 'missing') {
        // The API was removed rather than replaced by a CMP.
        defineTcfStub();
        if (readTcfApi() === tcfApi) return;
      }
    }

    if (fallbackLocked) return;

    const finalState = await probeTcfApi(FINAL_PROBE_TIMEOUT);
    if (finalState !== 'ready' && readTcfApi() !== tcfApi) {
      forceFallback();
    }
  }

  function onDomReady() {
    installMissingFallbacks();

    if (readTcfApi() === tcfApi) return;
    if (healthSequenceInProgress) return;

    healthSequenceInProgress = true;
    resolveConsentFallback()
      .catch(() => {})
      .finally(() => {
        healthSequenceInProgress = false;
      });
  }

  function onWindowLoad() {
    installMissingFallbacks();

    if (fallbackLocked) return;
    if (readTcfApi() === tcfApi) return;
    if (healthSequenceInProgress) return;

    // A late-loading script may have replaced the working fallback with a
    // dead shim after DOMContentLoaded. Give a real CMP one short chance,
    // then force the fallback.
    probeTcfApi(LOAD_PROBE_TIMEOUT).then((state) => {
      if (state === 'ready' || fallbackLocked) return;
      if (readTcfApi() === tcfApi) return;
      forceFallback();
    }).catch(() => {});
  }

  // Install immediately, before page scripts run at document_start.
  installMissingFallbacks();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
  } else {
    onDomReady();
  }
  window.addEventListener('load', onWindowLoad, { once: true });
})();
