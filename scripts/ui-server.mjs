import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createUiRoutes } from './ui-routes.mjs';

const UI_ROOT = fileURLToPath(new URL('../ui/', import.meta.url));
const MAX_BODY_BYTES = 64 * 1024;
const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

function staticAssets() {
  return new Map([
    ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
    ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
    ['/style.css', { file: 'style.css', type: 'text/css; charset=utf-8' }],
    ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ]);
}

function response(status, body = '', headers = {}) {
  return { status, headers: { ...SECURITY_HEADERS, ...headers }, body };
}

function json(status, payload, headers = {}) {
  return response(status, `${JSON.stringify(payload)}\n`, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
}

function safeTokenEqual(expected, received) {
  if (typeof received !== 'string') return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  return left.length === right.length && timingSafeEqual(left, right);
}

function errorPayload(error) {
  return {
    ok: false,
    error: {
      code: typeof error?.code === 'string' ? error.code : 'COLLECTOR_FAILED',
      message: String(error?.message || 'DALE could not collect this evidence').slice(0, 1_000),
    },
  };
}

function allowedAuthority(value, port) {
  return value === `127.0.0.1:${port}` || value === `localhost:${port}`;
}

function allowedOrigin(value, port) {
  if (!value) return true;
  return value === `http://127.0.0.1:${port}` || value === `http://localhost:${port}`;
}

async function readJsonBody(req) {
  const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw Object.assign(new Error('POST requests require application/json'), { code: 'UNSUPPORTED_MEDIA_TYPE', status: 415 });
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw Object.assign(new Error('request body exceeds 64 KiB'), { code: 'BODY_TOO_LARGE', status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {
    throw Object.assign(new Error('request body must contain valid JSON'), { code: 'INVALID_JSON', status: 400 });
  }
}

export function createUiHandler({
  token, portRef, cwd, days, noCalendar, collectors,
  collectionTimeoutMs, snapshotCapacity, snapshotTtlMs, now, settings,
} = {}) {
  const assets = staticAssets();
  const routes = createUiRoutes({
    cwd, days, noCalendar, collectors, collectionTimeoutMs, snapshotCapacity, snapshotTtlMs, now, settings,
  });
  return async function handleRequest(req) {
    const port = portRef.current;
    const host = String(req.headers.host || '');
    if (!allowedAuthority(host, port)) return json(403, { ok: false, error: { code: 'HOST_REJECTED', message: 'Request Host is not this DALE loopback server.' } });
    if (!allowedOrigin(req.headers.origin, port)) return json(403, { ok: false, error: { code: 'ORIGIN_REJECTED', message: 'Foreign browser origins cannot read DALE evidence.' } });
    let url;
    try { url = new URL(req.url, `http://${host}`); } catch { return json(400, { ok: false, error: { code: 'BAD_REQUEST', message: 'Request URL is invalid.' } }); }

    if (url.pathname.startsWith('/api/')) {
      if (!safeTokenEqual(token, req.headers['x-dale-token'])) return json(401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'A valid X-Dale-Token header is required.' } });
      if (!routes.paths.includes(url.pathname)) return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'No such DALE UI route.' } });
      if (!routes.has(req.method, url.pathname)) return json(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'This method is not allowed for the DALE UI route.' } }, { Allow: routes.methods(url.pathname) });
      try {
        const body = req.method === 'POST' ? await readJsonBody(req) : null;
        const data = await routes.dispatch({ method: req.method, url, body });
        if (data === undefined) {
          throw Object.assign(new Error('UI route returned no result'), { code: 'EMPTY_ROUTE_RESULT' });
        }
        return json(200, { ok: true, data });
      } catch (error) {
        const status = error.status
          || (['INVALID_BODY', 'INVALID_SNAPSHOT'].includes(error.code) ? 400
            : ['SNAPSHOT_EXPIRED', 'CONFIG_CHANGED'].includes(error.code) ? 409
              : 503);
        return json(status, errorPayload(error));
      }
    }

    const asset = assets.get(url.pathname);
    if (!asset) return response(404, 'Not found\n', { 'Content-Type': 'text/plain; charset=utf-8' });
    if (!['GET', 'HEAD'].includes(req.method)) return response(405, 'Method not allowed\n', { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    const contents = readFileSync(new URL(`../ui/${asset.file}`, import.meta.url));
    return response(200, req.method === 'HEAD' ? '' : contents, {
      'Content-Type': asset.type,
      'Content-Length': String(contents.length),
    });
  };
}

function writeNodeResponse(res, result) {
  res.writeHead(result.status, result.headers);
  res.end(result.body);
}

export async function startUiServer({
  port = 7373,
  cwd = process.cwd(),
  days = 3,
  noCalendar = false,
  token = randomBytes(32).toString('hex'),
  collectors,
  collectionTimeoutMs,
  snapshotCapacity,
  snapshotTtlMs,
  now,
  settings,
} = {}) {
  const portRef = { current: port };
  const handle = createUiHandler({
    token, portRef, cwd, days, noCalendar, collectors,
    collectionTimeoutMs, snapshotCapacity, snapshotTtlMs, now, settings,
  });
  const server = createServer((req, res) => {
    Promise.resolve(handle(req)).then((result) => writeNodeResponse(res, result)).catch(() => {
      writeNodeResponse(res, json(500, { ok: false, error: { code: 'SERVER_ERROR', message: 'The DALE UI server could not handle this request.' } }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  portRef.current = address.port;
  return {
    server,
    port: address.port,
    token,
    url: `http://127.0.0.1:${address.port}/#${token}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

export { SECURITY_HEADERS };
