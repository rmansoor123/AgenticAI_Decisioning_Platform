// Review Task 7 Important #1: the ATO producer/consumer topic must be the privacy guard's topic (a rename cannot desync).
import { describe, it, expect } from 'vitest';
import { AUTH_TOPIC } from '../constants.js';
import { isPrivateTopic, AUTH_EVENTS_TOPIC, PRIVATE_TOPICS } from '../../../streaming/private-topics.js';

describe('ATO topic privacy', () => {
  it('the ATO auth topic is a private (never WS-bridged) topic', () => {
    expect(isPrivateTopic(AUTH_TOPIC)).toBe(true);
  });
  it('AUTH_TOPIC is derived from the streaming private-topics module (single source)', () => {
    expect(AUTH_EVENTS_TOPIC).toBe('auth.events');
    expect(AUTH_TOPIC).toBe(AUTH_EVENTS_TOPIC);
    expect(PRIVATE_TOPICS).toContain(AUTH_EVENTS_TOPIC);
  });
});
