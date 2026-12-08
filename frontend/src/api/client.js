/**
 * One HTTP client for the whole app.
 *
 * Responsibilities:
 *   - attach the access token to every request
 *   - refresh it once, transparently, when the server says it has expired
 *   - turn FastAPI's error shapes into a plain readable `Error.message`
 */

/**
 * Where the API lives, read at build time from VITE_API_URL.
 *
 * It is set by hand at deployment time, so it may arrive as a bare
 * `trace-api.onrender.com`. A bare host is treated as https (and localhost as
 * http) rather than producing a relative path and a stream of confusing 404s.
 *
 * It must be the API's PUBLIC hostname. An internal Render hostname — the bare
 * service name with no domain — fails here with ERR_NAME_NOT_RESOLVED, because
 * this code runs in the visitor's browser, not inside Render's network.
 */
import { getSchoolYearScope } from '../lib/schoolYearScope';
import { idleSession } from '../lib/idleSession';

function resolveApiBase(raw) {
  const value = (raw || 'http://localhost:8000').trim().replace(/\/$/, '');
  if (!value || value.includes('://')) return value;
  const local = value.startsWith('localhost') || value.startsWith('127.0.0.1');
  return `${local ? 'http' : 'https'}://${value}`;
}

const API_BASE = resolveApiBase(import.meta.env.VITE_API_URL);

const STORAGE = {
  access: 'trace.access_token',
  refresh: 'trace.refresh_token',
  user: 'trace.user',
  device: 'trace.device_id',
};

/* ── Token storage ───────────────────────────────────────────────────────── */
export const tokens = {
  get access() {
    return localStorage.getItem(STORAGE.access);
  },
  get refresh() {
    return localStorage.getItem(STORAGE.refresh);
  },
  save(access, refresh) {
    if (access) localStorage.setItem(STORAGE.access, access);
    if (refresh) localStorage.setItem(STORAGE.refresh, refresh);
  },
  clear() {
    localStorage.removeItem(STORAGE.access);
    localStorage.removeItem(STORAGE.refresh);
    localStorage.removeItem(STORAGE.user);
    idleSession.clear();
  },
};

export function expireSession(reason = 'expired') {
  idleSession.setReason(reason);
  tokens.clear();
  window.dispatchEvent(new CustomEvent('trace:session-expired', { detail: { reason } }));
}

function checkIdleSession() {
  if (tokens.access && idleSession.expired()) {
    expireSession('idle');
    throw new ApiError('You were logged out after 10 minutes of inactivity. Please sign in again.', 401, null);
  }
}

export const storedUser = {
  get() {
    try {
      const raw = localStorage.getItem(STORAGE.user);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },
  set(user) {
    if (user) localStorage.setItem(STORAGE.user, JSON.stringify(user));
    else localStorage.removeItem(STORAGE.user);
  },
};

/**
 * A stable identifier for this browser. The server trusts a device for 90 days
 * after a successful 2FA challenge, so this is what keeps people from being
 * asked for a code on every single sign-in.
 */
export function deviceId() {
  let id = localStorage.getItem(STORAGE.device);
  if (!id) {
    id =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `dev-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    localStorage.setItem(STORAGE.device, id);
  }
  return id;
}

/* ── Error handling ──────────────────────────────────────────────────────── */
export class ApiError extends Error {
  constructor(message, status, payload, retryAfter = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
    this.retryAfter = retryAfter;
  }
}

function retryAfterSeconds(value) {
  if (!value) return 0;
  const seconds = /^\d+$/.test(value.trim())
    ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : 0;
}

function readDetail(payload, fallback) {
  if (!payload) return fallback;
  const { detail } = payload;
  if (typeof detail === 'string') return detail;
  if (detail && typeof detail.message === 'string') return detail.message;
  if (Array.isArray(detail)) {
    return detail
      .map((item) => {
        if (typeof item === 'string') return item;
        const field = Array.isArray(item.loc) ? item.loc.slice(1).join('.') : '';
        return field ? `${field}: ${item.msg}` : item.msg;
      })
      .join(' · ');
  }
  if (typeof payload.message === 'string') return payload.message;
  return fallback;
}

/* ── Core request ────────────────────────────────────────────────────────── */
let refreshing = null;

async function refreshAccessToken() {
  checkIdleSession();
  if (!tokens.refresh) return false;
  const sessionId = idleSession.get()?.id;
  // Collapse parallel 401s into a single refresh call.
  if (!refreshing || refreshing.sessionId !== sessionId) {
    const attempt = { sessionId };
    attempt.promise = (async () => {
      const refreshAtStart = tokens.refresh;
      const sessionChanged = () => idleSession.get()?.id !== sessionId;
      try {
        const res = await fetch(`${API_BASE}/api/auth/refresh`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${refreshAtStart}` },
        });
        if (sessionChanged()) return false;
        // Another tab may already have rotated this shared token pair.
        if (tokens.refresh !== refreshAtStart) return Boolean(tokens.access) && !idleSession.expired();
        if (!res.ok) {
          const error = await res.json().catch(() => null);
          if (tokens.refresh === refreshAtStart && error?.detail?.code === 'session_idle_timeout') {
            expireSession('idle');
          }
          return false;
        }
        const data = await res.json();
        // A response arriving after logout or another sign-in belongs to the
        // old session and must never restore its credentials.
        if (sessionChanged()) return false;
        if (tokens.refresh !== refreshAtStart) return Boolean(tokens.access) && !idleSession.expired();
        checkIdleSession();
        tokens.save(data.access_token, data.refresh_token);
        if (data.user) storedUser.set(data.user);
        return true;
      } catch {
        return false;
      } finally {
        // Let the next 401 start a fresh attempt.
        setTimeout(() => {
          if (refreshing === attempt) refreshing = null;
        }, 0);
      }
    })();
    refreshing = attempt;
  }
  return refreshing.promise;
}

async function request(path, { method = 'GET', body, params, auth = true, raw = false, schoolYearId = getSchoolYearScope() } = {}) {
  if (auth) checkIdleSession();
  const sessionAtStart = idleSession.get()?.id;
  const url = new URL(`${API_BASE}${path}`);
  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, value);
      }
    });
  }

  const send = async () => {
    if (auth) checkIdleSession();
    const headers = {};
    if (auth && tokens.access) headers.Authorization = `Bearer ${tokens.access}`;
    if (auth && schoolYearId != null) headers['X-School-Year-Id'] = String(schoolYearId);

    let payload = body;
    if (body !== undefined && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    return fetch(url.toString(), { method, headers, body: payload });
  };

  let response;
  try {
    response = await send();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      'Cannot reach the server. Check that the API is running and try again.',
      0,
      null,
    );
  }

  // One transparent retry after refreshing an expired access token.
  if (auth && response.status === 401 && idleSession.get()?.id === sessionAtStart) {
    const error = await response.clone().json().catch(() => null);
    if (error?.detail?.code === 'session_idle_timeout') expireSession('idle');
  }
  const canRefresh = !path.startsWith('/api/auth/') || path === '/api/auth/me' || path === '/api/auth/activity';
  if (response.status === 401 && auth && tokens.refresh && canRefresh && idleSession.get()?.id === sessionAtStart) {
    const ok = await refreshAccessToken();
    if (ok) {
      response = await send();
    } else {
      if (idleSession.get()?.id === sessionAtStart) expireSession();
    }
  }

  if (auth && sessionAtStart && idleSession.get()?.id !== sessionAtStart) {
    throw new ApiError('This session has ended. Please sign in again.', 401, null);
  }
  if (auth) checkIdleSession();
  if (response.status === 204) return null;

  let data = null;
  const type = response.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    data = await response.json().catch(() => null);
  } else if (!raw) {
    data = await response.text().catch(() => null);
  }

  if (auth && sessionAtStart && idleSession.get()?.id !== sessionAtStart) {
    throw new ApiError('This session has ended. Please sign in again.', 401, null);
  }
  if (auth) checkIdleSession();

  if (!response.ok) {
    if (auth && response.status === 401 && idleSession.get()?.id === sessionAtStart) {
      expireSession(data?.detail?.code === 'session_idle_timeout' ? 'idle' : 'expired');
    }
    if (auth && response.status === 403 && data?.detail?.code === 'password_change_required') {
      window.dispatchEvent(new CustomEvent('trace:password-change-required'));
    }
    if (response.status === 409 && data?.detail?.code === 'school_year_changed') {
      window.dispatchEvent(new CustomEvent('trace:school-year-conflict'));
    }
    throw new ApiError(
      readDetail(data, `Request failed (${response.status}).`),
      response.status,
      data,
      retryAfterSeconds(response.headers.get('Retry-After')),
    );
  }
  return data;
}

export const api = {
  // `options` carries { auth: false } for the two public calls — the school
  // directory and school registration, both of which happen before anyone has
  // an account to authenticate with.
  get: (path, params, options) => request(path, { params, ...options }),
  post: (path, body, options) => request(path, { method: 'POST', body, ...options }),
  patch: (path, body, options) => request(path, { method: 'PATCH', body, ...options }),
  put: (path, body, options) => request(path, { method: 'PUT', body, ...options }),
  delete: (path, options) => request(path, { method: 'DELETE', ...options }),
  base: API_BASE,
};

/** Turn a server-relative upload path into an absolute URL. */
export function assetUrl(path) {
  if (!path) return null;
  return path.startsWith('http') ? path : `${API_BASE}${path}`;
}
