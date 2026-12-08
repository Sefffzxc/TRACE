import { useEffect } from 'react';
import { authApi } from '../api/endpoints';
import { expireSession, tokens } from '../api/client';
import { IDLE_SESSION_KEY, IDLE_TIMEOUT_MS, idleSession } from '../lib/idleSession';

const HEARTBEAT_MS = 30_000;
const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'input'];

export default function useIdleSession(enabled) {
  useEffect(() => {
    if (!enabled) return undefined;
    let timeout;
    let heartbeat;
    let dirty = false;
    let sending = false;
    let stopped = false;
    let lastSent = Date.now();

    const check = () => {
      clearTimeout(timeout);
      if (!tokens.access) return false;
      const session = idleSession.get();
      if (!session || idleSession.expired()) {
        expireSession('idle');
        return false;
      }
      timeout = setTimeout(check, Math.max(1, session.lastActivity + IDLE_TIMEOUT_MS - Date.now()));
      return true;
    };

    const sendActivity = async () => {
      heartbeat = undefined;
      if (!dirty || sending || !check()) return;
      dirty = false;
      sending = true;
      lastSent = Date.now();
      try {
        const session = idleSession.get();
        await authApi.activity(Math.max(0, Date.now() - session.lastActivity));
      } catch {
        // The API client handles rejected sessions. Retry network failures
        // only while the user continues interacting with the application.
      } finally {
        sending = false;
        if (!stopped && dirty && !heartbeat) {
          heartbeat = setTimeout(sendActivity, HEARTBEAT_MS);
        }
      }
    };

    const onActivity = (event) => {
      if (!event.isTrusted || document.visibilityState !== 'visible' || !check()) return;
      idleSession.touch();
      check();
      dirty = true;
      // A trailing heartbeat records the final interaction too. Polling and
      // merely returning to a tab never count as user activity.
      if (!heartbeat && !sending) {
        heartbeat = setTimeout(sendActivity, Math.max(0, HEARTBEAT_MS - (Date.now() - lastSent)));
      }
    };
    const onStorage = (event) => {
      if (event.key === IDLE_SESSION_KEY || event.key === null) check();
    };

    check();
    ACTIVITY_EVENTS.forEach((name) => window.addEventListener(name, onActivity, { capture: true, passive: true }));
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      stopped = true;
      clearTimeout(timeout);
      clearTimeout(heartbeat);
      ACTIVITY_EVENTS.forEach((name) => window.removeEventListener(name, onActivity, true));
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [enabled]);
}
