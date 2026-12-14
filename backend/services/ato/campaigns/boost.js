// backend/services/ato/campaigns/boost.js
/** Campaign-infrastructure boost (spec §10; plan ATO-4 ruling 15). Declarative (config/ato-campaign-v1.json, versioned),
 *  label-blind, applied by prevention at decision time only. capBand is validated below high, so the boost can never make
 *  an event high; raiseTypes with a hit are at least grey (the step-up and payout-hold rules fire at grey). */
import { BAND_RANK } from '../../../agents/core/account-security/bands.js';
import { bandFor } from '../../../agents/core/account-security/scorer.js';
import { CAMPAIGN_CONFIG } from './config.js';

/** Note: like applyWatch, it can re-raise a reviewer-cleared event to grey; there is no second review. */
export function applyCampaign({ band, reasons }, { hits = [], type, score, bands, config = CAMPAIGN_CONFIG }) {
  const kinds = [...new Set((hits || []).filter(k => config.boost.kinds.includes(k)))].sort();
  if (!kinds.length) return { band, reasons, campaignVersion: null, campaignHits: [] };
  const boosted = bandFor(Math.min(100, (Number(score) || 0) + config.boost.points), false, bands);
  const capped = BAND_RANK[boosted] > BAND_RANK[config.boost.capBand] ? config.boost.capBand : boosted;
  let next = BAND_RANK[capped] > BAND_RANK[band] ? capped : band;
  if (config.boost.raiseTypes.includes(type) && BAND_RANK[next] < BAND_RANK.grey) next = 'grey';
  return { band: next, reasons: [...reasons, ...kinds.map(k => `campaign_infra_${k}`), ...(next !== band ? ['campaign_boost'] : [])], campaignVersion: config.version, campaignHits: kinds };
}
