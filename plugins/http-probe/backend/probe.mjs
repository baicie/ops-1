import http from 'node:http';
import https from 'node:https';
import { isIPv4 } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { probeBudgetMs } from './identity.mjs';

const headerLimit = 16 * 1024;

// Node's HTTP parser checks header fields. Count all bytes on the wire too,
// including whitespace, status lines and any interim 1xx response blocks.
// Stop at the first final header boundary, without retaining response data.
function countHeaders(socket, overflow) {
  let remaining = headerLimit;
  let position = 0;
  let interim = false;
  let last = 0;
  function count(chunk) {
    for (const byte of chunk) {
      if (--remaining < 0) return overflow();
      if (position++ === 9) interim = byte === 0x31; // HTTP/1.x 1xx
      last = (last << 8) | byte;
      if (last === 0x0d0a0d0a) {
        if (!interim) return socket.off('data', count);
        position = 0;
        interim = false;
        last = 0;
      }
    }
  }
  socket.prependListener('data', count);
}

// Called only after admission. The numeric peer is fixed. Host and the TLS
// identity are never used for DNS. No proxy, redirects, retries or pooling.
export function probeOnce({ attemptId, destination }, { signal, ca } = {}) {
  signal?.throwIfAborted();
  const { ipv4, host, port, path, tls } = destination;
  if (!isIPv4(ipv4) || (tls !== 'VERIFY' && tls !== 'TEST_PLAINTEXT')) {
    throw new TypeError('Invalid probe transport');
  }
  const secure = tls === 'VERIFY';
  const defaultPort = secure ? 443 : 80;
  const start = performance.now();
  return new Promise((resolve, reject) => {
    let finished = false;
    let connected = false;
    let ready = false;
    const request = (secure ? https : http).request({
      method: 'GET',
      hostname: ipv4,
      family: 4,
      port,
      path,
      headers: { Host: port === defaultPort ? host : host + ':' + port, Connection: 'close' },
      agent: false,
      maxHeaderSize: headerLimit,
      ...(secure && {
        ca,
        servername: host,
        rejectUnauthorized: true,
        checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
      }),
    });

    const timeout = () => finish('TIMEOUT');
    const connectTimer = setTimeout(timeout, 1000);
    const totalTimer = setTimeout(timeout, probeBudgetMs);
    const cancel = () => finish('CANCELLED');
    signal?.addEventListener('abort', cancel, { once: true });

    function finish(outcome, httpStatus = null) {
      if (finished) return;
      finished = true;
      const elapsed = performance.now() - start;
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      signal?.removeEventListener('abort', cancel);
      request.destroy();
      if (outcome === 'CANCELLED') return reject(signal.reason);
      // Timers can run late when the event loop is busy.
      if (elapsed >= probeBudgetMs || (!ready && elapsed >= 1000)) {
        outcome = 'TIMEOUT';
        httpStatus = null;
      }
      resolve({
        attemptId,
        occurredAt: new Date().toISOString(),
        durationMs: Math.min(probeBudgetMs, Math.floor(elapsed)),
        outcome,
        httpStatus,
      });
    }

    request.once('socket', socket => {
      countHeaders(socket, () => finish('PROTOCOL_ERROR'));
      socket.once('connect', () => { connected = true; });
      socket.once(secure ? 'secureConnect' : 'connect', () => {
        if (performance.now() - start >= 1000) return timeout();
        ready = true;
        clearTimeout(connectTimer);
      });
    });
    request.once('upgrade', (_response, socket) => {
      socket.destroy();
      finish('PROTOCOL_ERROR');
    });
    request.once('response', response => {
      const code = response.statusCode;
      response.destroy();
      if (code >= 200 && code <= 599) return finish('HTTP_RESPONSE', code);
      finish('PROTOCOL_ERROR');
    });
    request.on('error', error => {
      if (error.code === 'ETIMEDOUT') return timeout();
      if (error.code?.startsWith('HPE_')) return finish('PROTOCOL_ERROR');
      finish(secure && connected && !ready ? 'TLS_ERROR' : 'CONNECT_ERROR');
    });
    request.end();
  });
}
