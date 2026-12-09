import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import bcrypt from 'bcrypt';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import app, { closeAppResources, SESSION_COOKIE_NAME } from '../../app.js';
import {
  CSRF_COOKIE_NAME,
  CSRF_ERROR_MESSAGE,
  csrfErrorHandler,
  csrfProtectionMiddleware,
  csrfTokenMiddleware,
  shouldSkipCsrfProtection,
} from '../../src/config/csrf.js';
import db from '../../src/models/index.js';
import {
  extractCookieFromSetCookie,
  extractCsrfTokenFromHtml,
  fetchCsrfToken,
  loginWithCsrf,
  withCsrfHeaders,
} from '../helpers/csrfTestUtils.js';

const { AuditLog, InifapCode, Notification, User, sequelize } = db;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '../..');
const avatarsDir = path.join(rootDir, 'public/images/avatars');

const VALID_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

afterAll(closeAppResources);

const createUniqueUser = async (role = 'inifap') => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const password = 'ValidPassword123!';
  const password_hash = await bcrypt.hash(password, 10);
  const user = await User.create({
    full_name: `Usuario CSRF ${role}`,
    email: `csrf_${role}_${suffix}@agrosystem.test`,
    password_hash,
    role,
    status: 'activo',
  });
  return { user, password };
};

const cleanupUserArtifacts = async (userIds = [], codeIds = []) => {
  if (userIds.length > 0) {
    await sequelize.query(
      `DELETE FROM "session" WHERE (sess -> 'passport' ->> 'user') IN (:uids)`,
      { replacements: { uids: userIds.map(String) } },
    );
    await AuditLog.destroy({ where: { user_id: userIds } });
    await Notification.destroy({ where: { actor_id: userIds } });
    await Notification.destroy({ where: { user_id: userIds } });
  }
  if (codeIds.length > 0) {
    await InifapCode.destroy({ where: { id: codeIds } });
  }
  if (userIds.length > 0) {
    await User.destroy({ where: { id: userIds } });
  }
};

describe('🛡️ CSRF-1 Core Infrastructure (CSRF_ENFORCE=true)', () => {
  const originalEnforce = process.env.CSRF_ENFORCE;

  beforeEach(() => {
    process.env.CSRF_ENFORCE = 'true';
  });

  afterEach(() => {
    if (originalEnforce === undefined) {
      delete process.env.CSRF_ENFORCE;
    } else {
      process.env.CSRF_ENFORCE = originalEnforce;
    }
    jest.restoreAllMocks();
  });

  it('permite POST válido con cookie y token (X-CSRF-Token y _csrf)', async () => {
    const { user, password } = await createUniqueUser('inifap');
    try {
      const agent = request.agent(app);
      const loginRes = await loginWithCsrf(agent, {
        email: user.email,
        password,
      });
      expect(loginRes.status).toBe(302);
      expect(loginRes.headers.location).toBe('/');

      const { token: profileToken } = await fetchCsrfToken(agent, '/profile');
      expect(profileToken).toMatch(/^[0-9a-f]+\.[0-9a-f]+$/i);

      // Token en body URL-encoded (_csrf)
      const bodyPostRes = await agent
        .post('/profile')
        .type('form')
        .send({ _csrf: profileToken, full_name: 'Nombre Actualizado CSRF' });
      expect(bodyPostRes.status).toBe(302);

      // Token en cabecera X-CSRF-Token
      const headerPostRes = await agent
        .post('/profile')
        .set(withCsrfHeaders(profileToken))
        .type('form')
        .send({ full_name: 'Nombre Header CSRF' });
      expect(headerPostRes.status).toBe(302);
    } finally {
      await cleanupUserArtifacts([user.id]);
    }
  });

  it('rechaza POST sin token con HTTP 403 JSON o HTML (layout público y privado con meta csrf-token)', async () => {
    const { user, password } = await createUniqueUser('inifap');
    try {
      // JSON vía X-Requested-With: fetch
      const fetchRes = await request(app)
        .post('/auth/login')
        .set('X-Requested-With', 'fetch')
        .send({ email: user.email, password });
      expect(fetchRes.status).toBe(403);
      expect(fetchRes.body).toEqual({
        ok: false,
        error: CSRF_ERROR_MESSAGE,
      });

      // JSON vía Accept: application/json
      const acceptJsonRes = await request(app)
        .post('/auth/login')
        .set('Accept', 'application/json')
        .send({ email: user.email, password });
      expect(acceptJsonRes.status).toBe(403);
      expect(acceptJsonRes.body).toEqual({
        ok: false,
        error: CSRF_ERROR_MESSAGE,
      });

      // HTML público (sin sesión) -> errors/403 con meta csrf-token
      const htmlPublicRes = await request(app)
        .post('/auth/login')
        .set('Accept', 'text/html')
        .type('form')
        .send({ email: user.email, password });
      expect(htmlPublicRes.status).toBe(403);
      expect(htmlPublicRes.text).toContain(CSRF_ERROR_MESSAGE);
      expect(extractCsrfTokenFromHtml(htmlPublicRes.text)).not.toBe('');

      // HTML privado (usuario INIFAP en /private/profile) -> layout privado + errors/403
      const agent = request.agent(app);
      await loginWithCsrf(agent, { email: user.email, password });
      const htmlPrivateRes = await agent
        .post('/private/profile')
        .set('Accept', 'text/html')
        .type('form')
        .send({ full_name: 'Bloqueado Sin Token' });
      expect(htmlPrivateRes.status).toBe(403);
      expect(htmlPrivateRes.text).toContain(CSRF_ERROR_MESSAGE);
      expect(htmlPrivateRes.text).toContain('Ir al Dashboard INIFAP');
      expect(extractCsrfTokenFromHtml(htmlPrivateRes.text)).not.toBe('');
    } finally {
      await cleanupUserArtifacts([user.id]);
    }
  });

  it('monta csrfProtectionMiddleware antes que csrfTokenMiddleware y rechaza sin emitir token previo', () => {
    const order = [];
    const req = {
      method: 'POST',
      path: '/private/profile',
      headers: {},
      body: {},
      query: {},
      cookies: {},
    };
    const res = {
      locals: {},
      cookie: jest.fn(() => {
        order.push('emit_cookie');
      }),
    };
    const next = jest.fn((err) => {
      order.push(err ? 'reject_csrf' : 'pass_protection');
    });

    csrfProtectionMiddleware(req, res, next);
    expect(order).toEqual(['reject_csrf']);
    expect(res.cookie).not.toHaveBeenCalled();
    expect(res.locals.csrfToken).toBeUndefined();
  });

  it('rechaza POST con token alterado o de otra sesión (sessionID distinto) con 403', async () => {
    const userA = await createUniqueUser('inifap');
    const userB = await createUniqueUser('inifap');
    try {
      const agentA = request.agent(app);
      const agentB = request.agent(app);
      const loginResA = await loginWithCsrf(agentA, {
        email: userA.user.email,
        password: userA.password,
      });
      await loginWithCsrf(agentB, {
        email: userB.user.email,
        password: userB.password,
      });

      const { token: tokenA } = await fetchCsrfToken(agentA, '/profile');
      const { token: tokenB } = await fetchCsrfToken(agentB, '/profile');
      const cookieA = extractCookieFromSetCookie(
        loginResA.headers['set-cookie'],
        CSRF_COOKIE_NAME,
      );

      // Token alterado
      const tampered = `${tokenB.slice(0, -4)}0000`;
      const tamperedRes = await agentB
        .post('/profile')
        .set(withCsrfHeaders(tampered, { 'X-Requested-With': 'fetch' }))
        .type('form')
        .send({ full_name: 'Alterado' });
      expect(tamperedRes.status).toBe(403);

      // Token de sesión A usado sobre sesión B
      const crossTokenRes = await agentB
        .post('/profile')
        .set(withCsrfHeaders(tokenA, { 'X-Requested-With': 'fetch' }))
        .type('form')
        .send({ full_name: 'Cruzado Token' });
      expect(crossTokenRes.status).toBe(403);

      // Par cookie+token completo de sesión A enviado con sid de sesión B
      const sidBCookies = await agentB
        .get('/profile')
        .then((r) => r.request.cookies || '');
      expect(cookieA).toBeTruthy();
      expect(sidBCookies).toBeDefined();

      const profileBPage = await agentB.get('/profile');
      const rawCookieHeaderB = String(
        profileBPage.req?.getHeader?.('Cookie') || '',
      );
      const sidMatch = rawCookieHeaderB.match(
        new RegExp(`${SESSION_COOKIE_NAME}=[^;]+`),
      );
      expect(sidMatch).toBeTruthy();

      const forgedRes = await request(app)
        .post('/profile')
        .set('Cookie', `${sidMatch[0]}; ${CSRF_COOKIE_NAME}=${cookieA}`)
        .set(withCsrfHeaders(tokenA, { 'X-Requested-With': 'fetch' }))
        .type('form')
        .send({ full_name: 'Sid B con Par CSRF A' });
      expect(forgedRes.status).toBe(403);
    } finally {
      await cleanupUserArtifacts([userA.user.id, userB.user.id]);
    }
  });

  it('rota el token tras req.session.regenerate en login e inifap-upgrade y limpia cookie en logout', async () => {
    const farmer = await createUniqueUser('agricultor');
    const rawCode = `AGS-CSRF-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const codeHash = crypto.createHash('sha256').update(rawCode).digest('hex');
    const codeRecord = await InifapCode.create({
      code: rawCode,
      code_hash: codeHash,
      code_masked: `AGS-CSRF-****-${rawCode.slice(-4)}`,
      is_used: false,
    });

    try {
      const agent = request.agent(app);

      // 1) Pre-login anonymous token vs post-login rotated token
      const { token: anonToken } = await fetchCsrfToken(agent, '/auth/login');
      expect(anonToken).toBeTruthy();

      const loginRes = await agent
        .post('/auth/login')
        .set(withCsrfHeaders(anonToken))
        .send({
          email: farmer.user.email,
          password: farmer.password,
          _csrf: anonToken,
        });
      expect(loginRes.status).toBe(302);
      const loginCsrfCookie = extractCookieFromSetCookie(
        loginRes.headers['set-cookie'],
        CSRF_COOKIE_NAME,
      );
      expect(loginCsrfCookie).toBeTruthy();
      expect(loginCsrfCookie).not.toBe(anonToken);

      // El token previo al login queda rechazado tras req.session.regenerate
      const stalePreLoginRes = await agent
        .post('/profile')
        .set(withCsrfHeaders(anonToken, { 'X-Requested-With': 'fetch' }))
        .type('form')
        .send({ full_name: 'Token Viejo Login' });
      expect(stalePreLoginRes.status).toBe(403);

      // 2) Pre-upgrade token vs post-upgrade rotated token
      const { token: preUpgradeToken } = await fetchCsrfToken(
        agent,
        '/auth/inifap-upgrade',
      );
      const upgradeRes = await agent
        .post('/auth/inifap-upgrade')
        .set(withCsrfHeaders(preUpgradeToken))
        .send({
          secret_code: rawCode,
          job_title: 'Investigador CSRF',
          _csrf: preUpgradeToken,
        });
      expect(upgradeRes.status).toBe(302);
      expect(upgradeRes.headers.location).toBe('/dashboard');
      const upgradedCookie = extractCookieFromSetCookie(
        upgradeRes.headers['set-cookie'],
        CSRF_COOKIE_NAME,
      );
      expect(upgradedCookie).toBeTruthy();
      expect(upgradedCookie).not.toBe(preUpgradeToken);

      // El token previo al upgrade queda rechazado con 403
      const staleUpgradeRes = await agent
        .post('/profile')
        .set(withCsrfHeaders(preUpgradeToken, { 'X-Requested-With': 'fetch' }))
        .type('form')
        .send({ full_name: 'Token Viejo Upgrade' });
      expect(staleUpgradeRes.status).toBe(403);

      // El token rotado tras upgrade es aceptado en logout
      const { token: currentToken } = await fetchCsrfToken(agent, '/dashboard');
      const logoutRes = await agent
        .post('/auth/logout')
        .set(withCsrfHeaders(currentToken))
        .send({ _csrf: currentToken });
      expect(logoutRes.status).toBe(302);
      expect(logoutRes.headers.location).toBe('/auth/login');

      const setCookies = logoutRes.headers['set-cookie'] || [];
      const clearedCsrf = setCookies.find((c) =>
        c.startsWith(`${CSRF_COOKIE_NAME}=;`),
      );
      expect(clearedCsrf).toBeDefined();
      expect(clearedCsrf).toMatch(/Path=\//i);
      expect(clearedCsrf).toMatch(/HttpOnly/i);
      expect(clearedCsrf).toMatch(/SameSite=Lax/i);
      expect(clearedCsrf).toMatch(/Expires=Thu, 01 Jan 1970 00:00:00 GMT/i);
    } finally {
      await cleanupUserArtifacts([farmer.user.id], [codeRecord.id]);
    }
  });

  it('rechaza multipart/form-data sin token con 403 ANTES de Multer sin escribir en disco', async () => {
    const { user, password } = await createUniqueUser('inifap');
    await fs.mkdir(avatarsDir, { recursive: true });
    const filesBefore = await fs.readdir(avatarsDir);

    try {
      const agent = request.agent(app);
      await loginWithCsrf(agent, { email: user.email, password });

      const multipartRes = await agent
        .post('/profile/avatar')
        .set('X-Requested-With', 'fetch')
        .attach('avatar', VALID_PNG_1X1, 'test-csrf-avatar.png');

      expect(multipartRes.status).toBe(403);
      expect(multipartRes.body).toEqual({
        ok: false,
        error: CSRF_ERROR_MESSAGE,
      });

      const filesAfter = await fs.readdir(avatarsDir);
      expect(filesAfter).toEqual(filesBefore);
    } finally {
      await cleanupUserArtifacts([user.id]);
    }
  });

  it('permite bypass controlado únicamente en coincidencia exacta POST /api/csp-report', async () => {
    expect(
      shouldSkipCsrfProtection(
        { method: 'POST', path: '/api/csp-report' },
        { CSRF_ENFORCE: 'true' },
      ),
    ).toBe(true);
    expect(
      shouldSkipCsrfProtection(
        { method: 'POST', path: '/api/csp-report/extra' },
        { CSRF_ENFORCE: 'true' },
      ),
    ).toBe(false);
    expect(
      shouldSkipCsrfProtection(
        { method: 'PUT', path: '/api/csp-report' },
        { CSRF_ENFORCE: 'true' },
      ),
    ).toBe(false);

    const subApp = express();
    subApp.use(express.json());
    subApp.use(cookieParser());
    subApp.use(csrfProtectionMiddleware);
    subApp.use(csrfTokenMiddleware);
    subApp.post('/api/csp-report', (_req, res) => res.status(204).end());
    subApp.post('/api/csp-report/extra', (_req, res) => res.status(200).end());
    subApp.use(csrfErrorHandler);

    const allowedRes = await request(subApp)
      .post('/api/csp-report')
      .send({ 'csp-report': { 'blocked-uri': 'inline' } });
    expect(allowedRes.status).toBe(204);

    const extraRes = await request(subApp)
      .post('/api/csp-report/extra')
      .set('Accept', 'application/json')
      .send({});
    expect(extraRes.status).toBe(403);

    // En la app real, POST /api/csp-report pasa la capa CSRF sin recibir rechazo CSRF
    const realAppRes = await request(app)
      .post('/api/csp-report')
      .set('Accept', 'application/json')
      .send({ 'csp-report': {} });
    expect(realAppRes.body?.error).not.toBe(CSRF_ERROR_MESSAGE);
  });

  it('mantiene layouts, partial shared/csrf-input, asyncUi.js, notifications-hub.js y loadtests alineados con CSRF', async () => {
    const [
      publicLayout,
      privateLayout,
      csrfInputPartial,
      authPanelScript,
      pdfScript,
      notifHubScript,
    ] = await Promise.all([
      fs.readFile(path.join(rootDir, 'src/views/layouts/public.hbs'), 'utf8'),
      fs.readFile(path.join(rootDir, 'src/views/layouts/private.hbs'), 'utf8'),
      fs.readFile(
        path.join(rootDir, 'src/views/partials/shared/csrf-input.hbs'),
        'utf8',
      ),
      fs.readFile(path.join(rootDir, 'loadtests/auth-panel.js'), 'utf8'),
      fs.readFile(path.join(rootDir, 'loadtests/pdf.js'), 'utf8'),
      fs.readFile(
        path.join(rootDir, 'public/js/shared/notifications-hub.js'),
        'utf8',
      ),
    ]);

    expect(publicLayout).toContain(
      '<meta name="csrf-token" content="{{csrfToken}}">',
    );
    expect(privateLayout).toContain(
      '<meta name="csrf-token" content="{{csrfToken}}">',
    );
    expect(csrfInputPartial.trim()).toBe(
      '<input type="hidden" name="_csrf" value="{{@root.csrfToken}}">',
    );

    // Contrato notifications-hub.js
    expect(notifHubScript).toContain('meta[name="csrf-token"]');
    expect(notifHubScript).toContain("headers['X-CSRF-Token'] = token");
    expect(notifHubScript).toContain("credentials: 'same-origin'");

    // Contrato k6 auth-panel.js y pdf.js
    for (const k6Content of [authPanelScript, pdfScript]) {
      expect(k6Content).toContain(
        "res.html('meta[name=\"csrf-token\"]').attr('content')",
      );
      expect(k6Content).toContain('agrosystem.csrf');
      expect(k6Content).toContain("'X-CSRF-Token'");
      expect(k6Content).toContain('profile');
    }

    // Contrato asyncUi.js
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevFetch = globalThis.fetch;
    try {
      globalThis.window = {
        location: {
          origin: 'http://localhost:3101',
          pathname: '/private/users',
        },
        setTimeout: jest.fn(() => 1),
        clearTimeout: jest.fn(),
        setInterval: jest.fn(() => 1),
        clearInterval: jest.fn(),
      };
      globalThis.document = {
        getElementById: () => ({
          classList: { add: () => {}, remove: () => {} },
          querySelector: () => ({ style: {} }),
        }),
        querySelector: (selector) =>
          selector === 'meta[name="csrf-token"]'
            ? { getAttribute: () => 'hmac.random123' }
            : null,
      };
      globalThis.fetch = jest.fn(async () => ({
        ok: false,
        status: 403,
        redirected: false,
        text: async () =>
          JSON.stringify({ ok: false, error: CSRF_ERROR_MESSAGE }),
      }));

      const asyncUi = await import('../../public/js/private/asyncUi.js');
      expect(asyncUi.getCsrfToken()).toBe('hmac.random123');

      const docResult = await asyncUi.fetchHtmlDocument(
        '/private/users/1/role',
        {
          method: 'POST',
        },
      );
      expect(globalThis.fetch).toHaveBeenCalledWith(
        '/private/users/1/role',
        expect.objectContaining({
          method: 'POST',
          credentials: 'same-origin',
          headers: expect.objectContaining({
            'X-CSRF-Token': 'hmac.random123',
          }),
        }),
      );
      expect(docResult.ok).toBe(false);
      expect(docResult.errorMessage).toBe(CSRF_ERROR_MESSAGE);
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.fetch = prevFetch;
    }
  });
});
