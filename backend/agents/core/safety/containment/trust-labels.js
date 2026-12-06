// backend/agents/core/safety/containment/trust-labels.js
/**
 * Trust labels — provenance metadata for data entering an agent's context.
 * Labels are non-enumerable so they never leak into prompts or JSON payloads.
 */
import { TRUST, TRUST_RANK } from '../constants.js';

export function attachTrust(target, { level, source, fields = {} }) {
  if (target && typeof target === 'object') {
    Object.defineProperty(target, '_trust', { value: { level, source, fields }, enumerable: false, configurable: true, writable: true });
  }
  return target;
}

export function getTrust(target) {
  return target?._trust?.level || TRUST.UNTRUSTED;
}

export function lowestTrust(...levels) {
  const flat = levels.flat().filter(Boolean);
  if (flat.length === 0) return TRUST.UNTRUSTED;
  return flat.reduce((low, level) => (TRUST_RANK[level] < TRUST_RANK[low] ? level : low), TRUST.TRUSTED);
}

function tokens(path) {
  return path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
}

export function getAt(obj, path) {
  let cur = obj;
  for (const key of tokens(path)) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[key];
  }
  return cur;
}

export function setAt(obj, path, value) {
  const keys = tokens(path);
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] === null || typeof cur[keys[i]] !== 'object') return false;
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
  return true;
}

export function expandPath(obj, spec) {
  const parts = spec.replace(/\[\]/g, '.[]').split('.').filter(Boolean);
  const out = [];
  const walk = (node, i, prefix) => {
    if (node === null || node === undefined) return;
    if (i === parts.length) { out.push(prefix); return; }
    const part = parts[i];
    if (part === '[]') {
      if (!Array.isArray(node)) return;
      node.forEach((item, idx) => walk(item, i + 1, `${prefix}[${idx}]`));
      return;
    }
    if (typeof node !== 'object' || !(part in node)) return;
    walk(node[part], i + 1, prefix ? `${prefix}.${part}` : part);
  };
  walk(obj, 0, '');
  return out;
}

export function findFreeText(obj, { minWords = 6, minChars = 120, exclude = [] } = {}) {
  const out = [];
  const walk = (node, prefix, key) => {
    if (typeof node === 'string') {
      if (exclude.includes(key)) return;
      const words = node.trim().split(/\s+/).filter(Boolean).length;
      if (words >= minWords || node.length >= minChars) out.push(prefix);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${prefix}[${idx}]`, key));
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) walk(v, prefix ? `${prefix}.${k}` : k, k);
    }
  };
  walk(obj, '', null);
  return out;
}
