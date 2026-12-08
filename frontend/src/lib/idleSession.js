export const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const IDLE_SESSION_KEY = 'trace.idle_session';
const REASON_KEY = 'trace.logout_reason';

export const idleSession = {
  get() {
    try {
      const session = JSON.parse(localStorage.getItem(IDLE_SESSION_KEY));
      return session && typeof session.id === 'string' && Number.isFinite(session.lastActivity)
        ? session : null;
    } catch {
      return null;
    }
  },
  start() {
    const id = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID() : `session-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const session = { id, lastActivity: Date.now() };
    localStorage.setItem(IDLE_SESSION_KEY, JSON.stringify(session));
    localStorage.removeItem(REASON_KEY);
    return session;
  },
  touch() {
    const session = this.get();
    if (session) {
      session.lastActivity = Date.now();
      localStorage.setItem(IDLE_SESSION_KEY, JSON.stringify(session));
    }
  },
  expired() {
    const session = this.get();
    return Boolean(session && Date.now() - session.lastActivity >= IDLE_TIMEOUT_MS);
  },
  clear() {
    localStorage.removeItem(IDLE_SESSION_KEY);
  },
  get reason() {
    return localStorage.getItem(REASON_KEY);
  },
  setReason(reason) {
    if (reason) localStorage.setItem(REASON_KEY, reason);
    else localStorage.removeItem(REASON_KEY);
  },
};
