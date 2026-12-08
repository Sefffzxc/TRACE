/* Real application, synthetic API, and a controlled browser clock.
   Run from the repository: node frontend/tests/session-timeout-browser.cjs */
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('../../audit/runtime/node_modules/playwright');
const frontend = path.resolve(__dirname, '..');
const initialTime = new Date('2026-12-08T04:00:00Z');
const profile = { id: 'synthetic-operator', role: 'super_admin', first_name: 'Synthetic',
  last_name: 'Operator', email: 'operator@example.com', requires_password_change: false };
let bundle;
const server = http.createServer((req, res) => {
  if (req.url === '/bundle.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(bundle);
  } else {
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><div id="root"></div><script type="module" src="/bundle.js"></script>');
  }
});

async function fixture(browser, origin) {
  const context = await browser.newContext();
  await context.addInitScript(({ user, now }) => {
    if (location.protocol !== 'http:') return;
    if (localStorage.getItem('test.seeded')) return;
    localStorage.setItem('test.seeded', '1');
    localStorage.setItem('trace.user', JSON.stringify(user));
    localStorage.setItem('trace.access_token', 'initial-access');
    localStorage.setItem('trace.refresh_token', 'initial-refresh');
    localStorage.setItem('trace.idle_session', JSON.stringify({ id: 'initial-session', lastActivity: now }));
  }, { user: profile, now: initialTime.getTime() + 1000 });
  const state = { heartbeats: 0, refreshes: 0, background: 0, rejectBackground: false,
    serverIdle: false, holdRefresh: false, releaseRefresh: null, errors: [] };
  context.on('page', (page) => page.on('pageerror', (error) => state.errors.push(error.message)));
  await context.route('**/api/**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': '*', 'access-control-allow-headers': '*' };
    const json = (body, status = 200) => route.fulfill({ status, json: body, headers });
    const empty = () => route.fulfill({ status: 204, headers });
    if (request.method() === 'OPTIONS') return empty();
    if (pathname === '/api/auth/me') return json(profile);
    if (pathname === '/api/schools') return json([]);
    if (pathname === '/api/auth/captcha-config') return json({ enabled: false });
    if (pathname === '/api/auth/activity') { state.heartbeats++; return empty(); }
    if (pathname === '/api/auth/logout') return empty();
    if (pathname === '/api/auth/login') return json({ access_token: 'new-login-access', refresh_token: 'new-login-refresh', user: profile });
    if (pathname === '/api/background') {
      state.background++;
      if (state.serverIdle) return json({ detail: { code: 'session_idle_timeout', message: 'Session timed out.' } }, 401);
      return json(state.rejectBackground ? { detail: 'Access token expired.' } : { ok: true }, state.rejectBackground ? 401 : 200);
    }
    if (pathname === '/api/auth/refresh') {
      state.refreshes++;
      if (state.holdRefresh) await new Promise((resolve) => { state.releaseRefresh = resolve; });
      state.rejectBackground = false;
      return json({ access_token: 'refreshed-access', refresh_token: 'refreshed-refresh', user: profile });
    }
    throw new Error(`Unexpected mocked endpoint: ${pathname}`);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.install({ time: initialTime });
  await page.clock.pauseAt(new Date(initialTime.getTime() + 1000));
  await page.goto(`${origin}/schools`);
  await page.getByRole('heading', { name: 'Schools', exact: true }).waitFor();
  return { page, context, state };
}

async function signedOut(page) {
  try {
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
  } catch (error) {
    process.stderr.write(JSON.stringify(await page.evaluate(() => ({ now: Date.now(), session: localStorage.getItem('trace.idle_session'), signedIn: Boolean(localStorage.getItem('trace.access_token')), url: location.pathname, body: document.body.innerText.slice(0, 600) }))) + '\n');
    throw error;
  }
  assert.equal(new URL(page.url()).pathname, '/login');
  assert.match(await page.getByRole('status').first().innerText(), /10 minutes of inactivity/);
  assert.equal(await page.evaluate(() => localStorage.getItem('trace.access_token')), null);
  assert.equal(await page.evaluate(() => localStorage.getItem('trace.refresh_token')), null);
}

async function run() {
  const { build } = await import(pathToFileURL(path.join(frontend, 'node_modules/vite/dist/node/index.js')).href);
  const virtualEntry = path.join(frontend, 'session-timeout-harness.jsx').replace(/\\/g, '/');
  const entry = `
    import React from 'react'; import { createRoot } from 'react-dom/client';
    import App from './src/App';
    import { api, tokens, expireSession } from './src/api/client';
    window.testApi=api; window.testTokens=tokens; window.expireTestSession=expireSession;
    createRoot(document.getElementById('root')).render(<React.StrictMode><App/></React.StrictMode>);
  `;
  const result = await build({ configFile: false, root: frontend, logLevel: 'error',
    esbuild: { jsx: 'automatic' }, define: { 'import.meta.env.VITE_API_URL': JSON.stringify('http://api.invalid') },
    plugins: [{ name: 'timeout-harness', resolveId(id) { if (id === virtualEntry) return id; }, load(id) { if (id === virtualEntry) return entry; } }],
    build: { write: false, minify: false, rollupOptions: { input: virtualEntry, output: { inlineDynamicImports: true } } } });
  bundle = result.output.find((item) => item.type === 'chunk').code;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const allErrors = [];
  try {
    {
      const { page, context, state } = await fixture(browser, origin);
      await page.clock.fastForward(300000);
      await page.evaluate(() => window.testApi.get('/api/background'));
      await page.clock.fastForward(299999);
      assert.equal(new URL(page.url()).pathname, '/schools');
      await page.clock.fastForward(1);
      await signedOut(page);
      assert.equal(state.heartbeats, 0, 'background requests do not count as input');
      await page.reload();
      await signedOut(page);
      await page.goto(`${origin}/schools`);
      await signedOut(page);
      allErrors.push(...state.errors);
      await context.close();
    }
    {
      const { page, context, state } = await fixture(browser, origin);
      await page.clock.fastForward(540000);
      await page.bringToFront();
      const heartbeat = page.waitForResponse('**/api/auth/activity');
      await page.keyboard.press('Tab');
      const activity = await page.evaluate(() => JSON.parse(localStorage.getItem('trace.idle_session')).lastActivity);
      await page.clock.runFor(30000);
      await heartbeat;
      assert.equal(state.heartbeats, 1, 'input sends a throttled trailing heartbeat');
      await page.reload();
      await page.getByRole('heading', { name: 'Schools', exact: true }).waitFor();
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('trace.idle_session')).lastActivity), activity, 'reload preserves the idle deadline');
      await page.clock.fastForward(569999);
      assert.equal(new URL(page.url()).pathname, '/schools');
      await page.clock.fastForward(1);
      await signedOut(page);
      allErrors.push(...state.errors);
      await context.close();
    }
    {
      const { page, context, state } = await fixture(browser, origin);
      await page.clock.setSystemTime(new Date(initialTime.getTime() + 601001));
      await page.mouse.move(30, 30);
      await signedOut(page);
      assert.equal(state.heartbeats, 0, 'first input after sleep cannot revive the session');
      allErrors.push(...state.errors);
      await context.close();
    }
    {
      const { page, context, state } = await fixture(browser, origin);
      await page.evaluate(() => {
        const session = JSON.parse(localStorage.getItem('trace.idle_session'));
        session.lastActivity = Date.now() - 600001;
        localStorage.setItem('trace.idle_session', JSON.stringify(session));
      });
      await page.reload();
      await signedOut(page);
      allErrors.push(...state.errors);
      await context.close();
    }
    {
      const { page, context, state } = await fixture(browser, origin);
      await page.clock.fastForward(540000);
      const second = await context.newPage();
      await second.goto(`${origin}/schools`);
      await second.getByRole('heading', { name: 'Schools', exact: true }).waitFor();
      await second.bringToFront();
      await second.keyboard.press('Tab');
      await page.clock.fastForward(60000);
      assert.equal(new URL(page.url()).pathname, '/schools', 'activity in another tab extends the shared session');
      await second.evaluate(() => window.expireTestSession('idle'));
      await signedOut(page);
      await signedOut(second);
      allErrors.push(...state.errors);
      await context.close();
    }
    {
      const { page, context, state } = await fixture(browser, origin);
      state.serverIdle = true;
      await page.evaluate(() => window.testApi.get('/api/background').catch(() => null));
      await signedOut(page);
      assert.equal(state.refreshes, 0, 'server idle rejection never attempts refresh');
      allErrors.push(...state.errors);
      await context.close();
    }
    {
      const { page, context, state } = await fixture(browser, origin);
      state.rejectBackground = true;
      state.holdRefresh = true;
      const refreshStarted = page.waitForRequest('**/api/auth/refresh');
      await page.evaluate(() => { window.pendingRequest = window.testApi.get('/api/background').catch(() => null); });
      await refreshStarted;
      await page.evaluate(() => window.expireTestSession('idle'));
      await signedOut(page);
      await page.locator('#email').fill('operator@example.com');
      await page.getByLabel('Password', { exact: true }).fill('SyntheticPassword1!');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByRole('heading', { name: 'Schools', exact: true }).waitFor();
      state.releaseRefresh();
      await page.evaluate(() => window.pendingRequest);
      assert.equal(await page.evaluate(() => localStorage.getItem('trace.access_token')), 'new-login-access', 'late refresh cannot replace the new login');
      allErrors.push(...state.errors);
      await context.close();
    }
    assert.deepEqual(allErrors, []);
    process.stdout.write('Passed: idle boundary, background polling, activity renewal, reload, sleep, shared tabs, server rejection, and stale refresh after a new login.\n');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((error) => { process.stderr.write(`${error.stack}\n`); server.close(); process.exitCode = 1; });
