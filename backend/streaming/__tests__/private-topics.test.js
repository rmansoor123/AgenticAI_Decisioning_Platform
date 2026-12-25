// Plan ATO-1 ruling 5: identity events must never reach the WebSocket bus (the gateway forwards every bus event to every client).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const published = vi.hoisted(() => []);
const kafka = vi.hoisted(() => ({ created: [], eachMessage: {} }));
vi.mock('../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { published.push({ type, data }); } }) }));
vi.mock('kafkajs', () => ({
  logLevel: { WARN: 4 },
  Kafka: class {
    producer() { return { connect: async () => {}, send: async () => [{ partition: 0, offset: '1' }], disconnect: async () => {} }; }
    admin() { return { connect: async () => {}, listTopics: async () => [], createTopics: async ({ topics }) => { kafka.created.push(...topics.map(t => t.topic)); }, disconnect: async () => {} }; }
    consumer({ groupId }) { return { connect: async () => {}, subscribe: async () => {}, run: async ({ eachMessage }) => { kafka.eachMessage[groupId] = eachMessage; }, disconnect: async () => {} }; }
  }
}));

const { PRIVATE_TOPICS, isPrivateTopic } = await import('../private-topics.js');
const { KafkaStreamEngine } = await import('../kafka-stream-engine.js');
const { getStreamEngine } = await import('../stream-engine.js');
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
const msg = (value) => ({ partition: 0, message: { value: Buffer.from(JSON.stringify(value)), offset: '0', key: Buffer.from('SLR-1'), timestamp: String(Date.now()) } });

beforeEach(() => { published.length = 0; });

describe('private topics', () => {
  it('auth.events, the three payments topics and the two KYA topics are private', () => {
    expect(PRIVATE_TOPICS).toEqual(['auth.events', 'payments.checkout', 'payments.issuer', 'payments.disputes', 'kya.requests', 'kya.registry']);
    for (const t of PRIVATE_TOPICS) expect(isPrivateTopic(t)).toBe(true);
    expect(isPrivateTopic('risk.events')).toBe(false);
  });

  it('KafkaStreamEngine creates auth.events at connect and never bridges it on produce', async () => {
    const engine = new KafkaStreamEngine();
    await engine.connect();
    expect(kafka.created).toContain('auth.events');
    await engine.produce('auth.events', 'SLR-1', { ip: '198.19.0.1', userAgent: 'x' });
    expect(published).toEqual([]);
    await engine.produce('risk.events', 'SLR-1', { a: 1 });
    expect(published.map(p => p.type)).toEqual(['risk:event']);   // control: public topics still bridge
  });

  it('KafkaStreamEngine never bridges consumed auth.events messages, but still buffers them for poll()', async () => {
    const engine = new KafkaStreamEngine();
    await engine.connect();
    const priv = engine.createConsumerGroup('g-priv', 'auth.events');
    const pub = engine.createConsumerGroup('g-pub', 'risk.events');
    await tick();
    await kafka.eachMessage['g-priv-auth-events']({ topic: 'auth.events', ...msg({ ip: '198.19.0.1' }) });
    expect(published).toEqual([]);
    expect(priv.poll('c', 10).map(m => m.value)).toEqual([{ ip: '198.19.0.1' }]);
    await kafka.eachMessage['g-pub-risk-events']({ topic: 'risk.events', ...msg({ a: 1 }) });
    expect(published.map(p => p.type)).toEqual(['risk:event']);
    expect(pub.poll('c', 10)).toHaveLength(1);
  });

  it('KafkaStreamEngine creates the payments topics at connect and never bridges them (produce and consume)', async () => {
    const engine = new KafkaStreamEngine();
    await engine.connect();
    for (const t of ['payments.checkout', 'payments.issuer', 'payments.disputes']) expect(kafka.created).toContain(t);
    await engine.produce('payments.checkout', 'BYR-X', { ip: '100.72.0.1' });
    const g = engine.createConsumerGroup('g-pay', 'payments.issuer');
    await tick();
    await kafka.eachMessage['g-pay-payments-issuer']({ topic: 'payments.issuer', ...msg({ decision: 'approved' }) });
    expect(published).toEqual([]);
    expect(g.poll('c', 10).map(m => m.value)).toEqual([{ decision: 'approved' }]);
  });

  it('the in-process engine has the topic and does not bridge it', () => {
    const engine = getStreamEngine();
    engine.produce('auth.events', 'SLR-1', { ip: '198.19.0.1' });
    expect(published).toEqual([]);
    engine.produce('risk.events', 'SLR-1', { a: 1 });
    expect(published.map(p => p.type)).toEqual(['risk:event']);
  });

  it('the in-process engine does not bridge payments.checkout either', () => {
    const engine = getStreamEngine();
    engine.produce('payments.checkout', 'BYR-X', { ip: '100.72.0.1' });
    expect(published).toEqual([]);
  });

  it('the in-process engine delivers auth.events to its consumer group via poll() without publishing to the bus', () => {
    const engine = getStreamEngine();
    const group = engine.createConsumerGroup('g-priv-mem', 'auth.events');
    group.addConsumer('c1');
    engine.produce('auth.events', 'SLR-2', { ip: '198.19.0.2' });
    const got = group.poll('c1', 100).map(m => m.value);
    expect(got).toContainEqual({ ip: '198.19.0.2' });
    expect(published).toEqual([]);
  });
});
