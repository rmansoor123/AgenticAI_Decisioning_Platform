// backend/services/kya/__tests__/helpers/hijack-config.js — fixed hijack values for tests of behaviour: the calibration may
// change the active ones.
import { HIJACK_CONFIG } from '../../hijack.js';

export const FIXED_HIJACK_CONFIG = Object.freeze({ ...HIJACK_CONFIG, version: 'kya-hijack-v1', pageThreshold: 0.7, reviewFromLevel: 2 });
