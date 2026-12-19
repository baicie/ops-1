/**
 * Legacy `@opsweave/platform-client/api` entry.
 *
 * The implementation lives in `core/transport.ts` so a non-React host can import
 * the request layer without loading this package's React entries. Existing
 * callers keep the same named exports and signatures.
 */
export { ApiError, api, newIdempotencyKey, setCsrfToken } from './core/transport';
export type { EvidenceText, Transport, TransportOptions } from './core/transport';
