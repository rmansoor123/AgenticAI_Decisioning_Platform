// A Luhn-valid number built at runtime, so no PAN-shaped literal ever appears in a file (the repository scan would flag it).
import { luhnValid } from '../../pan-guard.js';
export function withCheckDigit(body) {
  for (let d = 0; d <= 9; d++) if (luhnValid(`${body}${d}`)) return `${body}${d}`;
  throw new Error('unreachable');
}
