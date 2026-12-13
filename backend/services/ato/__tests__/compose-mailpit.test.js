// R7: Mailpit is the only Docker change: a pinned tag, SMTP 1025 and UI 8025 bound to 127.0.0.1, a healthcheck.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const yml = readFileSync(new URL('../../../../docker-compose.yml', import.meta.url), 'utf8');
const services = () => [...yml.slice(yml.indexOf('\nservices:'), yml.indexOf('\nvolumes:')).matchAll(/\n {2}([a-z][a-z0-9_-]*):\n/g)].map(m => m[1]);
const block = (name) => { const m = yml.match(new RegExp(`\\n {2}${name}:\\n([\\s\\S]*?)(?=\\n {2}[a-z][a-z0-9_-]*:\\n|\\nvolumes:)`)); return m ? m[1] : null; };

describe('mailpit service', () => {
  it('pinned tag, loopback-only SMTP and UI, healthcheck', () => {
    const b = block('mailpit');
    expect(b).not.toBeNull();
    expect(b).toMatch(/image: axllent\/mailpit:v1\.34\.1\n/);
    expect(b).toContain('"127.0.0.1:1025:1025"');
    expect(b).toContain('"127.0.0.1:8025:8025"');
    expect(b).toMatch(/healthcheck:\n\s+test: \["CMD", "\/mailpit", "readyz"\]/);
  });
  it('is the only addition: Mailpit is the 17th service, nothing else bound to loopback', () => {
    expect(services()).toContain('mailpit');
    expect(services()).toHaveLength(17);
    expect((yml.match(/127\.0\.0\.1:/g) || []).length).toBe(2);
  });
});
