#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];

function fail(message) {
  errors.push(message);
}

function readJson(relativePath) {
  const fullPath = path.join(ROOT, relativePath);
  try {
    return JSON.parse(readFileSync(fullPath, 'utf8'));
  } catch (error) {
    fail(`${relativePath}: ${error.message}`);
    return null;
  }
}

function fileExists(relativePath) {
  return existsSync(path.join(ROOT, relativePath));
}

const manifest = readJson('manifest.json');
const rules = readJson('rules.json');

if (manifest) {
  if (manifest.manifest_version !== 3) {
    fail('manifest.json: manifest_version must be 3');
  }

  if (!manifest.name || !manifest.version) {
    fail('manifest.json: name and version are required');
  }

  const minMajor = Number.parseInt(manifest.minimum_chrome_version || '0', 10);
  if (!Number.isInteger(minMajor) || minMajor < 119) {
    fail('manifest.json: minimum_chrome_version must be at least 119');
  }

  if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes('declarativeNetRequest')) {
    fail('manifest.json: declarativeNetRequest permission is required');
  }

  const ruleResources = manifest.declarative_net_request?.rule_resources;
  if (!Array.isArray(ruleResources) || ruleResources.length === 0) {
    fail('manifest.json: declarative_net_request.rule_resources is required');
  } else {
    for (const resource of ruleResources) {
      if (!resource.id || !resource.path) {
        fail('manifest.json: each rule resource needs id and path');
        continue;
      }
      if (!fileExists(resource.path)) {
        fail(`manifest.json: rule resource not found: ${resource.path}`);
      }
    }
    if (!ruleResources.some((resource) => resource.enabled && resource.path === 'rules.json')) {
      fail('manifest.json: an enabled rule resource for rules.json is required');
    }
  }

  const hostPermissions = Array.isArray(manifest.host_permissions)
    ? manifest.host_permissions
    : [];

  function patternCoversHost(pattern, host) {
    const match = /^[^:]+:\/\/([^/]+)\//.exec(pattern);
    if (!match) return false;
    const patternHost = match[1].toLowerCase();
    const target = host.toLowerCase();

    if (patternHost === '*') return true;
    if (patternHost.startsWith('*.')) {
      const base = patternHost.slice(2);
      return target === base || target.endsWith(`.${base}`);
    }
    return patternHost === target;
  }

  function hostIsCovered(host) {
    return hostPermissions.some((pattern) => patternCoversHost(pattern, host));
  }

  for (const initiator of ['vg.no', 'www.vg.no', 'tv.vg.no', 'vgtv.no', 'www.vgtv.no']) {
    if (!hostIsCovered(initiator)) {
      fail(`manifest.json: host_permissions does not cover initiator ${initiator}`);
    }
  }

  const contentScripts = Array.isArray(manifest.content_scripts)
    ? manifest.content_scripts
    : [];

  for (const contentScript of contentScripts) {
    for (const script of contentScript.js || []) {
      if (!fileExists(script)) {
        fail(`manifest.json: content script not found: ${script}`);
      }
    }
    for (const matchPattern of contentScript.matches || []) {
      if (!/^https:\/\/\*\.(vg\.no|vgtv\.no)\/\*$/.test(matchPattern)) {
        fail(`manifest.json: unexpected content script match pattern: ${matchPattern}`);
      }
    }
  }

  const pageWorld = contentScripts.find((entry) => (entry.js || []).includes('page-world.js'));
  if (!pageWorld) {
    fail('manifest.json: page-world.js content script is missing');
  } else {
    if (pageWorld.world !== 'MAIN') {
      fail('manifest.json: page-world.js must run in world: MAIN');
    }
    if (pageWorld.run_at !== 'document_start') {
      fail('manifest.json: page-world.js must run at document_start');
    }
    if (!pageWorld.all_frames) {
      fail('manifest.json: page-world.js must run in all_frames');
    }
  }

  const domScript = contentScripts.find((entry) => (entry.js || []).includes('content.js'));
  if (!domScript) {
    fail('manifest.json: content.js content script is missing');
  } else {
    if (domScript.world && domScript.world !== 'ISOLATED') {
      fail('manifest.json: content.js should run in the isolated world');
    }
    if (domScript.run_at !== 'document_start') {
      fail('manifest.json: content.js must run at document_start');
    }
    if (!domScript.all_frames) {
      fail('manifest.json: content.js must run in all_frames');
    }
  }

  const webAccessibleResources = new Set();
  for (const entry of manifest.web_accessible_resources || []) {
    for (const resource of entry.resources || []) {
      const normalized = resource.replace(/^\/+/, '');
      webAccessibleResources.add(normalized);
      if (!fileExists(normalized)) {
        fail(`manifest.json: web accessible resource not found: ${normalized}`);
      }
    }
  }

  const validResourceTypes = new Set([
    'main_frame',
    'sub_frame',
    'stylesheet',
    'script',
    'image',
    'font',
    'object',
    'xmlhttprequest',
    'ping',
    'csp_report',
    'media',
    'websocket',
    'webtransport',
    'webbundle',
    'other'
  ]);

  // Never let this extension's rules touch the page navigation or content media.
  const forbiddenResourceTypes = new Set(['main_frame', 'sub_frame', 'media']);
  const seenIds = new Set();

  function extractHostFromUrlFilter(urlFilter) {
    if (!urlFilter.startsWith('||')) return null;
    const rest = urlFilter.slice(2);
    const match = /^[A-Za-z0-9.-]+/.exec(rest);
    return match ? match[0].toLowerCase() : null;
  }

  function extractHostFromRegexFilter(regexFilter) {
    const schemeMatch = /^\^(https\?|https|http):\/\//.exec(regexFilter);
    if (!schemeMatch) return null;

    const rest = regexFilter.slice(schemeMatch[0].length);
    let host = '';

    for (let index = 0; index < rest.length; index += 1) {
      const character = rest[index];

      if (character === '\\') {
        const next = rest[index + 1];
        if (next === '.') {
          host += '.';
          index += 1;
          continue;
        }
        if (next === '-') {
          host += '-';
          index += 1;
          continue;
        }
        return null;
      }

      if (character === '/' || character === ':' || character === '?' || character === '^' || character === '$') {
        break;
      }

      if (!/[A-Za-z0-9.-]/.test(character)) return null;
      host += character;
    }

    return host ? host.toLowerCase() : null;
  }

  function validateRegexFilter(filter, ruleLabel) {
    try {
      new RegExp(filter);
    } catch (error) {
      fail(`${ruleLabel}: regexFilter does not compile: ${error.message}`);
      return;
    }

    if (/\(\?[=!<]/.test(filter)) {
      fail(`${ruleLabel}: regexFilter uses lookaround, which RE2 does not support`);
    }
    if (/\\[1-9]/.test(filter)) {
      fail(`${ruleLabel}: regexFilter uses a backreference, which RE2 does not support`);
    }
  }

  if (Array.isArray(rules)) {
    rules.forEach((rule, index) => {
      const ruleLabel = `rules.json[${index}]${rule && rule.id !== undefined ? ` (id ${rule.id})` : ''}`;

      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
        fail(`${ruleLabel}: rule must be an object`);
        return;
      }

      if (!Number.isInteger(rule.id) || rule.id < 1) {
        fail(`${ruleLabel}: id must be a positive integer`);
      } else if (seenIds.has(rule.id)) {
        fail(`${ruleLabel}: duplicate id ${rule.id}`);
      } else {
        seenIds.add(rule.id);
      }

      if (!Number.isInteger(rule.priority) || rule.priority < 1) {
        fail(`${ruleLabel}: priority must be a positive integer`);
      }

      if (rule.action?.type !== 'redirect') {
        fail(`${ruleLabel}: action.type must be "redirect" (blocking is not allowed)`);
      }

      const extensionPath = rule.action?.redirect?.extensionPath;
      if (typeof extensionPath !== 'string' || !extensionPath.startsWith('/')) {
        fail(`${ruleLabel}: action.redirect.extensionPath must start with "/"`);
      } else {
        const normalizedTarget = extensionPath.replace(/^\/+/, '');
        if (normalizedTarget.includes('..')) {
          fail(`${ruleLabel}: invalid redirect target ${extensionPath}`);
        }
        if (!fileExists(normalizedTarget)) {
          fail(`${ruleLabel}: redirect target file not found: ${extensionPath}`);
        }
        if (!webAccessibleResources.has(normalizedTarget)) {
          fail(`${ruleLabel}: redirect target is not declared in web_accessible_resources: ${extensionPath}`);
        }
      }

      if (rule.action?.redirect?.url || rule.action?.redirect?.regexSubstitution) {
        fail(`${ruleLabel}: only extensionPath redirects are allowed in this extension`);
      }

      const condition = rule.condition;
      if (!condition || typeof condition !== 'object') {
        fail(`${ruleLabel}: condition is required`);
        return;
      }

      if (!Array.isArray(condition.initiatorDomains) || condition.initiatorDomains.length === 0) {
        fail(`${ruleLabel}: initiatorDomains is required`);
      } else {
        for (const domain of ['vg.no', 'vgtv.no']) {
          if (!condition.initiatorDomains.includes(domain)) {
            fail(`${ruleLabel}: initiatorDomains must include ${domain}`);
          }
        }
      }

      if (!Array.isArray(condition.resourceTypes) || condition.resourceTypes.length === 0) {
        fail(`${ruleLabel}: resourceTypes is required`);
      } else {
        for (const type of condition.resourceTypes) {
          if (!validResourceTypes.has(type)) {
            fail(`${ruleLabel}: unknown resource type: ${type}`);
          }
          if (forbiddenResourceTypes.has(type)) {
            fail(`${ruleLabel}: resource type ${type} is forbidden by this extension's safety guardrails`);
          }
        }
      }

      const hasUrlFilter = typeof condition.urlFilter === 'string';
      const hasRegexFilter = typeof condition.regexFilter === 'string';

      if (hasUrlFilter === hasRegexFilter) {
        fail(`${ruleLabel}: condition must contain exactly one of urlFilter or regexFilter`);
        return;
      }

      let requestHost = null;

      if (hasUrlFilter) {
        if (condition.urlFilter.trim() === '') {
          fail(`${ruleLabel}: urlFilter must not be empty`);
        }
        requestHost = extractHostFromUrlFilter(condition.urlFilter);
      } else {
        validateRegexFilter(condition.regexFilter, ruleLabel);
        requestHost = extractHostFromRegexFilter(condition.regexFilter);
      }

      if (!requestHost) {
        fail(`${ruleLabel}: could not determine the request host from the URL filter`);
      } else if (!hostIsCovered(requestHost)) {
        fail(`${ruleLabel}: host_permissions does not cover request host ${requestHost}`);
      }
    });
  } else if (rules) {
    fail('rules.json: top level must be an array');
  }

  const surrogateChecks = [
    {
      file: 'surrogates/empty-vast.xml',
      includes: ['<VAST version="4.2"', 'xmlns="http://www.iab.com/VAST"'],
      excludes: ['<Ad>', '<Ad ']
    },
    {
      file: 'surrogates/empty-vmap.xml',
      includes: ['<vmap:VMAP', 'version="1.0"', 'xmlns:vmap="http://www.iab.net/videosuite/vmap"'],
      excludes: ['<vmap:AdBreak']
    },
    {
      file: 'surrogates/noop.js',
      includes: [],
      excludes: []
    }
  ];

  for (const check of surrogateChecks) {
    if (!fileExists(check.file)) {
      fail(`surrogate missing: ${check.file}`);
      continue;
    }
    const content = readFileSync(path.join(ROOT, check.file), 'utf8');
    for (const needle of check.includes) {
      if (!content.includes(needle)) fail(`${check.file}: expected to include ${needle}`);
    }
    for (const needle of check.excludes) {
      if (content.includes(needle)) fail(`${check.file}: must not include ${needle}`);
    }
  }

  for (const jsFile of ['page-world.js', 'content.js', 'surrogates/noop.js']) {
    if (!fileExists(jsFile)) continue;
    const result = spawnSync(process.execPath, ['--check', path.join(ROOT, jsFile)], {
      encoding: 'utf8'
    });
    if (result.status !== 0) {
      fail(`${jsFile}: syntax check failed: ${(result.stderr || '').trim()}`);
    }
  }
}

if (errors.length > 0) {
  console.error(`Validation failed with ${errors.length} error(s):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(`Validation passed: manifest.json, rules.json (${rules.length} redirect rules), surrogates, and JS syntax.`);
