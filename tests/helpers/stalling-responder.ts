/**
 * @fileoverview A fetch-mock responder for an upstream that accepts a request and never
 * answers, shared by the service tests that exercise deadlines and cancellation.
 * @module tests/helpers/stalling-responder
 */

/** An upstream that accepts the request and never answers until aborted. */
export function stallingResponder(request: Request): Promise<Response> {
  return new Promise((_resolve, reject) => {
    if (request.signal.aborted) {
      reject(request.signal.reason);
      return;
    }
    request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
  });
}
