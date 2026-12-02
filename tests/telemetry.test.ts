import { describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type * as Sentry from '@sentry/node';
import { scrubEvent, setupTelemetry } from '../src/backend/telemetry';

function fakeSdk() {
  return { init: mock.fn(), captureException: mock.fn() };
}

describe('telemetry (Sentry)', () => {
  test('without a DSN the SDK is not initialised and sends nothing', () => {
    const sdk = fakeSdk();
    const t = setupTelemetry({ dsn: undefined, version: 'abc1234', sdk });
    t.captureException(new Error('x'), { event: 'e' });
    assert.equal(t.enabled, false);
    assert.equal(sdk.init.mock.callCount(), 0);
    assert.equal(sdk.captureException.mock.callCount(), 0);
  });

  test('an empty DSN does not initialise it either', () => {
    const sdk = fakeSdk();
    setupTelemetry({ dsn: '', version: 'abc1234', sdk });
    assert.equal(sdk.init.mock.callCount(), 0);
  });

  test('with a DSN: init with release and environment, no traces or PII, exceptions reach the SDK', () => {
    const sdk = fakeSdk();
    const t = setupTelemetry({ dsn: 'https://public@sentry.example/1', version: 'abc1234', sdk });
    assert.equal(sdk.init.mock.callCount(), 1);
    const opts = sdk.init.mock.calls[0]!.arguments[0] as Record<string, unknown>;
    assert.equal(opts.dsn, 'https://public@sentry.example/1');
    assert.equal(opts.release, 'abc1234');
    assert.equal(opts.environment, 'production');
    assert.equal(opts.tracesSampleRate, 0);
    assert.equal(opts.sendDefaultPii, false);
    assert.equal(opts.beforeSend, scrubEvent);

    const err = new Error('boom');
    t.captureException(err, { event: 'Login failed' });
    assert.deepEqual(sdk.captureException.mock.calls[0]!.arguments, [err, { extra: { event: 'Login failed' } }]);
  });

  test('a throwing reporter does not break the caller', () => {
    const sdk = fakeSdk();
    sdk.captureException.mock.mockImplementation(() => { throw new Error('sdk down'); });
    const t = setupTelemetry({ dsn: 'https://public@sentry.example/1', version: 'v', sdk });
    assert.doesNotThrow(() => t.captureException(new Error('x')));
  });

  test('scrubEvent drops the body, cookies, secret headers and console breadcrumbs', () => {
    const event = {
      request: {
        url: 'http://x/api/auth/login',
        data: '{"password":"hunter2"}',
        cookies: { a: 'b' },
        headers: { Authorization: 'Bearer jwt', 'content-type': 'application/json' },
      },
      breadcrumbs: [{ category: 'console', message: 'x' }, { category: 'http', message: 'GET' }],
    } as unknown as Sentry.ErrorEvent;
    const out = scrubEvent(event);
    assert.deepEqual(out.request, {
      url: 'http://x/api/auth/login',
      headers: { Authorization: '[Filtered]', 'content-type': 'application/json' },
    });
    assert.deepEqual(out.breadcrumbs, [{ category: 'http', message: 'GET' }]);
    assert.doesNotMatch(JSON.stringify(out), /hunter2|jwt/);
  });
});
