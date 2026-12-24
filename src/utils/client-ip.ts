import { isIP } from 'node:net';
import type { Generator } from 'elysia-rate-limit';

/**
 * Whether the TCP peer is on this machine, i.e. the local reverse proxy (Caddy).
 * Only such peers are trusted to set X-Forwarded-For.
 */
export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const ip = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return ip === '::1' || (isIP(ip) === 4 && ip.startsWith('127.'));
}

/**
 * The real client IP of a request.
 *
 * Behind the local proxy, the TCP peer is always 127.0.0.1, so the client IP is read from
 * X-Forwarded-For. The rightmost entry is the one the proxy itself added; entries to its left
 * come from the client and can be forged. Requests that did not come through the local proxy
 * keep their socket address, so a direct client can't pick its own rate-limit key.
 */
export function getClientIp(request: Request, socketAddress: string | undefined): string | undefined {
  if (isLoopback(socketAddress)) {
    const forwarded = request.headers.get('x-forwarded-for')?.split(',').pop()?.trim();
    if (forwarded && isIP(forwarded) !== 0) return forwarded;
  }
  return socketAddress;
}

/** elysia-rate-limit key generator: one bucket per client IP. */
export const clientIpKeyGenerator: Generator = (request, server) => {
  return getClientIp(request, server?.requestIP(request)?.address ?? undefined) ?? 'unknown';
};
