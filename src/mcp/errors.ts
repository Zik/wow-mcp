import { HTTPError, ParseError, RequestError, TimeoutError } from 'got';
import { ZodError } from 'zod';

/** Only use fixed, user-facing guidance here. Never interpolate caller input. */
export class ToolInputError extends Error {
  constructor(readonly publicMessage: string) {
    super(publicMessage);
  }
}

interface ErrorDetails {
  code: string;
  message: string;
  retryable: boolean;
  statusCode?: number;
  retryAfterSeconds?: number;
}

// got preserves Node/OpenSSL verification codes on RequestError.code.
const certificateErrors = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_CERT_ALTNAME_FORMAT',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED',
  'CERT_REJECTED', 'CERT_UNTRUSTED', 'CERT_SIGNATURE_FAILURE',
  'CERT_CHAIN_TOO_LONG', 'INVALID_CA', 'INVALID_PURPOSE', 'PATH_LENGTH_EXCEEDED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
]);

function retryAfterSeconds(value: string | undefined): number | undefined {
  if (!value) return;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  // Date.parse also accepts inputs like "-1" and "1.5". Require an HTTP date.
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== value) return;
  return Math.max(0, Math.ceil((date.getTime() - Date.now()) / 1000));
}

function describeHttpError(statusCode: number): ErrorDetails {
  switch (statusCode) {
    case 401:
      return { statusCode, code: 'UPSTREAM_AUTH', retryable: false,
        message: 'Blizzard rejected authentication. Ask the server operator to check the Blizzard credentials.' };
    case 403:
      return { statusCode, code: 'FORBIDDEN', retryable: false,
        message: 'Blizzard denied access to this resource. Check the required permissions.' };
    case 404:
      return { statusCode, code: 'NOT_FOUND', retryable: false,
        message: 'Blizzard could not find this resource. Check the region and resource identifiers.' };
    case 408:
      return { statusCode, code: 'TIMEOUT', retryable: true, message: 'The Blizzard request timed out.' };
    case 429:
      return { statusCode, code: 'RATE_LIMITED', retryable: true, message: 'Blizzard rate limit reached.' };
    default:
      if (statusCode >= 500 && statusCode < 600) {
        return { statusCode, code: 'UPSTREAM_UNAVAILABLE', retryable: statusCode !== 501 && statusCode !== 505,
          message: 'Blizzard returned a server error.' };
      }
      return { statusCode, code: 'UPSTREAM_HTTP_ERROR', retryable: false,
        message: 'Blizzard rejected the request. Check the tool parameters.' };
  }
}

function describeError(error: unknown): ErrorDetails {
  if (error instanceof ToolInputError) {
    return { code: 'INVALID_INPUT', message: error.publicMessage, retryable: false };
  }
  if (error instanceof HTTPError) {
    const details = describeHttpError(error.response.statusCode);
    if (details.retryable) {
      const seconds = retryAfterSeconds(error.response.headers['retry-after']);
      if (seconds !== undefined) details.retryAfterSeconds = seconds;
    }
    return details;
  }
  if (error instanceof ParseError || error instanceof ZodError) {
    return { code: 'INVALID_RESPONSE', message: 'Blizzard returned data in an unexpected format.', retryable: false };
  }
  if (error instanceof TimeoutError) {
    return { code: 'TIMEOUT', message: 'The Blizzard request timed out.', retryable: true };
  }
  if (error instanceof RequestError) {
    if (certificateErrors.has(error.code)) {
      return {
        code: 'NETWORK_ERROR',
        message: 'TLS certificate verification failed. Ask the server operator to check the TLS configuration.',
        retryable: false,
      };
    }
    return { code: 'NETWORK_ERROR', message: 'Could not complete the connection to Blizzard.', retryable: true };
  }
  return { code: 'INTERNAL_ERROR', message: 'The tool failed unexpectedly. Contact the server operator.', retryable: false };
}

export function toolError(error: unknown) {
  const details = describeError(error);
  if (details.retryable) {
    const seconds = details.retryAfterSeconds;
    details.message += seconds === undefined ? ' Try again later.' : ` Retry after ${seconds} s.`;
  }
  const status = details.statusCode === undefined ? '' : ` (HTTP ${details.statusCode})`;
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: `${details.code}${status}: ${details.message}` }],
    structuredContent: { error: details },
  };
}
