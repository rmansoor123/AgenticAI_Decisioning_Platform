// backend/services/ato/watch.js
/** Post-recovery watch boost (plan ATO-3 ruling 11; spec §8 unlock). Declarative (config/ato-watch-v1.json, versioned),
 *  label-blind, applied by prevention at decision time. The boost is capped below high by validation, so benign high
 *  cannot rise above what calibration v4 accepted; sensitive changes step up. */
import { readFileSync } from 'fs';
import { BAND_RANK } from '../../agents/core/account-security/bands.js';
import { bandFor } from '../../agents/core/account-security/scorer.js';
import { AUTH_EVENT_TYPES } from '../../agents/core/account-security/event-types.js';
import { deepFreeze } from './constants.js';

const CONFIG_URL = new URL('./config/ato-watch-v1.json', import.meta.url);
const bad = (why) => Object.assign(new Error(`invalid watch config: ${why}`), { code: 'watch_config_invalid' });

export function validateWatchConfig(c) {
  if (!c || typeof c.version !== 'string' || !c.version) throw bad('version');
  if (!(Number.isFinite(c.boostPoints) && c.boostPoints >= 0 && c.boostPoints <= 30)) throw bad('boostPoints');
  if (!Object.hasOwn(BAND_RANK, c.capBand) || BAND_RANK[c.capBand] >= BAND_RANK.high) throw bad('capBand must be below high');
  if (!Array.isArray(c.stepUpTypes) || c.stepUpTypes.some(t => !AUTH_EVENT_TYPES.includes(t))) throw bad('stepUpTypes');
  if (c.stepUpTypes.length && BAND_RANK[c.capBand] < BAND_RANK.grey) throw bad('capBand must be at least grey while stepUpTypes is non-empty (the step-up floor is grey)');
  return c;
}

export function loadWatchConfig(url = CONFIG_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('watch config is not readable JSON', { cause: err }), { code: 'watch_config_parse' }); }
  return deepFreeze(validateWatchConfig(parsed));
}
export const WATCH_CONFIG = loadWatchConfig();

export const isWatched = (watchUntil, ts) => typeof watchUntil === 'string' && watchUntil !== '' && typeof ts === 'string' && ts !== '' && ts < watchUntil;

export function applyWatch({ band, reasons }, { watched, type, score, bands, config = WATCH_CONFIG }) {
  if (!watched) return { band, reasons, watchVersion: null };
  const boosted = bandFor(Math.min(100, (Number(score) || 0) + config.boostPoints), false, bands);
  const capped = BAND_RANK[boosted] > BAND_RANK[config.capBand] ? config.capBand : boosted;
  let next = BAND_RANK[capped] > BAND_RANK[band] ? capped : band;
  if (config.stepUpTypes.includes(type) && BAND_RANK[next] < BAND_RANK.grey) next = 'grey';
  return { band: next, reasons: [...reasons, 'watch_active', ...(next !== band ? ['watch_boost'] : [])], watchVersion: config.version };
}
