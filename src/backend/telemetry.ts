import * as Sentry from '@sentry/node';

/**
 * Errors only, no traces. Without SENTRY_DSN (and in tests) it is a no-op;
 * a throwing reporter is swallowed so telemetry never fails a request.
 * scrubEvent drops bodies, cookies and secret headers: logins carry passwords,
 * configs carry WireGuard private keys.
 */

/** Only the SDK surface we call, so tests can fake it. */
export interface SentrySdk {
  init(options: Sentry.NodeOptions): unknown;
  captureException(error: unknown, hint?: { extra?: Record<string, unknown> }): unknown;
}

export interface Telemetry {
  enabled: boolean;
  captureException(error: unknown, context?: Record<string, unknown>): void;
}

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
]);

export function scrubEvent<E extends Sentry.ErrorEvent>(event: E): E {
  const req = event.request;
  if (req) {
    delete req.data;
    delete req.cookies;
    delete req.query_string;
    if (req.headers) {
      for (const name of Object.keys(req.headers)) {
        if (SENSITIVE_HEADERS.has(name.toLowerCase())) req.headers[name] = '[Filtered]';
      }
    }
  }
  for (const ex of event.exception?.values ?? []) {
    if (ex.type === 'SyntaxError') ex.value = '[Filtered]';
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.filter((b) => b.category !== 'console');
  }
  return event;
}

export function setupTelemetry(options: {
  dsn: string | undefined;
  version: string;
  sdk?: SentrySdk;
}): Telemetry {
  const { dsn, version, sdk = Sentry } = options;
  if (!dsn) return { enabled: false, captureException: () => {} };

  sdk.init({
    dsn,
    release: version,
    environment: 'production',
    tracesSampleRate: 0,
    sendDefaultPii: false,
    skipOpenTelemetrySetup: true,
    // Default 'warn' mode suppresses the crash; 'strict' reports and exits like plain Node.
    integrations: [Sentry.onUnhandledRejectionIntegration({ mode: 'strict' })],
    beforeSend: scrubEvent,
  });
  return {
    enabled: true,
    captureException(error, context) {
      try {
        sdk.captureException(error, context ? { extra: context } : undefined);
      } catch {
        // telemetry must not fail a request already handling an error
      }
    },
  };
}
