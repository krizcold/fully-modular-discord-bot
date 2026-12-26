import crypto from 'crypto';

/** Whether two secrets are equal, compared as fixed-width digests so that the length itself is not an oracle. */
export function sameSecret(given: string, expected: string): boolean {
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(given).digest(),
    crypto.createHash('sha256').update(expected).digest(),
  );
}
