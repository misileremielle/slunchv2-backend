import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import Elysia from 'elysia';
import { rateLimit } from 'elysia-rate-limit';
import { clientIpKeyGenerator, getClientIp, isLoopback } from './client-ip';

const withXff = (value?: string) => new Request('http://localhost/', { headers: value === undefined ? {} : { 'X-Forwarded-For': value } });

describe('isLoopback', () => {
  it('accepts loopback addresses', () => {
    for (const address of ['127.0.0.1', '127.0.1.1', '::1', '::ffff:127.0.0.1']) expect(isLoopback(address)).toBe(true);
  });

  it('rejects other addresses', () => {
    for (const address of [undefined, '', '211.219.106.17', '::ffff:211.219.106.17', '2001:db8::1', '127.example.com']) expect(isLoopback(address)).toBe(false);
  });
});

describe('getClientIp', () => {
  it('reads X-Forwarded-For from the local proxy', () => {
    expect(getClientIp(withXff('211.219.106.17'), '127.0.0.1')).toBe('211.219.106.17');
    expect(getClientIp(withXff('2001:db8::1'), '::1')).toBe('2001:db8::1');
  });

  it('takes the entry the proxy appended, not the forgeable ones before it', () => {
    expect(getClientIp(withXff('1.1.1.1, 211.219.106.17'), '127.0.0.1')).toBe('211.219.106.17');
  });

  it('falls back to the socket address without a usable header', () => {
    expect(getClientIp(withXff(), '127.0.0.1')).toBe('127.0.0.1');
    expect(getClientIp(withXff(''), '127.0.0.1')).toBe('127.0.0.1');
    expect(getClientIp(withXff('not-an-ip'), '127.0.0.1')).toBe('127.0.0.1');
  });

  it('ignores X-Forwarded-For from clients that are not the local proxy', () => {
    expect(getClientIp(withXff('1.1.1.1'), '211.219.106.17')).toBe('211.219.106.17');
  });

  it('returns undefined without a socket address', () => {
    expect(getClientIp(withXff('1.1.1.1'), undefined)).toBeUndefined();
  });
});

describe('clientIpKeyGenerator', () => {
  it('uses a constant key when the server is unknown', async () => {
    expect(await clientIpKeyGenerator(withXff('1.1.1.1') as any, null, {})).toBe('unknown');
  });
});

describe('rate limit behind the local proxy', () => {
  const MAX = 2;
  const server = new Elysia().use(rateLimit({ max: MAX, duration: 60_000, generator: clientIpKeyGenerator })).get('/', () => 'ok');
  let base: string;

  beforeAll(() => {
    server.listen({ port: 0, hostname: '127.0.0.1' });
    base = `http://127.0.0.1:${server.server!.port}/`;
  });

  afterAll(() => server.stop(true));

  const hit = async (xff?: string) => (await fetch(base, { headers: xff ? { 'X-Forwarded-For': xff } : {} })).status;

  it('gives each forwarded client its own bucket', async () => {
    for (let i = 0; i < MAX; i++) expect(await hit('203.0.113.1')).toBe(200);
    expect(await hit('203.0.113.1')).toBe(429);

    expect(await hit('203.0.113.2')).toBe(200);
    expect(await hit('1.1.1.1, 203.0.113.2')).toBe(200);
    expect(await hit('203.0.113.2')).toBe(429);
  });

  it('puts requests without X-Forwarded-For in the socket address bucket', async () => {
    for (let i = 0; i < MAX; i++) expect(await hit()).toBe(200);
    expect(await hit()).toBe(429);
    expect(await hit('203.0.113.3')).toBe(200);
  });
});
