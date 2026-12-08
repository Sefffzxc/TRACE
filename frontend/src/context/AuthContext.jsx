import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { authApi, schoolApi, staffApi } from '../api/endpoints';
import { expireSession, storedUser, tokens } from '../api/client';
import { idleSession } from '../lib/idleSession';
import useIdleSession from '../hooks/useIdleSession';
import SessionExpiredModal from '../components/common/SessionExpiredModal';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => tokens.access ? storedUser.get() : null);
  const [booting, setBooting] = useState(() => Boolean(tokens.access));
  const [logoutReason, setLogoutReason] = useState(() => idleSession.reason);

  useIdleSession(Boolean(user) && !booting);

  /* Re-validate the stored session on a cold start, so a token that expired
     while the tab was closed does not show a signed-in shell with no data. */
  useEffect(() => {
    let cancelled = false;
    const accessAtStart = tokens.access;
    if (!accessAtStart) {
      setBooting(false);
      return undefined;
    }
    // Establish a baseline once for sessions created before idle tracking was
    // introduced. The API still checks their persisted activity timestamp.
    if (!idleSession.get()) idleSession.start();
    if (idleSession.expired()) {
      expireSession('idle');
      setLogoutReason('idle');
      setUser(null);
      setBooting(false);
      return undefined;
    }
    const sessionAtStart = idleSession.get()?.id;
    (async () => {
      try {
        const fresh = await authApi.me();
        if (!cancelled && tokens.access && idleSession.get()?.id === sessionAtStart) {
          setUser(fresh);
          storedUser.set(fresh);
        }
      } catch {
        if (!cancelled && idleSession.get()?.id === sessionAtStart) {
          tokens.clear();
          setUser(null);
        }
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /* The API client fires this when a refresh attempt fails. */
  useEffect(() => {
    const onExpired = () => {
      setUser(null);
      storedUser.set(null);
      setLogoutReason(idleSession.reason);
    };
    const onStorage = (event) => {
      if ((event.key === 'trace.access_token' || event.key === null) && !tokens.access) onExpired();
      if (event.key === 'trace.logout_reason') setLogoutReason(idleSession.reason);
    };
    window.addEventListener('trace:session-expired', onExpired);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('trace:session-expired', onExpired);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  /* A reset can be issued while this tab is already signed in. The API's
     restriction must move that tab to the mandatory password screen too. */
  useEffect(() => {
    const onPasswordChangeRequired = () => {
      setUser((current) => {
        if (!current || current.requires_password_change) return current;
        const updated = { ...current, requires_password_change: true };
        storedUser.set(updated);
        return updated;
      });
    };
    window.addEventListener('trace:password-change-required', onPasswordChangeRequired);
    return () => window.removeEventListener('trace:password-change-required', onPasswordChangeRequired);
  }, []);

  const signIn = useCallback((tokenResponse) => {
    idleSession.start();
    setLogoutReason(null);
    tokens.save(tokenResponse.access_token, tokenResponse.refresh_token);
    const profile = tokenResponse.user;
    storedUser.set(profile);
    setUser(profile);
    return profile;
  }, []);

  const signOut = useCallback(async () => {
    // Start the revocation request with the existing credentials, then clear
    // local access immediately even when the network is slow or unavailable.
    const revocation = authApi.logout();
    idleSession.setReason(null);
    tokens.clear();
    setUser(null);
    setLogoutReason(null);
    try {
      await revocation;
    } catch {
      /* Signing out locally matters more than the server acknowledging it. */
    }
  }, []);

  const dismissLogoutNotice = useCallback(() => {
    idleSession.setReason(null);
    setLogoutReason(null);
  }, []);

  const updateProfile = useCallback((profile) => {
    setUser(profile);
    storedUser.set(profile);
    return profile;
  }, []);

  const refreshProfile = useCallback(async () => {
    const fresh = await staffApi.me();
    return updateProfile(fresh);
  }, [updateProfile]);

  /* ── The signed-in user's school ───────────────────────────────────────────
     Loaded once after sign-in and kept here, because almost every screen needs
     it: whether the lesson-progress pages exist at all, and what this school
     calls its units. The system operator has no school, which is the whole
     point — they manage schools and accounts and never see a student record,
     so there is nothing here for them to load. */
  const [school, setSchool] = useState(null);
  const [schoolReady, setSchoolReady] = useState(false);
  const isSuperAdmin = user?.role === 'super_admin';

  const loadSchool = useCallback(async () => {
    const fresh = await schoolApi.mine();
    setSchool(fresh);
    setSchoolReady(true);
    return fresh;
  }, []);

  useEffect(() => {
    if (!user || booting || isSuperAdmin || user.requires_password_change) {
      setSchool(null);
      setSchoolReady(true);
      return;
    }
    let cancelled = false;
    setSchoolReady(false);
    schoolApi
      .mine()
      .then((result) => {
        if (!cancelled) setSchool(result);
      })
      .catch(() => {
        /* The shell still works without it; screens fall back to neutral
           wording rather than blocking on a settings lookup. */
        if (!cancelled) setSchool(null);
      })
      .finally(() => { if (!cancelled) setSchoolReady(true); });
    return () => {
      cancelled = true;
    };
  }, [user, booting, isSuperAdmin]);

  const value = useMemo(
    () => ({
      user,
      booting,
      logoutReason,
      isSuperAdmin,
      isAdmin: user?.role === 'admin',
      isTeacher: user?.role === 'teacher',

      school,
      schoolReady,
      loadSchool,
      /* Does this school track lesson units at all? Drives whether the PACE
         screens appear. Defaults to false, so a school whose settings have not
         loaded sees the smaller, always-valid version of the app rather than a
         screen it may have no use for. */
      tracksUnits: Boolean(school?.tracks_units),
      /* What this school calls them. "PACE" at a School of Tomorrow school,
         "Module" elsewhere — never hard-coded in a screen. */
      unitLabel: school?.unit_label_singular || 'Module',
      unitLabelPlural: school?.unit_label_plural || 'Modules',
      passingMark: school?.passing_mark ?? 75,
      /* How the school divides its year, from School Settings → Grading:
         how many periods, and what one is called ("Quarter", "Term"…). */
      gradingPeriodCount: school?.grading_periods ?? 3,
      periodLabel: school?.grading_period_label || 'Quarter',

      signIn,
      signOut,
      updateProfile,
      refreshProfile,
    }),
    [user, booting, logoutReason, isSuperAdmin, school, schoolReady, loadSchool, signIn, signOut, updateProfile, refreshProfile],
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
      {!booting && !user && logoutReason === 'idle' && (
        <SessionExpiredModal onDismiss={dismissLogoutNotice} />
      )}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>.');
  return context;
}
