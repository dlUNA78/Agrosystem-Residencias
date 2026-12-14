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
import request from 'supertest';
import app, { closeAppResources } from '../../app.js';
import {
  cspReportLimiter,
  publicRateLimiter,
} from '../../src/middlewares/rateLimiter.js';
import db from '../../src/models/index.js';

const { AuditLog, Notification, User, sequelize } = db;

afterAll(closeAppResources);

const createTestUser = async () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const password = 'ValidPassword123!';
  const password_hash = await bcrypt.hash(password, 10);
  const user = await User.create({
    full_name: 'Usuario CSP Test',
    email: `csp_${suffix}@agrosystem.test`,
    password_hash,
    role: 'inifap',
    status: 'activo',
  });
  return { user, password };
};

const cleanupUser = async (userId) => {
  if (!userId) return;
  await sequelize.query(
    `DELETE FROM "session" WHERE (sess -> 'passport' ->> 'user') = :uid`,
    { replacements: { uid: String(userId) } },
  );
  await AuditLog.destroy({ where: { user_id: userId } });
  await Notification.destroy({ where: { actor_id: userId } });
  await Notification.destroy({ where: { user_id: userId } });
  await User.destroy({ where: { id: userId } });
};

describe('🛡️ CSP-1 Report-Only Policy & /api/csp-report Endpoint', () => {
  const originalEnforce = process.env.CSRF_ENFORCE;

  beforeEach(() => {
    cspReportLimiter.reset();
    publicRateLimiter.reset();
  });

  afterEach(() => {
    if (originalEnforce === undefined) {
      delete process.env.CSRF_ENFORCE;
    } else {
      process.env.CSRF_ENFORCE = originalEnforce;
    }
    cspReportLimiter.reset();
    publicRateLimiter.reset();
    jest.restoreAllMocks();
  });

  it('emite Content-Security-Policy-Report-Only sin header enforcing en rutas públicas y privadas', async () => {
    const { user, password } = await createTestUser();
    try {
      const publicHomeRes = await request(app).get('/');
      const publicLoginRes = await request(app).get('/auth/login');

      const agent = request.agent(app);
      const loginRes = await agent
        .post('/auth/login')
        .send({ email: user.email, password });
      expect(loginRes.status).toBe(302);
      const privateDashboardRes = await agent.get('/dashboard');

      for (const res of [publicHomeRes, publicLoginRes, privateDashboardRes]) {
        expect(res.status).toBe(200);
        const policy = res.headers['content-security-policy-report-only'];
        expect(policy).toBeDefined();
        expect(res.headers['content-security-policy']).toBeUndefined();
        expect(policy).toContain("default-src 'self'");
        expect(policy).toContain("script-src 'self'");
        expect(policy).toContain("script-src-attr 'none'");
        expect(policy).toContain("style-src 'self' 'unsafe-inline'");
        expect(policy).toContain('https://tile.openstreetmap.org');
        expect(policy).toContain('https://server.arcgisonline.com');
        expect(policy).toContain('https://images.unsplash.com');
        expect(policy).toContain("frame-src 'self'");
        expect(policy).toContain("object-src 'none'");
        expect(policy).toContain("base-uri 'self'");
        expect(policy).toContain("form-action 'self'");
        expect(policy).toContain("frame-ancestors 'none'");
        expect(policy).toContain('report-uri /api/csp-report');
        expect(policy).not.toContain('upgrade-insecure-requests');
      }
    } finally {
      await cleanupUser(user.id);
    }
  });

  it('acepta POST /api/csp-report con application/csp-report, reports+json y application/json devolviendo 204 sin Set-Cookie incluso con CSRF_ENFORCE=true', async () => {
    process.env.CSRF_ENFORCE = 'true';
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const cspReportPayload = JSON.stringify({
      'csp-report': {
        'document-uri': 'http://localhost:3101/dashboard?token=secreto#frag',
        'violated-directive': 'script-src-elem',
        'effective-directive': 'script-src',
        'blocked-uri': 'inline',
        disposition: 'report',
      },
    });

    const cspRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/csp-report')
      .send(cspReportPayload);
    expect(cspRes.status).toBe(204);
    expect(cspRes.headers['set-cookie']).toBeUndefined();

    const reportingApiPayload = JSON.stringify([
      {
        type: 'csp-violation',
        body: {
          documentURL: 'http://localhost:3101/private/lands',
          effectiveDirective: 'img-src',
          blockedURL: 'https://evil.example/pixel.png?leak=1',
          disposition: 'report',
        },
      },
    ]);

    const reportingRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/reports+json')
      .send(reportingApiPayload);
    expect(reportingRes.status).toBe(204);
    expect(reportingRes.headers['set-cookie']).toBeUndefined();

    const jsonRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/json')
      .send({
        'csp-report': {
          'violated-directive': 'style-src',
          'blocked-uri': 'inline',
        },
      });
    expect(jsonRes.status).toBe(204);
    expect(jsonRes.headers['set-cookie']).toBeUndefined();
  });

  it('responde 204 sin loguear ruido ante body vacío o estructura inesperada', async () => {
    process.env.CSRF_ENFORCE = 'true';
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const emptyRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/json')
      .send({});
    expect(emptyRes.status).toBe(204);
    expect(emptyRes.headers['set-cookie']).toBeUndefined();

    const unexpectedRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/csp-report')
      .send(JSON.stringify({ unrelated: 'value', nested: { foo: 'bar' } }));
    expect(unexpectedRes.status).toBe(204);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('rechaza payloads > 16kb con 413 y JSON malformado con 400', async () => {
    process.env.CSRF_ENFORCE = 'true';
    const oversizedPadding = 'a'.repeat(18 * 1024);
    const oversizedPayload = JSON.stringify({
      'csp-report': {
        'violated-directive': 'script-src',
        'blocked-uri': `https://evil.example/${oversizedPadding}`,
      },
    });

    const cspOversizedRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/csp-report')
      .send(oversizedPayload);
    expect(cspOversizedRes.status).toBe(413);

    const jsonOversizedRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/json')
      .send(oversizedPayload);
    expect(jsonOversizedRes.status).toBe(413);

    const malformedRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/csp-report')
      .send('{broken-json');
    expect(malformedRes.status).toBe(400);
  });

  it('aplica rate limiter dedicado devolviendo 429 sin consumir el cupo de rutas públicas', async () => {
    process.env.CSRF_ENFORCE = 'true';
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    for (let i = 0; i < 30; i += 1) {
      const res = await request(app)
        .post('/api/csp-report?rateLimitTest=1')
        .set('Content-Type', 'application/csp-report')
        .send(
          JSON.stringify({
            'csp-report': { 'violated-directive': 'script-src' },
          }),
        );
      expect(res.status).toBe(204);
    }

    const blockedRes = await request(app)
      .post('/api/csp-report?rateLimitTest=1')
      .set('Content-Type', 'application/csp-report')
      .send(
        JSON.stringify({
          'csp-report': { 'violated-directive': 'script-src' },
        }),
      );
    expect(blockedRes.status).toBe(429);

    const publicRes = await request(app).get('/?rateLimitTest=1');
    expect(publicRes.status).toBe(200);
  });

  it('sanitiza logs eliminando campos arbitrarios, querystrings, saltos de línea, truncando a 200 chars y topando Reporting API a 5 ítems', async () => {
    process.env.CSRF_ENFORCE = 'true';
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const longPath = 'x'.repeat(260);
    const injectionRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/csp-report')
      .send(
        JSON.stringify({
          'csp-report': {
            'violated-directive': 'script-src\nFAKE_LOG_LINE\r\t',
            'effective-directive': 'script-src',
            'blocked-uri': `https://evil.example/${longPath}?secretToken=abc123#frag`,
            'document-uri':
              'http://localhost:3101/private/users?session=supersecret#hash',
            disposition: 'report\nINJECTED',
            'original-policy': 'arbitrary-cookie-should-not-log',
            scriptSample: 'cookie=should_not_appear',
          },
          extraArbitraryField: 'must_not_be_logged',
        }),
      );
    expect(injectionRes.status).toBe(204);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const [prefix, loggedJson] = warnSpy.mock.calls[0];
    expect(prefix).toBe('[CSP-REPORT]');
    expect(loggedJson).not.toContain('\n');
    expect(loggedJson).not.toContain('\r');
    expect(loggedJson).not.toContain('\t');
    expect(loggedJson).not.toContain('secretToken=abc123');
    expect(loggedJson).not.toContain('session=supersecret');
    expect(loggedJson).not.toContain('must_not_be_logged');
    expect(loggedJson).not.toContain('should_not_appear');
    expect(loggedJson).not.toContain('arbitrary-cookie');

    const parsedLog = JSON.parse(loggedJson);
    expect(parsedLog['violated-directive']).toBe('script-src FAKE_LOG_LINE');
    expect(parsedLog['document-uri']).toBe(
      'http://localhost:3101/private/users',
    );
    expect(parsedLog['blocked-uri'].length).toBeLessThanOrEqual(200);

    warnSpy.mockClear();
    const tenReports = Array.from({ length: 10 }, (_, idx) => ({
      type: 'csp-violation',
      body: {
        effectiveDirective: 'img-src',
        blockedURL: `https://evil.example/img-${idx}.png?leak=${idx}`,
        documentURL: 'http://localhost:3101/',
        disposition: 'report',
      },
    }));

    const batchRes = await request(app)
      .post('/api/csp-report')
      .set('Content-Type', 'application/reports+json')
      .send(JSON.stringify(tenReports));
    expect(batchRes.status).toBe(204);
    expect(warnSpy).toHaveBeenCalledTimes(5);
  });
});
