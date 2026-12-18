import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = readFileSync(path.join(ROOT, 'page-world.js'), 'utf8');
const EXPECTED_TC_STRING = 'CQdWToAQdWToAAAABANOBkEgAAAAAAAAABpwAAgAAgAA.IAAg';

function createSandbox({ existingTcf, existingSchibsted, throwingGetters = false } = {}) {
  const documentListeners = new Map();
  const windowListeners = new Map();

  const document = {
    readyState: 'loading',
    addEventListener(type, callback) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(callback);
    }
  };

  const window = {
    document,
    addEventListener(type, callback) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(callback);
    }
  };

  if (existingTcf !== undefined) window.__tcfapi = existingTcf;
  if (existingSchibsted !== undefined) window._tcf_ = existingSchibsted;
  if (throwingGetters) {
    Object.defineProperty(window, '__tcfapi', {
      configurable: true,
      get() {
        throw new Error('blocked by privacy scriptlet');
      }
    });
    Object.defineProperty(window, '_tcf_', {
      configurable: true,
      get() {
        throw new Error('blocked by privacy scriptlet');
      }
    });
  }

  const sandbox = {
    window,
    document,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    console
  };

  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'page-world.js' });

  return {
    window,
    document,
    fireDocument(type) {
      for (const callback of (documentListeners.get(type) || []).slice()) {
        callback();
      }
      documentListeners.delete(type);
    },
    fireWindow(type) {
      for (const callback of (windowListeners.get(type) || []).slice()) {
        callback();
      }
      windowListeners.delete(type);
    }
  };
}

function callTcf(window, ...args) {
  return new Promise((resolve) => {
    window.__tcfapi(...args, (value, success) => resolve({ value, success }));
  });
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function createWorkingTcf(tcString = 'REAL') {
  return function workingTcf(command, version, callback) {
    if (typeof callback !== 'function') return;
    if (command === 'ping') {
      queueMicrotask(() => callback({ gdprApplies: true, cmpLoaded: true, cmpStatus: 'loaded' }, true));
    } else if (command === 'addEventListener') {
      queueMicrotask(() => callback({
        eventStatus: 'tcloaded',
        cmpStatus: 'loaded',
        tcString
      }, true));
    }
  };
}

function createDeadSourcepointShim() {
  return function deadTcfApi(command, version, callback) {
    if (command === 'ping' && typeof callback === 'function') {
      callback({ gdprApplies: false, cmpLoaded: false, cmpStatus: 'stub' }, true);
    }
  };
}

function createDeadSchibstedManager() {
  return {
    getPermissionSync() {
      return null;
    },
    getConsentedToAllSync() {
      return null;
    },
    onTcfReady() {}
  };
}

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function segmentToBits(segment) {
  for (const character of segment) {
    assert.notEqual(BASE64URL_ALPHABET.indexOf(character), -1, `invalid base64url character ${character}`);
  }
  return Array.from(segment)
    .map((character) => BASE64URL_ALPHABET.indexOf(character).toString(2).padStart(6, '0'))
    .join('');
}

function readBits(bits, start, length) {
  return Number.parseInt(bits.slice(start, start + length), 2);
}

function readLetters(bits, start) {
  let result = '';
  for (let index = 0; index < 2; index += 1) {
    result += String.fromCharCode(65 + readBits(bits, start + index * 6, 6));
  }
  return result;
}

function parseCoreSegment(segment) {
  const bits = segmentToBits(segment);
  const core = {
    version: readBits(bits, 0, 6),
    created: readBits(bits, 6, 36),
    lastUpdated: readBits(bits, 42, 36),
    cmpId: readBits(bits, 78, 12),
    cmpVersion: readBits(bits, 90, 12),
    consentScreen: readBits(bits, 102, 6),
    consentLanguage: readLetters(bits, 108),
    vendorListVersion: readBits(bits, 120, 12),
    tcfPolicyVersion: readBits(bits, 132, 6),
    isServiceSpecific: readBits(bits, 138, 1),
    useNonStandardTexts: readBits(bits, 139, 1),
    specialFeatureOptIns: bits.slice(140, 152),
    purposesConsent: bits.slice(152, 176),
    purposesLITransparency: bits.slice(176, 200),
    purposeOneTreatment: readBits(bits, 200, 1),
    publisherCountryCode: readLetters(bits, 201),
    totalBits: bits.length
  };

  let offset = 213;

  core.maxVendorIdConsent = readBits(bits, offset, 16);
  offset += 16;
  core.isRangeEncodingConsent = readBits(bits, offset, 1);
  offset += 1;
  core.vendorConsentBits = bits.slice(offset, offset + core.maxVendorIdConsent);
  offset += core.maxVendorIdConsent;

  core.maxVendorIdLI = readBits(bits, offset, 16);
  offset += 16;
  core.isRangeEncodingLI = readBits(bits, offset, 1);
  offset += 1;
  core.vendorLIBits = bits.slice(offset, offset + core.maxVendorIdLI);
  offset += core.maxVendorIdLI;

  core.numPublisherRestrictions = readBits(bits, offset, 12);
  offset += 12;
  core.remainingBits = bits.slice(offset);

  return core;
}

function parseDisclosedVendorsSegment(segment) {
  const bits = segmentToBits(segment);
  const disclosed = {
    segmentType: readBits(bits, 0, 3),
    maxVendorId: readBits(bits, 3, 16),
    isRangeEncoding: readBits(bits, 19, 1),
    totalBits: bits.length
  };
  disclosed.disclosedBits = bits.slice(20, 20 + disclosed.maxVendorId);
  disclosed.remainingBits = bits.slice(20 + disclosed.maxVendorId);
  return disclosed;
}

test('installs fallback APIs only when they are missing', () => {
  const { window } = createSandbox();
  assert.equal(typeof window.__tcfapi, 'function');
  assert.equal(typeof window._tcf_, 'object');
  assert.ok(Array.isArray(window._tcf_.TCFCallbacks));
});

test('does not overwrite an existing __tcfapi or _tcf_', () => {
  const realTcf = () => {};
  const realManager = { getPermissionSync: () => '1' };
  const { window } = createSandbox({
    existingTcf: realTcf,
    existingSchibsted: realManager
  });

  assert.equal(window.__tcfapi, realTcf);
  assert.equal(window._tcf_, realManager);
});

test('replaces configurable throwing consent getters', () => {
  const { window } = createSandbox({ throwingGetters: true });
  assert.equal(typeof window.__tcfapi, 'function');
  assert.equal(typeof window._tcf_, 'object');
});

test('ping responds asynchronously with loaded TCF metadata', async () => {
  const { window } = createSandbox();
  let calledSynchronously = false;
  let settled = false;

  const promise = new Promise((resolve) => {
    window.__tcfapi('ping', 2, (value, success) => {
      calledSynchronously = !settled;
      resolve({ value, success });
    });
  });

  settled = true;
  const { value, success } = await promise;

  assert.equal(calledSynchronously, false);
  assert.equal(success, true);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), {
    gdprApplies: true,
    cmpLoaded: true,
    cmpStatus: 'loaded',
    apiVersion: '2.2',
    gvlVersion: 100,
    tcfPolicyVersion: 4,
    cmpId: 0,
    cmpVersion: 1,
    displayStatus: 'hidden'
  });
});

test('addEventListener returns TCData with a valid no-consent string and can be removed', async () => {
  const { window } = createSandbox();

  const { value: tcData, success } = await new Promise((resolve) => {
    window.__tcfapi('addEventListener', 2, (value, ok) => resolve({ value, success: ok }));
  });

  assert.equal(success, true);
  assert.equal(tcData.eventStatus, 'tcloaded');
  assert.equal(tcData.cmpStatus, 'loaded');
  assert.equal(tcData.gdprApplies, true);
  assert.equal(tcData.tcString, EXPECTED_TC_STRING);
  assert.equal(tcData.tcfPolicyVersion, 4);
  assert.equal(tcData.cmpId, 0);
  assert.equal(tcData.cmpVersion, 1);
  assert.equal(tcData.publisherCountryCode, 'NO');
  assert.equal(typeof tcData.listenerId, 'number');
  assert.deepEqual(JSON.parse(JSON.stringify(tcData.purposeConsents)), {
    1: false, 2: false, 3: false, 4: false, 5: false, 6: false,
    7: false, 8: false, 9: false, 10: false, 11: false
  });
  assert.deepEqual(JSON.parse(JSON.stringify(tcData.vendorConsents)), {});
  assert.deepEqual(JSON.parse(JSON.stringify(tcData.publisherRestrictions)), {});
  assert.equal(tcData.purposeOneTreatment, false);
  assert.equal(tcData.isServiceSpecific, true);

  const removed = await new Promise((resolve) => {
    window.__tcfapi('removeEventListener', 2, resolve, tcData.listenerId);
  });
  assert.equal(removed, true);

  const removedAgain = await new Promise((resolve) => {
    window.__tcfapi('removeEventListener', 2, resolve, tcData.listenerId);
  });
  assert.equal(removedAgain, false);
});

test('getTCData, postRejectAll and unknown commands behave predictably', async () => {
  const { window } = createSandbox();

  const tcDataResult = await callTcf(window, 'getTCData', 2);
  assert.equal(tcDataResult.success, true);
  assert.equal(tcDataResult.value.tcString, EXPECTED_TC_STRING);
  assert.equal(tcDataResult.value.listenerId, undefined);

  const rejectResult = await callTcf(window, 'postRejectAll', 2);
  assert.equal(rejectResult.success, true);

  const unknownResult = await callTcf(window, 'notARealCommand', 2);
  assert.deepEqual(JSON.parse(JSON.stringify(unknownResult)), { value: null, success: false });

  assert.doesNotThrow(() => window.__tcfapi('ping', 2));
  assert.doesNotThrow(() => window.__tcfapi('getTCData', 2));
});

test('TC string is a valid TCF v2 string with zero consent and zero disclosed vendors', () => {
  const parts = EXPECTED_TC_STRING.split('.');
  assert.equal(parts.length, 2, 'expected core + disclosed vendors segments');

  const core = parseCoreSegment(parts[0]);
  assert.equal(core.version, 2);
  assert.equal(core.created, 17672256000);
  assert.equal(core.lastUpdated, 17672256000);
  assert.equal(core.cmpId, 0);
  assert.equal(core.cmpVersion, 1);
  assert.equal(core.consentScreen, 0);
  assert.equal(core.consentLanguage, 'NO');
  assert.equal(core.vendorListVersion, 100);
  assert.equal(core.tcfPolicyVersion, 4);
  assert.equal(core.isServiceSpecific, 1);
  assert.equal(core.useNonStandardTexts, 0);
  assert.equal(core.specialFeatureOptIns, '000000000000');
  assert.equal(core.purposesConsent, '0'.repeat(24));
  assert.equal(core.purposesLITransparency, '0'.repeat(24));
  assert.equal(core.purposeOneTreatment, 0);
  assert.equal(core.publisherCountryCode, 'NO');
  assert.equal(core.maxVendorIdConsent, 1);
  assert.equal(core.isRangeEncodingConsent, 0);
  assert.equal(core.vendorConsentBits, '0');
  assert.equal(core.maxVendorIdLI, 1);
  assert.equal(core.isRangeEncodingLI, 0);
  assert.equal(core.vendorLIBits, '0');
  assert.equal(core.numPublisherRestrictions, 0);
  assert.equal(core.remainingBits, '0'.repeat(core.remainingBits.length));
  assert.equal(core.totalBits % 6, 0);

  const disclosed = parseDisclosedVendorsSegment(parts[1]);
  assert.equal(disclosed.segmentType, 1);
  assert.equal(disclosed.maxVendorId, 1);
  assert.equal(disclosed.isRangeEncoding, 0);
  assert.equal(disclosed.disclosedBits, '0');
  assert.equal(disclosed.remainingBits, '0'.repeat(disclosed.remainingBits.length));
  assert.equal(disclosed.totalBits % 6, 0);
});

test('_tcf_ fallback reports denied consent and supports the methods the player calls', async () => {
  const { window } = createSandbox();
  const manager = window._tcf_;

  assert.equal(manager.getPermissionSync('CMP:advertising'), '0');
  assert.equal(manager.getPermissionSync('CMP:analytics'), '0');
  assert.equal(manager.getConsentedToAllSync(), false);
  assert.equal(await manager.getConsentedToAll(), false);

  const permission = await new Promise((resolve) => {
    manager.getPermission('CMP:advertising', resolve);
  });
  assert.equal(permission, '0');

  const subscribed = await new Promise((resolve) => {
    const unsubscribe = manager.subscribe('CMP:advertising', resolve);
    assert.equal(typeof unsubscribe, 'function');
  });
  assert.equal(subscribed, '0');
  assert.equal(typeof manager.subscribeAny(() => {}), 'function');

  const consentedToAll = await new Promise((resolve) => {
    manager.isConsentedToAll(resolve);
  });
  assert.equal(consentedToAll, false);

  const consents = manager.getCachedOrDefaultConsentsForPulse();
  assert.equal(consents.purposes.CMP_ADVERTISING.optIn, false);
  assert.equal(consents.purposes.CMP_ANALYTICS.optIn, false);
  assert.equal(consents.purposes.CMP_MARKETING.optIn, false);
  assert.equal(consents.purposes.CMP_PERSONALIZATION.optIn, false);

  let ready = false;
  await new Promise((resolve) => {
    manager.onTcfReady(() => {
      ready = true;
      resolve();
    });
  });
  assert.equal(ready, true);
  assert.doesNotThrow(() => manager.notify('CMP:advertising', '0'));
  assert.doesNotThrow(() => manager.showPrivacyManager());
});

test('a real CMP can overwrite the stub and ready events do not clobber it', async () => {
  const { window, fireDocument, fireWindow } = createSandbox();
  const realTcf = createWorkingTcf('REAL');
  const realManager = { real: true, getPermissionSync: () => '1' };

  window.__tcfapi = realTcf;
  window._tcf_ = realManager;
  assert.equal(window.__tcfapi, realTcf);
  assert.equal(window._tcf_, realManager);

  fireDocument('DOMContentLoaded');
  fireWindow('load');
  assert.equal(window.__tcfapi, realTcf);
  assert.equal(window._tcf_, realManager);

  // Longer than the whole probe sequence: the working CMP must stay.
  await wait(2400);
  assert.equal(window.__tcfapi, realTcf);
  assert.equal(window._tcf_, realManager);
});

test('replaces a dead Sourcepoint shim and Schibsted manager after the grace probes', async () => {
  const { window, fireDocument } = createSandbox();
  const deadTcf = createDeadSourcepointShim();
  const deadManager = createDeadSchibstedManager();

  // The page's inline CMP script overwrites our document_start fallback with
  // a queueing shim that never answers because the CMP script was blocked.
  window.__tcfapi = deadTcf;
  window._tcf_ = deadManager;
  fireDocument('DOMContentLoaded');

  // Still inside the grace period for a slow real CMP.
  assert.equal(window.__tcfapi, deadTcf);

  await wait(2600);
  assert.notEqual(window.__tcfapi, deadTcf);
  assert.notEqual(window._tcf_, deadManager);

  const ping = await callTcf(window, 'ping', 2);
  assert.equal(ping.success, true);
  assert.equal(ping.value.cmpLoaded, true);
  assert.equal(ping.value.cmpStatus, 'loaded');

  const listener = await callTcf(window, 'addEventListener', 2);
  assert.equal(listener.success, true);
  assert.equal(listener.value.eventStatus, 'tcloaded');
  assert.equal(listener.value.tcString, EXPECTED_TC_STRING);

  assert.equal(window._tcf_.getPermissionSync('CMP:advertising'), '0');
  assert.equal(window._tcf_.getConsentedToAllSync(), false);
});

test('keeps a real CMP that becomes ready during the grace period', async () => {
  const { window, fireDocument } = createSandbox();
  const realTcf = createWorkingTcf('LATE');
  const realManager = { real: true, getPermissionSync: () => '1' };

  window.__tcfapi = createDeadSourcepointShim();
  window._tcf_ = createDeadSchibstedManager();
  fireDocument('DOMContentLoaded');

  // A slow CMP replaces the dead shim while our probes are still waiting.
  setTimeout(() => {
    window.__tcfapi = realTcf;
    window._tcf_ = realManager;
  }, 300);

  await wait(1000);
  assert.equal(window.__tcfapi, realTcf);
  assert.equal(window._tcf_, realManager);

  await wait(1600);
  assert.equal(window.__tcfapi, realTcf);
  assert.equal(window._tcf_, realManager);
});

test('load check replaces a dead shim installed after DOMContentLoaded', async () => {
  const { window, fireDocument, fireWindow } = createSandbox();
  const deadTcf = createDeadSourcepointShim();
  const deadManager = createDeadSchibstedManager();

  fireDocument('DOMContentLoaded');

  // A late script swaps the working fallback for a dead shim.
  window.__tcfapi = deadTcf;
  window._tcf_ = deadManager;
  fireWindow('load');

  await wait(650);
  assert.notEqual(window.__tcfapi, deadTcf);
  assert.notEqual(window._tcf_, deadManager);

  const ping = await callTcf(window, 'ping', 2);
  assert.equal(ping.success, true);
  assert.equal(ping.value.cmpLoaded, true);
  assert.equal(window._tcf_.getPermissionSync('CMP:advertising'), '0');
});

test('ready events restore fallbacks that were removed by another script', () => {
  const domReadyEnv = createSandbox();
  delete domReadyEnv.window.__tcfapi;
  delete domReadyEnv.window._tcf_;
  domReadyEnv.fireDocument('DOMContentLoaded');
  assert.equal(typeof domReadyEnv.window.__tcfapi, 'function');
  assert.equal(typeof domReadyEnv.window._tcf_, 'object');

  const loadEnv = createSandbox();
  delete loadEnv.window.__tcfapi;
  delete loadEnv.window._tcf_;
  loadEnv.fireWindow('load');
  assert.equal(typeof loadEnv.window.__tcfapi, 'function');
  assert.equal(typeof loadEnv.window._tcf_, 'object');
});
