/**
 * Every call the UI makes to the API, named after what it does rather than
 * where it lives — so a route change on the server is a one-line edit here.
 */
import { api, deviceId } from './client';

/* ── Schools ─────────────────────────────────────────────────────────────────
 * One deployment, many schools. `directory` and `register` are the only two
 * calls here that work without signing in — a teacher has to be able to find
 * their school before they have an account, and a school head has to be able
 * to register one before anyone does.
 */
export const schoolApi = {
  // Public: approved schools only, name and city only.
  directory: (search) => api.get('/api/schools/directory', { search }, { auth: false }),
  register: (payload) => api.post('/api/schools/register', payload, { auth: false }),

  // The signed-in user's own school, and its settings.
  mine: () => api.get('/api/schools/me'),
  updateMine: (payload) => api.patch('/api/schools/me', payload),

  // System operator only.
  list: (params) => api.get('/api/schools', params),
  applicationHistory: (schoolId) => api.get(`/api/schools/${schoolId}/application-history`),
  decide: (schoolId, action, reason) =>
    api.patch(`/api/schools/${schoolId}`, { action, reason }),
};

/* ── Authentication ──────────────────────────────────────────────────────── */
export const authApi = {
  captchaConfig: () => api.get('/api/auth/captcha-config', undefined, { auth: false }),
  register: (payload) => api.post('/api/auth/register', payload, { auth: false }),
  requestRegistrationEmail: (payload) => api.post('/api/auth/registration-email/request', payload, { auth: false }),
  verifyRegistrationEmail: (payload) => api.post('/api/auth/registration-email/verify', payload, { auth: false }),

  requestResubmission: (email, captchaToken) => api.post(
    '/api/auth/resubmission/request',
    { email, ...(captchaToken ? { captcha_token: captchaToken } : {}) },
    { auth: false },
  ),
  verifyResubmission: (email, challengeId, code) => api.post(
    '/api/auth/resubmission/verify', { email, challenge_id: challengeId, code }, { auth: false },
  ),
  resubmitApplication: (payload) => api.post('/api/auth/resubmission/submit', payload, { auth: false }),

  login: (email, password, captchaToken) =>
    api.post(
      '/api/auth/login',
      {
        email,
        password,
        ...(captchaToken ? { captcha_token: captchaToken } : {}),
        device_id: deviceId(),
        device_name: navigator.userAgent.slice(0, 120),
      },
      { auth: false },
    ),

  verifyOtp: (userId, code) =>
    api.post(
      '/api/auth/verify-otp',
      {
        user_id: userId,
        code,
        device_id: deviceId(),
        device_name: navigator.userAgent.slice(0, 120),
      },
      { auth: false },
    ),

  forgotPassword: (email) => api.post('/api/auth/forgot-password', { email }, { auth: false }),

  verifyResetOtp: (email, code) =>
    api.post('/api/auth/verify-reset-otp', { email, code }, { auth: false }),

  resetPassword: (token, newPassword, confirmPassword) =>
    api.post(
      '/api/auth/reset-password',
      { token, new_password: newPassword, confirm_password: confirmPassword },
      { auth: false },
    ),

  logout: () => api.post('/api/auth/logout'),
  activity: (idleForMs = 0) => api.post('/api/auth/activity', { idle_for_ms: idleForMs }),
  me: () => api.get('/api/auth/me'),
};

/* ── Staff ───────────────────────────────────────────────────────────────── */
export const staffApi = {
  list: (params) => api.get('/api/staff', params),
  teachers: () => api.get('/api/staff/teachers'),
  pending: () => api.get('/api/staff/pending'),
  applicationList: (status) => api.get('/api/staff/applications', { status }),
  applicationHistory: (staffId) => api.get(`/api/staff/${staffId}/application-history`),
  auditLogs: (params) => api.get('/api/staff/audit-logs', params),
  me: () => api.get('/api/staff/me'),
  updateMe: (payload) => api.patch('/api/staff/me', payload),
  changePassword: (currentPassword, newPassword) =>
    api.post('/api/staff/me/password', {
      current_password: currentPassword,
      new_password: newPassword,
    }),
  completeRequiredPasswordChange: (newPassword, confirmPassword) =>
    api.post('/api/staff/me/required-password', {
      new_password: newPassword,
      confirm_password: confirmPassword,
    }),
  uploadPhoto: (file) => {
    const form = new FormData();
    form.append('file', file);
    return api.post('/api/staff/me/photo', form);
  },
  removePhoto: () => api.delete('/api/staff/me/photo'),
  adminAction: (staffId, action, extra = {}) =>
    api.patch(`/api/staff/${staffId}`, { action, ...extra }),
  remove: (staffId) => api.delete(`/api/staff/${staffId}`),
};

export const emailCorrectionApi = {
  requestTeacher: (staffId, payload) => api.post(`/api/staff/${staffId}/email-correction`, payload),
  requestPrincipal: (schoolId, payload) => api.post(`/api/schools/${schoolId}/principal-email-correction`, payload),
  verify: (payload) => api.post('/api/auth/email-correction/verify', payload, { auth: false }),
};

/* ── Class management ────────────────────────────────────────────────────── */
export const schoolYearApi = {
  list: () => api.get('/api/school-years'),
  current: () => api.get('/api/school-years/current'),
  create: (payload) => api.post('/api/school-years', payload),
  update: (id, payload) => api.patch(`/api/school-years/${id}`, payload),
  remove: (id) => api.delete(`/api/school-years/${id}`),
};

export const gradeLevelApi = {
  list: () => api.get('/api/grade-levels'),
  create: (payload) => api.post('/api/grade-levels', payload),
  createWithSections: (payload) => api.post('/api/grade-levels/with-sections', payload),
  update: (id, payload) => api.patch(`/api/grade-levels/${id}`, payload),
  updateWithSections: (id, payload) => api.patch(`/api/grade-levels/${id}/with-sections`, payload),
  remove: (id) => api.delete(`/api/grade-levels/${id}`),
};

export const sectionApi = {
  list: (params) => api.get('/api/sections', params),
  create: (payload) => api.post('/api/sections', payload),
  update: (id, payload) => api.patch(`/api/sections/${id}`, payload),
  remove: (id) => api.delete(`/api/sections/${id}`),
};

export const subjectApi = {
  list: (params) => api.get('/api/subjects', params),
  create: (payload) => api.post('/api/subjects', payload),
  update: (id, payload) => api.patch(`/api/subjects/${id}`, payload),
  remove: (id) => api.delete(`/api/subjects/${id}`),
};

export const assignmentApi = {
  list: (params) => api.get('/api/teacher-assignments', params),
  /* The signed-in teacher's own classes: what they may grade. */
  mine: () => api.get('/api/my-classes'),
  create: (payload) => api.post('/api/teacher-assignments', payload, { schoolYearId: payload.school_year_id }),
  review: (id, payload) => api.post(`/api/teacher-assignments/${id}/review`, payload, { schoolYearId: payload.school_year_id }),
  remove: (id, options) => api.delete(`/api/teacher-assignments/${id}`, options),
};

export const adviserApi = {
  list: () => api.get('/api/section-advisers'),
  set: (sectionId, payload) => api.put(`/api/sections/${sectionId}/adviser`, payload, { schoolYearId: payload.school_year_id }),
  remove: (sectionId, options) => api.delete(`/api/sections/${sectionId}/adviser`, options),
};

/* ── Students ────────────────────────────────────────────────────────────── */
export const studentApi = {
  returning: (params) => api.get('/api/students/returning', params),
  list: (params) => api.get('/api/students', params),
  get: (id) => api.get(`/api/students/${id}`),
  profile: (id) => api.get(`/api/students/${id}/profile`),
  create: (payload) => api.post('/api/students', payload, { schoolYearId: payload.school_year_id }),
  update: (id, payload) => api.patch(`/api/students/${id}`, payload),
  remove: (id) => api.delete(`/api/students/${id}`),
};

export const enrollmentApi = {
  list: (params) => api.get('/api/enrollments', params),
  create: (payload) => api.post('/api/enrollments', payload, { schoolYearId: payload.school_year_id }),
  update: (id, payload) => api.patch(`/api/enrollments/${id}`, payload),
  remove: (id) => api.delete(`/api/enrollments/${id}`),
};

/* ── PACE & early warning ────────────────────────────────────────────────── */
export const paceApi = {
  list: (params) => api.get('/api/paces', params),
  create: (payload) => api.post('/api/paces', payload),
  update: (id, payload) => api.patch(`/api/paces/${id}`, payload),
  // `context` carries the section, subject and grading period of the class
  // record being saved. The server needs them to look up the highest possible
  // scores and the weights, which it will not accept from the client.
  bulkSave: (entries, context = {}) =>
    api.post('/api/paces/bulk', { entries, ...context }, { schoolYearId: context.school_year_id }),
  remove: (id) => api.delete(`/api/paces/${id}`),
};

/** The class record's header: the HIGHEST POSSIBLE SCORE row and the weights. */
export const classRecordApi = {
  summary: (params) => api.get('/api/grade-summary', params),
  getSetup: (params) => api.get('/api/class-record/setup', params),
  saveSetup: (params, payload) =>
    api.put(
      `/api/class-record/setup?section_id=${params.section_id}` +
        `&subject_id=${params.subject_id}&grading_period=${params.grading_period}`,
      payload,
      { schoolYearId: params.school_year_id },
    ),
  /** Read a DepEd E-Class Record workbook; with save it is imported. */
  importFile: (file, { section_id, subject_id, school_year_id, save = false, roster_only = false }) => {
    const form = new FormData();
    form.append('file', file);
    form.append('section_id', section_id);
    if (subject_id != null) form.append('subject_id', subject_id);
    if (roster_only) form.append('roster_only', 'true');
    form.append('save', save ? 'true' : 'false');
    return api.post('/api/class-record/import', form, { schoolYearId: school_year_id });
  },
};

export const warningApi = {
  list: (params) => api.get('/api/early-warnings', params),
  summary: (params) => api.get('/api/early-warnings/summary', params),
  update: (id, payload) => api.patch(`/api/early-warnings/${id}`, payload),
};

/* ── Dashboard ───────────────────────────────────────────────────────────── */
export const dashboardApi = {
  load: () => api.get('/api/dashboard'),
  /* The principal's view: the school and its teachers. */
  admin: () => api.get('/api/dashboard/admin'),
};

/* ── AI risk classification ──────────────────────────────────────────────────
 * The trained model runs as its own service; the backend calls it and logs the
 * answer. `status` doubles as the warm-up ping — on free hosting the model
 * service sleeps after 15 minutes and takes about a minute to wake, so the app
 * pings it on load rather than letting the first save time out.
 */
export const aiApi = {
  status: (wake = true) => api.get('/api/ai/status', { wake }),
  modelCard: () => api.get('/api/ai/model-card'),
  predictions: (params) => api.get('/api/ai/predictions', params),
  prediction: (id) => api.get(`/api/ai/predictions/${id}`),
  summary: () => api.get('/api/ai/summary'),
  rescore: (payload = {}) => api.post('/api/ai/rescore', payload),
};
