// Static import scanner shared by the account-security boundary test and the ATO label wall (services/ato).
import { readdirSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

export function listSourceFiles(dir, { exclude = [] } = {}) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      if (name === 'node_modules' || name === '__tests__') continue;
      if (exclude.some(x => p === x || p.startsWith(x + path.sep))) continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(m?js|json)$/.test(name)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"`]([^'"`]+)['"`]/g;
export function findImports(source) {
  return [...String(source).matchAll(SPEC)].map(m => m[1]);
}

export function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  return path.resolve(path.dirname(fromFile), specifier);
}
