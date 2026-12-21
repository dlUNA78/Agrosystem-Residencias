import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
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
import request from 'supertest';
import app, { closeAppResources } from '../../app.js';
import { CSRF_ERROR_MESSAGE } from '../../src/config/csrf.js';
import db from '../../src/models/index.js';
import {
  extractCsrfTokenFromHtml,
  fetchCsrfToken,
  loginWithCsrf,
  withCsrfHeaders,
} from '../helpers/csrfTestUtils.js';

const {
  AuditLog,
  Crop,
  Farm,
  FarmCrop,
  FarmCropStage,
  FarmLot,
  Notification,
  RegionalBulletin,
  User,
  sequelize,
} = db;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '../..');
const avatarsDir = path.join(rootDir, 'public/images/avatars');

const VALID_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const SCOPE_VIEW_FILES = Object.freeze([
  ['src/views/auth/login.hbs', 1],
  ['src/views/auth/register.hbs', 1],
  ['src/views/auth/upgrade.hbs', 1],
  ['src/views/partials/private/navbar.hbs', 1],
  ['src/views/partials/public/navbar.hbs', 2],
  ['src/views/shared/profile.hbs', 6],
  ['src/views/partials/private/lands/operation-modals.hbs', 5],
  ['src/views/partials/private/lands/cycles.hbs', 5],
  ['src/views/private/lands/list.hbs', 7],
  ['src/views/private/lands/detail.hbs', 4],
  ['src/views/public/crops.hbs', 1],
  ['src/views/public/plagues.hbs', 1],
  ['src/views/public/products.hbs', 1],
  ['src/views/public/lands.hbs', 1],
]);

afterAll(closeAppResources);

const uniqueSuffix = () =>
  `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

const extractForms = (html = '') => {
  const forms = [];
  const regex = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let match;
  while ((match = regex.exec(String(html))) !== null) {
    const attrs = match[1] || '';
    const body = match[2] || '';
    const methodMatch = attrs.match(/\bmethod=["']([^"']+)["']/i);
    const actionMatch = attrs.match(/\baction=["']([^"']+)["']/i);
    const idMatch = attrs.match(/\bid=["']([^"']+)["']/i);
    forms.push({
      attrs,
      body,
      method: (methodMatch ? methodMatch[1] : 'GET').toUpperCase(),
      action: actionMatch ? actionMatch[1] : '',
      id: idMatch ? idMatch[1] : '',
    });
  }
  return forms;
};

const extractCsrfInputValue = (formBody = '') => {
  const m =
    formBody.match(
      /<input[^>]+name=["']_csrf["'][^>]+value=["']([^"']*)["']/i,
    ) ||
    formBody.match(/<input[^>]+value=["']([^"']*)["'][^>]+name=["']_csrf["']/i);
  return m ? m[1] : null;
};

const expectAllPostFormsProtected = (html, { minCount = 1 } = {}) => {
  const metaToken = extractCsrfTokenFromHtml(html);
  expect(metaToken).toMatch(/^[0-9a-f]+\.[0-9a-f]+$/i);

  const forms = extractForms(html);
  const postForms = forms.filter((f) => f.method === 'POST');
  const getForms = forms.filter((f) => f.method === 'GET');

  expect(postForms.length).toBeGreaterThanOrEqual(minCount);
  for (const form of postForms) {
    expect(extractCsrfInputValue(form.body)).toBe(metaToken);
  }
  for (const form of getForms) {
    expect(extractCsrfInputValue(form.body)).toBeNull();
  }
  return { metaToken, postForms, getForms };
};

const createTestUser = async (role = 'inifap', extra = {}) => {
  const suffix = uniqueSuffix();
  const password = 'ValidPassword123!';
  const password_hash = await bcrypt.hash(password, 10);
  const user = await User.create({
    full_name: `Usuario CSRF2 ${role}`,
    email: `csrf2_${role}_${suffix}@agrosystem.test`,
    password_hash,
    role,
    status: 'activo',
    ...extra,
  });
  return { user, password };
};

const insertExtraSession = async (userId, sid) => {
  const sessJson = JSON.stringify({
    cookie: {
      originalMaxAge: 86400000,
      expires: new Date(Date.now() + 86400000).toISOString(),
      httpOnly: true,
      path: '/',
    },
    passport: { user: userId },
    sessionIssuedAt: Date.now(),
  });
  await sequelize.query(
    `INSERT INTO "session" ("sid", "sess", "expire") VALUES (:sid, :sess::json, NOW() + interval '1 day')`,
    { replacements: { sid, sess: sessJson } },
  );
};

const countSessionsForUser = async (userId) => {
  const [rows] = await sequelize.query(
    `SELECT COUNT(*)::int AS cnt FROM "session" WHERE (sess -> 'passport' ->> 'user') = :uid`,
    { replacements: { uid: String(userId) } },
  );
  return rows[0]?.cnt || 0;
};

const cleanupFarms = async (farmIds) => {
  if (farmIds.length === 0) return;
  const cycles = await FarmCrop.findAll({
    where: { farm_id: farmIds },
    attributes: ['id'],
  });
  const cycleIds = cycles.map((c) => c.id);
  if (cycleIds.length > 0) {
    await FarmCropStage.destroy({ where: { farm_crop_id: cycleIds } });
  }
  await FarmCrop.destroy({ where: { farm_id: farmIds } });
  await FarmLot.destroy({ where: { farm_id: farmIds } });
  await AuditLog.destroy({
    where: { table_name: 'Farms', record_id: farmIds },
  });
  await Farm.destroy({ where: { id: farmIds } });
};

const cleanupUsers = async (userIds) => {
  if (userIds.length === 0) return;
  await sequelize.query(
    `DELETE FROM "session" WHERE (sess -> 'passport' ->> 'user') IN (:uids)`,
    { replacements: { uids: userIds.map(String) } },
  );
  await AuditLog.destroy({ where: { user_id: userIds } });
  await Notification.destroy({ where: { actor_id: userIds } });
  await Notification.destroy({ where: { user_id: userIds } });
  await User.destroy({ where: { id: userIds } });
};

const cleanupArtifacts = async ({
  userIds = [],
  farmIds = [],
  cropIds = [],
  bulletinIds = [],
  avatarFiles = [],
} = {}) => {
  await cleanupFarms(farmIds);
  if (bulletinIds.length > 0 && RegionalBulletin) {
    await RegionalBulletin.destroy({ where: { id: bulletinIds } });
  }
  if (cropIds.length > 0) {
    await AuditLog.destroy({
      where: { table_name: 'Crops', record_id: cropIds },
    });
    await Crop.destroy({ where: { id: cropIds } });
  }
  await cleanupUsers(userIds);
  await Promise.all(
    avatarFiles.map((file) =>
      fs.rm(path.join(avatarsDir, file), { force: true }),
    ),
  );
};

const listAvatarFiles = async () => {
  try {
    return new Set(await fs.readdir(avatarsDir));
  } catch {
    return new Set();
  }
};

const extractRegion = (html, marker) => {
  const idx = html.indexOf(marker);
  expect(idx).toBeGreaterThanOrEqual(0);
  return html.slice(idx);
};

describe('🛡️ CSRF-2 Formularios Críticos y Clientes JS (CSRF_ENFORCE=true)', () => {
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

  it('renderiza _csrf coincidente con <meta> en Auth, Navbars (desktop y móvil), Perfil completo y 0 _csrf en GET', async () => {
    const { user, password } = await createTestUser('agricultor', {
      photo_url: '/images/avatars/fake-existing.png',
    });
    const extraSid = `csrf2-extra-${uniqueSuffix()}`;
    try {
      const loginPage = await request(app).get('/auth/login');
      expect(loginPage.status).toBe(200);
      expectAllPostFormsProtected(loginPage.text, { minCount: 1 });

      const registerPage = await request(app).get('/auth/register');
      expect(registerPage.status).toBe(200);
      expectAllPostFormsProtected(registerPage.text, { minCount: 1 });

      const agent = request.agent(app);
      const loginRes = await loginWithCsrf(agent, {
        email: user.email,
        password,
      });
      expect(loginRes.status).toBe(302);

      // /auth/inifap-upgrade incluye los 2 formularios de logout en navbar pública + el form de upgrade
      const upgradePage = await agent.get('/auth/inifap-upgrade');
      expect(upgradePage.status).toBe(200);
      const { postForms: upgradePosts } = expectAllPostFormsProtected(
        upgradePage.text,
        { minCount: 3 },
      );
      expect(
        upgradePosts.filter((f) => f.action === '/auth/logout'),
      ).toHaveLength(2);
      expect(
        upgradePosts.filter((f) => f.action === '/auth/inifap-upgrade'),
      ).toHaveLength(1);

      // Con sesión secundaria + photo_url se renderizan los 6 forms POST de profile.hbs
      await insertExtraSession(user.id, extraSid);
      const profilePage = await agent.get('/profile');
      expect(profilePage.status).toBe(200);
      const { postForms: profilePosts } = expectAllPostFormsProtected(
        profilePage.text,
        { minCount: 8 },
      );
      expect(profilePosts.some((f) => f.id === 'avatar-upload-form')).toBe(
        true,
      );
      expect(profilePosts.some((f) => f.id === 'profile-password-form')).toBe(
        true,
      );
      expect(profilePosts.some((f) => f.id === 'revoke-sessions-form')).toBe(
        true,
      );
      expect(
        profilePosts.some((f) => f.body.includes('name="remove_avatar"')),
      ).toBe(true);
      expect(
        profilePosts.some((f) => f.action === '/auth/inifap-upgrade'),
      ).toBe(true);
      expect(profilePage.text).toContain('id="avatar-client-error"');
    } finally {
      await cleanupArtifacts({ userIds: [user.id] });
    }
  });

  it('renderiza _csrf en Predios (tarjetas + tabla + modal nuevo), Expediente (#each anidado) y Sugerencias/Boletines', async () => {
    const { user, password } = await createTestUser('inifap');
    const farmIds = [];
    const cropIds = [];
    try {
      const crop = await Crop.create({
        name: `Maíz CSRF2 ${uniqueSuffix()}`,
        scientific_name: 'Zea mays',
        category: 'Granos',
        status: 'aprobado',
        workflow_status: 'published',
      });
      cropIds.push(crop.id);

      const activeFarm = await Farm.create({
        name: 'Predio Activo CSRF2',
        size_hectares: 10,
        farming_type: 'Riego',
        municipality: 'Uruapan',
        user_id: user.id,
        status: true,
      });
      const archivedFarm = await Farm.create({
        name: 'Predio Archivado CSRF2',
        size_hectares: 5,
        farming_type: 'Temporal',
        municipality: 'Peribán',
        user_id: user.id,
        status: false,
      });
      farmIds.push(activeFarm.id, archivedFarm.id);

      await FarmLot.create({
        farm_id: activeFarm.id,
        name: 'Lote Norte',
        size_hectares: 4,
        status: true,
      });
      const activeCycle = await FarmCrop.create({
        farm_id: activeFarm.id,
        crop_id: crop.id,
        area_section: 'Lote Norte',
        planting_date: new Date('2026-01-10T00:00:00Z'),
        is_active: true,
        status: 'active',
      });
      await FarmCropStage.bulkCreate([
        {
          farm_crop_id: activeCycle.id,
          stage_name: 'Siembra',
          stage_order: 1,
          status: 'completed',
        },
        {
          farm_crop_id: activeCycle.id,
          stage_name: 'Emergencia',
          stage_order: 2,
          status: 'in_progress',
        },
      ]);
      await FarmCrop.create({
        farm_id: activeFarm.id,
        crop_id: crop.id,
        area_section: 'General',
        planting_date: new Date('2025-05-01T00:00:00Z'),
        is_active: false,
        status: 'completed',
      });
      await FarmCrop.create({
        farm_id: activeFarm.id,
        crop_id: crop.id,
        area_section: 'General',
        planting_date: new Date('2024-05-01T00:00:00Z'),
        is_active: false,
        status: 'archived',
      });

      const agent = request.agent(app);
      const loginRes = await loginWithCsrf(agent, {
        email: user.email,
        password,
      });
      expect(loginRes.status).toBe(302);

      // Navbar privada en /dashboard
      const dashRes = await agent.get('/dashboard');
      expect(dashRes.status).toBe(200);
      const { postForms: dashPosts } = expectAllPostFormsProtected(
        dashRes.text,
        { minCount: 1 },
      );
      expect(dashPosts.some((f) => f.action === '/auth/logout')).toBe(true);

      // Predios: tarjetas (#lands-grid) + tabla (#lands-table-view) + modal nuevo
      const listRes = await agent.get('/private/lands?status=all');
      expect(listRes.status).toBe(200);
      const { metaToken: listToken, postForms: listPosts } =
        expectAllPostFormsProtected(listRes.text, { minCount: 8 });
      const statusActions = [
        `/private/lands/archive/${activeFarm.id}`,
        `/private/lands/restore/${archivedFarm.id}`,
        `/private/lands/delete/${archivedFarm.id}`,
      ];
      for (const action of statusActions) {
        const matches = listPosts.filter((f) => f.action === action);
        expect(matches).toHaveLength(2);
        matches.forEach((f) =>
          expect(extractCsrfInputValue(f.body)).toBe(listToken),
        );
      }
      expect(listPosts.some((f) => f.id === 'form-new-land')).toBe(true);
      const tableSlice = extractRegion(listRes.text, 'id="lands-table-view"');
      expect(
        extractForms(tableSlice).filter((f) => f.method === 'POST').length,
      ).toBeGreaterThanOrEqual(3);

      // Expediente: archive + lot delete + update + 5 modales + 5 acciones de ciclos (#each y doble #each)
      const detailRes = await agent.get(
        `/private/lands/${activeFarm.id}/expediente`,
      );
      expect(detailRes.status).toBe(200);
      const { postForms: detailPosts } = expectAllPostFormsProtected(
        detailRes.text,
        { minCount: 13 },
      );
      for (const suffix of [
        '/cycles/revert-stage',
        '/cycles/advance',
        '/cycles/finish',
        '/cycles/archive',
        '/cycles/restore',
        '/cycles',
        '/health-reports',
        '/applications',
        '/lots',
      ]) {
        expect(
          detailPosts.some(
            (f) => f.action === `/private/lands/${activeFarm.id}${suffix}`,
          ),
        ).toBe(true);
      }

      // Catálogos públicos (sugerencias + 2 logouts) y /lands (boletín regional + 2 logouts)
      for (const [pageUrl, expectedAction] of [
        ['/crops', '/suggestions/crops'],
        ['/plagues', '/suggestions/plagues'],
        ['/products', '/suggestions/products'],
        ['/lands', '/private/lands/bulletins'],
      ]) {
        const res = await agent.get(pageUrl);
        expect(res.status).toBe(200);
        const { postForms } = expectAllPostFormsProtected(res.text, {
          minCount: 3,
        });
        expect(postForms.some((f) => f.action === expectedAction)).toBe(true);
        expect(
          postForms.filter((f) => f.action === '/auth/logout'),
        ).toHaveLength(2);
      }
    } finally {
      await cleanupArtifacts({ userIds: [user.id], farmIds, cropIds });
    }
  });

  it('ejecuta flujos E2E con token válido y rechaza HTTP 403 sin token (incluyendo avatar pre-Multer y boletines)', async () => {
    const { user, password } = await createTestUser('inifap');
    const extraSid = `csrf2-e2e-extra-${uniqueSuffix()}`;
    const farmIds = [];
    const cropIds = [];
    const bulletinIds = [];
    const createdAvatars = [];
    const beforeAvatars = await listAvatarFiles();

    try {
      // Login sin token -> 403 HTML
      const badLoginRes = await request(app)
        .post('/auth/login')
        .set('Accept', 'text/html')
        .type('form')
        .send({ email: user.email, password });
      expect(badLoginRes.status).toBe(403);

      // Login válido usando el _csrf del input hidden
      const agent = request.agent(app);
      const loginPage = await agent.get('/auth/login');
      const loginFormToken = extractCsrfInputValue(
        extractForms(loginPage.text)[0].body,
      );
      expect(loginFormToken).toMatch(/^[0-9a-f]+\.[0-9a-f]+$/i);
      const goodLoginRes = await agent
        .post('/auth/login')
        .type('form')
        .send({ email: user.email, password, _csrf: loginFormToken });
      expect(goodLoginRes.status).toBe(302);

      await insertExtraSession(user.id, extraSid);
      const initialSessions = await countSessionsForUser(user.id);
      expect(initialSessions).toBeGreaterThanOrEqual(2);

      // Perfil sin token -> 403 y revocar sesiones sin token -> 403 (sesión extra intacta)
      const badProfile = await agent
        .post('/private/profile')
        .type('form')
        .send({ full_name: 'No Debe Cambiar' });
      expect(badProfile.status).toBe(403);

      const badRevoke = await agent
        .post('/private/profile/sessions/revoke-others')
        .type('form')
        .send({});
      expect(badRevoke.status).toBe(403);
      expect(await countSessionsForUser(user.id)).toBe(initialSessions);

      // Avatar multipart sin token -> 403 ANTES de Multer (0 archivos nuevos en disco)
      for (const avatarPath of ['/profile/avatar', '/private/profile/avatar']) {
        const badAvatar = await agent
          .post(avatarPath)
          .set('X-Requested-With', 'fetch')
          .attach('avatar', VALID_PNG_1X1, {
            filename: 'blocked.png',
            contentType: 'image/png',
          });
        expect(badAvatar.status).toBe(403);
        expect(badAvatar.body).toEqual({
          ok: false,
          error: CSRF_ERROR_MESSAGE,
        });
      }
      const afterBlockedAvatars = await listAvatarFiles();
      expect(
        [...afterBlockedAvatars].filter((f) => !beforeAvatars.has(f)),
      ).toEqual([]);

      // Alta/archivo de predio, sugerencia, boletín y logout sin token -> 403
      const badFarm = await agent
        .post('/private/lands/create')
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .type('form')
        .send({ name: 'Bloqueado', size_hectares: '3', farming_type: 'Riego' });
      expect(badFarm.status).toBe(403);
      expect(badFarm.body).toEqual({ ok: false, error: CSRF_ERROR_MESSAGE });

      const badSuggestion = await agent
        .post('/suggestions/crops')
        .type('form')
        .send({ name: 'No Crear', scientific_name: 'Nous creat' });
      expect(badSuggestion.status).toBe(403);

      const badBulletin = await agent
        .post('/private/lands/bulletins')
        .set('Accept', 'text/html')
        .type('form')
        .send({
          title: 'Boletín bloqueado sin CSRF',
          summary: 'No debe persistirse',
          redirect_to: 'public',
        });
      expect(badBulletin.status).toBe(403);

      const badLogout = await agent.post('/auth/logout').type('form').send({});
      expect(badLogout.status).toBe(403);

      // Flujos exitosos con token válido
      const { token } = await fetchCsrfToken(agent, '/private/profile');

      const goodProfile = await agent
        .post('/private/profile')
        .type('form')
        .send({ _csrf: token, full_name: 'Nombre Actualizado CSRF2' });
      expect(goodProfile.status).toBe(302);
      expect(goodProfile.headers.location).toContain('perfil_actualizado');

      const goodAvatar = await agent
        .post('/private/profile/avatar')
        .set(withCsrfHeaders(token, { 'X-Requested-With': 'fetch' }))
        .attach('avatar', VALID_PNG_1X1, {
          filename: 'valid-csrf2.png',
          contentType: 'image/png',
        });
      expect(goodAvatar.status).toBe(302);
      expect(goodAvatar.headers.location).toContain('avatar_actualizado');
      const reloadedUser = await User.findByPk(user.id);
      if (reloadedUser?.photo_url) {
        createdAvatars.push(path.basename(reloadedUser.photo_url));
      }

      const goodRemoveAvatar = await agent
        .post('/private/profile/avatar')
        .type('form')
        .send({ _csrf: token, remove_avatar: 'true' });
      expect(goodRemoveAvatar.status).toBe(302);
      expect(goodRemoveAvatar.headers.location).toContain('avatar_eliminado');

      const goodRevoke = await agent
        .post('/private/profile/sessions/revoke-others')
        .type('form')
        .send({ _csrf: token });
      expect(goodRevoke.status).toBe(302);
      expect(goodRevoke.headers.location).toContain('sesiones_cerradas');
      expect(await countSessionsForUser(user.id)).toBe(1);

      const farmName = `Predio CSRF2 ${uniqueSuffix()}`;
      const goodFarm = await agent
        .post('/private/lands/create')
        .set(
          withCsrfHeaders(token, {
            Accept: 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
          }),
        )
        .type('form')
        .send({ name: farmName, size_hectares: '8.5', farming_type: 'Riego' });
      expect(goodFarm.status).toBe(201);
      const createdFarm = await Farm.findOne({ where: { name: farmName } });
      expect(createdFarm).not.toBeNull();
      farmIds.push(createdFarm.id);

      const goodArchive = await agent
        .post(`/private/lands/archive/${createdFarm.id}`)
        .set(
          withCsrfHeaders(token, {
            Accept: 'application/json',
            'X-Requested-With': 'fetch',
          }),
        );
      expect(goodArchive.status).toBe(200);

      const cropName = `Cultivo Sugerido CSRF2 ${uniqueSuffix()}`;
      const goodSuggestion = await agent
        .post('/suggestions/crops')
        .type('form')
        .send({
          _csrf: token,
          name: cropName,
          scientific_name: 'Capsicum csrfus',
        });
      expect(goodSuggestion.status).toBe(302);
      const suggestedCrop = await Crop.findOne({ where: { name: cropName } });
      expect(suggestedCrop).not.toBeNull();
      cropIds.push(suggestedCrop.id);

      const bulletinTitle = `Boletín CSRF2 ${uniqueSuffix()}`;
      const goodBulletin = await agent
        .post('/private/lands/bulletins')
        .type('form')
        .send({
          _csrf: token,
          title: bulletinTitle,
          summary: 'Resumen técnico de prueba CSRF-2.',
          redirect_to: 'public',
        });
      expect(goodBulletin.status).toBe(302);
      expect(goodBulletin.headers.location).toBe('/lands');
      const createdBulletin = await RegionalBulletin.findOne({
        where: { title: bulletinTitle },
      });
      expect(createdBulletin).not.toBeNull();
      bulletinIds.push(createdBulletin.id);

      const goodLogout = await agent
        .post('/auth/logout')
        .type('form')
        .send({ _csrf: token });
      expect(goodLogout.status).toBe(302);
    } finally {
      await cleanupArtifacts({
        userIds: [user.id],
        farmIds,
        cropIds,
        bulletinIds,
        avatarFiles: createdAvatars,
      });
    }
  });

  it('mantiene las 14 vistas del alcance con exactamente 37 partials csrf-input y libres de scripts/estilos/on*= inline', async () => {
    let totalPartials = 0;
    for (const [relPath, expectedCount] of SCOPE_VIEW_FILES) {
      const content = await fs.readFile(path.join(rootDir, relPath), 'utf8');
      const matches = content.match(/\{\{>\s*shared\/csrf-input\s*\}\}/g) || [];
      expect({ relPath, count: matches.length }).toEqual({
        relPath,
        count: expectedCount,
      });
      totalPartials += matches.length;

      const inlineScripts = content.match(/<script(?![^>]*\bsrc=)[^>]*>/gi);
      expect(inlineScripts).toBeNull();
      const inlineHandlers = content.match(/\son[a-z]+\s*=/gi);
      expect(inlineHandlers).toBeNull();
      const inlineStyles = content.match(/\sstyle=["'][^"']*["']/gi);
      expect(inlineStyles).toBeNull();
    }
    expect(totalPartials).toBe(37);
  });

  it('cumple contratos cliente en profile.js (anti-clobber, doble envío, restauración, same-origin) y lands.js', async () => {
    const [profileScript, landsScript] = await Promise.all([
      fs.readFile(path.join(rootDir, 'public/js/shared/profile.js'), 'utf8'),
      fs.readFile(path.join(rootDir, 'public/js/private/lands.js'), 'utf8'),
    ]);

    // profile.js debe ser script clásico sin ESM ni innerHTML
    expect(profileScript).not.toMatch(/^\s*(import|export)\s/m);
    expect(profileScript).not.toContain('innerHTML');

    // Contrato lands.js
    expect(landsScript).toContain('getCsrfToken');
    expect(landsScript).toContain("form.getAttribute('action')");
    expect(landsScript).not.toContain('fetch(form.action');
    expect(landsScript).toContain("'X-CSRF-Token': token");
    expect(landsScript).toContain("credentials: 'same-origin'");
    expect(landsScript).toContain('payload?.error');

    // Simulación ligera del listener submit de #avatar-upload-form
    const makeClassList = () => {
      const set = new Set(['hidden']);
      return {
        add: (c) => set.add(c),
        remove: (c) => set.delete(c),
        toggle: (c, f) => (f ? set.add(c) : set.delete(c)),
        contains: (c) => set.has(c),
      };
    };

    const submitListeners = [];
    const spanEl = { textContent: 'Subir' };
    const submitBtn = {
      disabled: false,
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
      querySelector: (s) => (s === 'span' ? spanEl : null),
    };
    const errorBox = { textContent: '', classList: makeClassList() };
    const fileInput = {
      files: [{ name: 'pic.png', size: 100, type: 'image/png' }],
      value: 'pic.png',
      addEventListener: () => {},
    };
    const uploadForm = {
      // Simula DOM clobbering por <input name="action">
      action: { name: 'action', value: 'CLOBBERED' },
      getAttribute: (attr) =>
        attr === 'action' ? '/private/profile/avatar' : null,
      querySelector: (s) => (s === 'button[type="submit"]' ? submitBtn : null),
      addEventListener: (evt, fn) => {
        if (evt === 'submit') submitListeners.push(fn);
      },
    };
    const elements = {
      'avatar-file-input': fileInput,
      'btn-choose-avatar': { addEventListener: () => {} },
      'avatar-upload-form': uploadForm,
      'avatar-client-error': errorBox,
    };

    const assignMock = jest.fn();
    const reloadMock = jest.fn();
    const fetchMock = jest.fn();
    class FakeFormData {
      constructor(form) {
        this.form = form;
      }
    }

    const sandbox = {
      URL,
      FormData: FakeFormData,
      fetch: fetchMock,
      alert: jest.fn(),
      confirm: jest.fn(() => true),
      window: {
        location: {
          origin: 'http://localhost:3101',
          pathname: '/private/profile',
          hash: '',
          assign: assignMock,
          reload: reloadMock,
        },
        history: { replaceState: jest.fn() },
        confirm: jest.fn(() => true),
      },
      document: {
        addEventListener: (evt, fn) => {
          if (evt === 'DOMContentLoaded') fn();
        },
        getElementById: (id) => elements[id] || null,
        querySelector: (sel) =>
          sel === 'meta[name="csrf-token"]'
            ? { getAttribute: () => 'tok.meta' }
            : null,
        querySelectorAll: () => [],
      },
    };

    vm.runInNewContext(profileScript, sandbox);
    expect(submitListeners).toHaveLength(1);

    const makeEvent = () => ({ preventDefault: jest.fn() });

    // 1) Doble envío bloqueado + 403 restaura botón y muestra mensaje
    let resolveFirstFetch;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstFetch = resolve;
        }),
    );
    const firstCall = submitListeners[0](makeEvent());
    await submitListeners[0](makeEvent());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(submitBtn.disabled).toBe(true);
    expect(spanEl.textContent).toBe('Subiendo...');
    expect(fetchMock).toHaveBeenCalledWith(
      '/private/profile/avatar',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'X-Requested-With': 'fetch',
          'X-CSRF-Token': 'tok.meta',
        },
      }),
    );
    resolveFirstFetch({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: CSRF_ERROR_MESSAGE }),
    });
    await firstCall;
    expect(submitBtn.disabled).toBe(false);
    expect(spanEl.textContent).toBe('Subir');
    expect(errorBox.textContent).toBe(CSRF_ERROR_MESSAGE);
    expect(errorBox.classList.contains('hidden')).toBe(false);

    // 2) Error 400 de texto plano restaura botón
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: async () => 'Sólo se permiten imágenes JPG, PNG o WEBP.',
    });
    await submitListeners[0](makeEvent());
    expect(submitBtn.disabled).toBe(false);
    expect(spanEl.textContent).toBe('Subir');
    expect(errorBox.textContent).toBe(
      'Sólo se permiten imágenes JPG, PNG o WEBP.',
    );

    // 3) Error de red restaura botón
    fetchMock.mockRejectedValueOnce(new Error('Network down'));
    await submitListeners[0](makeEvent());
    expect(submitBtn.disabled).toBe(false);
    expect(spanEl.textContent).toBe('Subir');
    expect(errorBox.textContent).toContain('Error de conexión');

    // 4) Redirección externa bloqueada (same-origin)
    fetchMock.mockResolvedValueOnce({
      ok: true,
      redirected: true,
      url: 'https://evil.example/phish',
    });
    await submitListeners[0](makeEvent());
    expect(assignMock).not.toHaveBeenCalled();
    expect(submitBtn.disabled).toBe(false);
    expect(errorBox.textContent).toContain('Redirección no permitida');

    // 5) Redirección same-origin permitida
    fetchMock.mockResolvedValueOnce({
      ok: true,
      redirected: true,
      url: 'http://localhost:3101/private/profile?success=avatar_actualizado',
    });
    await submitListeners[0](makeEvent());
    expect(assignMock).toHaveBeenCalledWith(
      'http://localhost:3101/private/profile?success=avatar_actualizado',
    );
  });
});
