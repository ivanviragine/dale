import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson } from './atomic-write.js';
import { isRecord } from './records.js';
import { compact } from './text.mjs';

const GOOGLE_CALENDAR_SCOPES = Object.freeze({
  availability: Object.freeze([
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    'https://www.googleapis.com/auth/calendar.events.freebusy',
  ]),
  agenda: Object.freeze([
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    'https://www.googleapis.com/auth/calendar.events.readonly',
  ]),
});

const DEFAULT_AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const OAUTH_TIMEOUT_MS = 5 * 60_000;
export const GOOGLE_HTTP_TIMEOUT_MS = 15_000;

function base64Url(value) {
  return Buffer.from(value).toString('base64url');
}

function validateEndpoint(value, expectedHost, fallback) {
  const candidate = typeof value === 'string' && value ? value : fallback;
  let parsed;
  try { parsed = new URL(candidate); } catch { throw new Error(`Invalid Google OAuth endpoint: ${candidate}`); }
  if (parsed.protocol !== 'https:' || parsed.hostname !== expectedHost) {
    throw new Error(`Google OAuth endpoint must use https://${expectedHost}`);
  }
  return parsed.toString();
}

// A calendar profile names a connection FILE below, and it comes from user
// input, so this character class is also the path-traversal guard. It was
// written out four times, in three modules that all guard the same name.
export const CALENDAR_PROFILE_RE = /^[A-Za-z0-9_-]{1,64}$/;

function connectionDirectory(userHome = null) {
  if (process.env.DALE_STATE_DIR) return path.resolve(process.env.DALE_STATE_DIR);
  return path.join(path.resolve(userHome || os.homedir()), '.dale');
}

export function googleConnectionPath(profile = 'default', { userHome = null } = {}) {
  if (!CALENDAR_PROFILE_RE.test(profile)) throw new Error('Invalid Google Calendar connection profile');
  if (process.env.DALE_GOOGLE_CONNECTION) return path.resolve(process.env.DALE_GOOGLE_CONNECTION);
  return path.join(connectionDirectory(userHome), profile === 'default' ? 'google-calendar.json' : `google-calendar-${profile}.json`);
}

// The connection file holds the OAuth refresh token: the shared atomic write
// fsyncs the file before the rename and the directory after it, so a power
// loss cannot leave a renamed-but-empty google-calendar.json behind and force
// a silent reconnect. Nothing else here may write it.
function atomicWriteConnection(file, data) {
  atomicWriteJson(file, data, 0o600);
}

class GoogleConnectionError extends Error {
  constructor(message) {
    super(message);
    this.code = 'INVALID_CONNECTION';
  }
}

function usableString(value) {
  return typeof value === 'string' && Boolean(value.trim());
}

function connectionProblem(parsed) {
  if (!isRecord(parsed)) return 'it must be a JSON object';
  if (parsed.schemaVersion !== 1) return 'it must use schemaVersion 1';
  if (parsed.provider !== undefined && parsed.provider !== 'google') return 'its provider must be google';
  if (!usableString(parsed.clientId)) return 'it must contain a non-empty clientId';
  if (!usableString(parsed.refreshToken)) return 'it must contain a non-empty refreshToken';
  if (!Array.isArray(parsed.scopes) || !parsed.scopes.length || parsed.scopes.some((scope) => !usableString(scope))) {
    return 'it must contain non-empty scopes';
  }
  if (parsed.mode !== undefined && !['agenda', 'availability'].includes(parsed.mode)) {
    return 'its mode must be agenda or availability';
  }
  if (parsed.clientSecret !== undefined && parsed.clientSecret !== null && !usableString(parsed.clientSecret)) {
    return 'its clientSecret must be omitted, null, or non-empty';
  }
  if (parsed.accessToken !== undefined && parsed.accessToken !== null && !usableString(parsed.accessToken)) {
    return 'its accessToken must be omitted, null, or non-empty';
  }
  if (parsed.tokenUri !== undefined) {
    if (!usableString(parsed.tokenUri)) return 'its tokenUri must be non-empty when provided';
    try {
      validateEndpoint(parsed.tokenUri, 'oauth2.googleapis.com', DEFAULT_TOKEN_URI);
    } catch (error) {
      return error.message;
    }
  }
  return null;
}

function loadGoogleConnection(profile = 'default', { userHome = null, repairPermissions = true } = {}) {
  const file = googleConnectionPath(profile, { userHome });
  if (!fs.existsSync(file)) return null;
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    throw new GoogleConnectionError('Google Calendar connection is invalid JSON; reconnect it');
  }
  const problem = connectionProblem(parsed);
  if (problem) throw new GoogleConnectionError(`Google Calendar connection is invalid: ${problem}; reconnect it`);
  if (repairPermissions) {
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  }
  return { ...parsed, file };
}

export function googleConnectionStatus(profile = 'default', options = {}) {
  try {
    const connection = loadGoogleConnection(profile, options);
    if (!connection) return { connected: false, profile, path: googleConnectionPath(profile, options) };
    return {
      connected: true,
      profile,
      path: connection.file,
      mode: connection.mode || 'agenda',
      scopes: [...connection.scopes],
      connectedAt: connection.connectedAt || null,
      expiresAt: Number.isFinite(connection.expiresAt) ? connection.expiresAt : null,
    };
  } catch (error) {
    return { connected: false, profile, path: googleConnectionPath(profile, options), error: error.message };
  }
}

export function disconnectGoogleCalendar(profile = 'default') {
  const file = googleConnectionPath(profile);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

export function loadGoogleClientCredentials(file) {
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); } catch (error) {
    throw new Error(`Could not read Google OAuth client credentials: ${error.message}`);
  }
  const installed = isRecord(parsed?.installed) ? parsed.installed : null;
  if (!installed || typeof installed.client_id !== 'string' || !installed.client_id.trim()) {
    throw new Error('Google OAuth credentials must be a Desktop app client JSON with an installed.client_id');
  }
  return {
    clientId: installed.client_id.trim(),
    clientSecret: usableString(installed.client_secret) ? installed.client_secret.trim() : null,
    authUri: validateEndpoint(installed.auth_uri, 'accounts.google.com', DEFAULT_AUTH_URI),
    tokenUri: validateEndpoint(installed.token_uri, 'oauth2.googleapis.com', DEFAULT_TOKEN_URI),
  };
}

// The one Google JSON request: bounded by an AbortController, tolerant of a
// non-JSON body, and turning a non-2xx into a sanitized Error. The OAuth and
// Calendar clients had this recipe twice with different hostile-message
// cleaning — one stripped whole ANSI sequences, the other only the bare
// escape byte, so the same rejection text rendered differently depending on
// which endpoint returned it.
export async function googleFetchJson(url, {
  fetchFn = globalThis.fetch,
  label,
  timeoutMs = GOOGLE_HTTP_TIMEOUT_MS,
  ...init
} = {}) {
  if (typeof fetchFn !== 'function') throw new Error('This Node.js runtime does not provide fetch');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, { ...init, signal: controller.signal });
    let body;
    try {
      body = await response.json();
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') throw error;
      body = {};
    }
    return { ok: response.ok, status: response.status, body };
  } catch (error) {
    if (controller.signal.aborted || error?.name === 'AbortError') throw new Error(`${label} request timed out`);
    throw new Error(`${label} request failed: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
}

// Google reports failures in two shapes: the Calendar API nests
// `error.message`, OAuth uses a flat `error_description`/`error`. Both are
// remote text, so both go through the shared one-line sanitizer.
// THE classification of a Google access failure, beside the access
// resolution it describes. It used to live only in the `calendar status
// --verify` command, so the collector labelled every resolveAccess failure
// AUTH_REQUIRED — a refresh that died with "request timed out" told the user
// to reconnect a connection that was fine.
export function classifyGoogleAccessFailure(error) {
  const message = compact(error?.message || error || 'Unknown Calendar verification failure');
  const normalized = message.toLowerCase();
  const status = Number(error?.status);
  if (
    status === 429
    || (status >= 500 && status <= 599)
    || normalized.includes('temporarily_unavailable')
    || normalized.includes('server_error')
  ) {
    return { code: 'TRANSPORT_ERROR', message, repair: 'Check your network connection, then retry calendar status --verify.' };
  }
  if (normalized.includes('invalid connection') || normalized.includes('connection is invalid') || normalized.includes('invalid json') || normalized.includes('invalid shape')) {
    return { code: 'INVALID_CONNECTION', message, repair: 'Run npm run calendar -- connect with a valid Desktop client JSON.' };
  }
  if (normalized.includes('not connected')) {
    return { code: 'NOT_CONNECTED', message, repair: 'Run npm run calendar -- connect.' };
  }
  if (normalized.includes('invalid_client')) {
    return { code: 'INVALID_CLIENT', message, repair: 'Check the Desktop OAuth client in Google Cloud, then run npm run calendar -- connect again.' };
  }
  if (normalized.includes('invalid_grant') || normalized.includes('revoked') || normalized.includes('refresh token')) {
    return { code: 'RECONNECT_REQUIRED', message, repair: 'The Google grant is no longer valid. Run npm run calendar -- connect again.' };
  }
  if (normalized.includes('insufficient') || normalized.includes('scope') || normalized.includes('access denied')) {
    return { code: 'REAUTHORIZE_REQUIRED', message, repair: 'Reconnect and approve the requested read-only Calendar scopes.' };
  }
  if (normalized.includes('timed out') || normalized.includes('request failed') || normalized.includes('fetch failed')) {
    return { code: 'TRANSPORT_ERROR', message, repair: 'Check your network connection, then retry calendar status --verify.' };
  }
  return { code: 'CALENDAR_ACCESS_FAILED', message, repair: 'Check the Calendar API and OAuth client setup, then reconnect if needed.' };
}

export function googleErrorMessage(status, body) {
  const raw = body?.error?.message || body?.error_description || body?.error || `HTTP ${status}`;
  return compact(raw, 500) || `HTTP ${status}`;
}

async function jsonRequest(url, options, fetchFn = globalThis.fetch) {
  const { ok, status, body } = await googleFetchJson(url, { ...options, fetchFn, label: 'Google OAuth' });
  if (!ok) {
    // OAuth's machine-readable `error` is what distinguishes a bad Desktop
    // client from a revoked grant. Keep only a conventional code in the
    // thrown message; the response description is untrusted remote text and
    // doctor intentionally never needs to render it.
    const oauthCode = typeof body?.error === 'string' && /^[a-z_]{3,80}$/.test(body.error)
      ? body.error
      : null;
    const error = new Error(`Google OAuth rejected the request: ${oauthCode || googleErrorMessage(status, body)}`);
    // HTTP status is safe, structured context. Keeping it separate from the
    // user-facing message lets inspection identify provider outages even when
    // Google returns a non-JSON response with no OAuth error code.
    error.status = status;
    throw error;
  }
  return body;
}

async function exchangeAuthorizationCode({ credentials, code, codeVerifier, redirectUri, fetchFn }) {
  const params = new URLSearchParams({
    client_id: credentials.clientId,
    code,
    code_verifier: codeVerifier,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
  });
  if (credentials.clientSecret) params.set('client_secret', credentials.clientSecret);
  return jsonRequest(credentials.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: params,
  }, fetchFn);
}

function statesMatch(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(received, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function shutdownServer(server) {
  if (!server) return;
  try { server.close(); } catch { /* ignore */ }
  try { server.closeIdleConnections?.(); } catch { /* ignore */ }
}

function waitForCallback(server, expectedState, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      shutdownServer(server);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      finish(reject, new Error('Timed out waiting for Google authorization'));
    }, timeoutMs);
    server.on('request', (request, response) => {
      const headers = { 'content-type': 'text/plain; charset=utf-8', connection: 'close' };
      if (settled) {
        response.writeHead(409, headers);
        response.end('Authorization callback already completed.');
        return;
      }
      let requestUrl;
      try {
        requestUrl = new URL(request.url || '/', 'http://127.0.0.1');
      } catch {
        response.writeHead(400, headers);
        response.end('Malformed request URL');
        return;
      }
      if (requestUrl.pathname !== '/oauth2/callback') {
        response.writeHead(404, headers);
        response.end('Not found');
        return;
      }
      if (request.method !== 'GET') {
        response.writeHead(405, { ...headers, allow: 'GET' });
        response.end('Method not allowed');
        return;
      }
      const state = requestUrl.searchParams.get('state');
      const code = requestUrl.searchParams.get('code');
      const oauthError = requestUrl.searchParams.get('error');
      // Verify CSRF state before inspecting or reporting any error parameter so
      // an unauthenticated local request cannot abort or inject raw text.
      if (!statesMatch(state, expectedState)) {
        response.writeHead(400, headers);
        response.end('Google Calendar connection failed. Return to the terminal.');
        finish(reject, new Error('Google authorization callback state was invalid'));
        return;
      }
      if (oauthError || !code) {
        response.writeHead(400, headers);
        response.end('Google Calendar connection failed. Return to the terminal.');
        const safeError = oauthError ? compact(oauthError, 200) : '';
        finish(reject, new Error(safeError ? `Google authorization failed: ${safeError}` : 'Google authorization callback was invalid'));
        return;
      }
      response.writeHead(200, headers);
      response.end('Google Calendar is connected. You can close this tab.');
      finish(resolve, code);
    });
    server.on('error', (error) => {
      finish(reject, error);
    });
  });
}

async function closeCallbackServer(server) {
  if (!server?.listening) return;
  await new Promise((resolve) => {
    server.close(resolve);
    try { server.closeIdleConnections?.(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
  });
}

export async function connectGoogleCalendar({
  credentialsFile,
  profile = 'default',
  mode = 'agenda',
  onAuthorizationUrl = () => {},
  authorizationCodeProvider = null,
  fetchFn = globalThis.fetch,
  timeoutMs = OAUTH_TIMEOUT_MS,
} = {}) {
  if (!['agenda', 'availability'].includes(mode)) throw new Error('Google Calendar mode must be agenda or availability');
  const credentials = loadGoogleClientCredentials(credentialsFile);
  const state = base64Url(randomBytes(32));
  const codeVerifier = base64Url(randomBytes(64));
  const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest());
  let server = null;
  let redirectUri = 'http://127.0.0.1:49152/oauth2/callback';
  if (!authorizationCodeProvider) {
    server = http.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    redirectUri = `http://127.0.0.1:${address.port}/oauth2/callback`;
  }
  const scopes = [...GOOGLE_CALENDAR_SCOPES[mode]];
  let authorizationUrl;
  try {
    authorizationUrl = new URL(credentials.authUri);
    authorizationUrl.search = new URLSearchParams({
      client_id: credentials.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    }).toString();
    onAuthorizationUrl(authorizationUrl.toString());
  } catch (error) {
    await closeCallbackServer(server);
    throw error;
  }
  let code;
  if (authorizationCodeProvider) {
    code = await authorizationCodeProvider({ authorizationUrl: authorizationUrl.toString(), state, redirectUri });
    if (typeof code !== 'string' || !code) throw new Error('Google authorization code provider returned no code');
  } else {
    try {
      code = await waitForCallback(server, state, timeoutMs);
    } catch (error) {
      try { server.close(); } catch { /* already closed */ }
      throw error;
    }
  }
  const tokens = await exchangeAuthorizationCode({ credentials, code, codeVerifier, redirectUri, fetchFn });
  if (typeof tokens.access_token !== 'string' || typeof tokens.refresh_token !== 'string') {
    throw new Error('Google did not return both access and refresh tokens; revoke the app grant and reconnect');
  }
  const now = Date.now();
  const connection = {
    schemaVersion: 1,
    provider: 'google',
    mode,
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    tokenUri: credentials.tokenUri,
    refreshToken: tokens.refresh_token,
    accessToken: tokens.access_token,
    expiresAt: now + Math.max(0, Number(tokens.expires_in) || 3600) * 1000,
    scopes: typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : scopes,
    connectedAt: new Date(now).toISOString(),
  };
  atomicWriteConnection(googleConnectionPath(profile), connection);
  return googleConnectionStatus(profile);
}

export async function resolveGoogleAccess(profile = 'default', { fetchFn = globalThis.fetch, now = Date.now() } = {}) {
  const environmentToken = process.env.DALE_GOOGLE_ACCESS_TOKEN;
  if (environmentToken) {
    return {
      accessToken: environmentToken,
      scopes: String(process.env.DALE_GOOGLE_ACCESS_SCOPES || GOOGLE_CALENDAR_SCOPES.agenda.join(' ')).split(/\s+/).filter(Boolean),
      mode: process.env.DALE_GOOGLE_ACCESS_MODE === 'availability' ? 'availability' : 'agenda',
      source: 'environment',
      expiresAt: null,
    };
  }
  const connection = loadGoogleConnection(profile);
  if (!connection) throw new Error(`Google Calendar profile ${profile} is not connected`);
  if (connection.accessToken && Number(connection.expiresAt) > now + 60_000) {
    return {
      accessToken: connection.accessToken,
      scopes: [...connection.scopes],
      mode: connection.mode || 'agenda',
      source: 'connection',
      expiresAt: connection.expiresAt,
    };
  }
  const updated = await refreshGoogleConnection(connection, { fetchFn, now });
  atomicWriteConnection(connection.file, updated);
  return {
    accessToken: updated.accessToken,
    scopes: [...updated.scopes],
    mode: updated.mode || 'agenda',
    source: 'connection',
    expiresAt: updated.expiresAt,
  };
}

async function refreshGoogleConnection(connection, { fetchFn = globalThis.fetch, now = Date.now() } = {}) {
  const tokenUri = validateEndpoint(connection.tokenUri, 'oauth2.googleapis.com', DEFAULT_TOKEN_URI);
  const params = new URLSearchParams({
    client_id: connection.clientId,
    refresh_token: connection.refreshToken,
    grant_type: 'refresh_token',
  });
  if (connection.clientSecret) params.set('client_secret', connection.clientSecret);
  const tokens = await jsonRequest(tokenUri, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params,
  }, fetchFn);
  if (typeof tokens.access_token !== 'string') throw new Error('Google token refresh returned no access token');
  return {
    ...connection,
    file: undefined,
    refreshToken: typeof tokens.refresh_token === 'string' && tokens.refresh_token
      ? tokens.refresh_token
      : connection.refreshToken,
    accessToken: tokens.access_token,
    expiresAt: now + Math.max(0, Number(tokens.expires_in) || 3600) * 1000,
    scopes: typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : connection.scopes,
  };
}

// This is deliberately distinct from resolveGoogleAccess. Runtime access may
// repair permissions and atomically persist a refreshed token; doctor must be
// able to ask Google about the refresh grant without changing a single byte or
// mode bit in the connection file.
export async function inspectGoogleCalendarOAuth(profile = 'default', {
  userHome = null,
  offline = false,
  fetchFn = globalThis.fetch,
  now = Date.now(),
  verifyAccess = null,
} = {}) {
  const file = googleConnectionPath(profile, { userHome });
  if (process.env.DALE_GOOGLE_ACCESS_TOKEN) {
    return { state: 'ENVIRONMENT_OVERRIDE', profile, path: file };
  }

  let connection;
  try {
    connection = loadGoogleConnection(profile, { userHome, repairPermissions: false });
  } catch (error) {
    return { state: 'INVALID_CONNECTION', profile, path: file };
  }
  if (!connection) return { state: 'NOT_CONNECTED', profile, path: file };
  const base = { profile, path: file, mode: connection.mode || 'agenda' };
  if (offline) return { state: 'UNVERIFIED', ...base };

  try {
    // Always refresh here, even with an apparently current access token: a
    // local expiry timestamp cannot prove that Google still accepts a grant.
    const refreshed = await refreshGoogleConnection(connection, { fetchFn, now });
    if (verifyAccess) {
      await verifyAccess({
        accessToken: refreshed.accessToken,
        mode: refreshed.mode || 'agenda',
        scopes: [...refreshed.scopes],
      });
    }
    return { state: 'HEALTHY', ...base };
  } catch (error) {
    const { code } = classifyGoogleAccessFailure(error);
    return { state: code === 'CALENDAR_ACCESS_FAILED' ? 'GOOGLE_ERROR' : code, ...base };
  }
}
