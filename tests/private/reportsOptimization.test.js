import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import bcrypt from 'bcrypt';
import request from 'supertest';
import app, { closeAppResources } from '../../app.js';
import db from '../../src/models/index.js';
import { getLandListWhere } from '../../src/services/landAuthorizationService.js';
import {
  MAX_FARM_OPTIONS,
  MONTH_ABBRS,
  calculateMonthlyApplications,
  fetchHealthReportsForExport,
  getOperationalReportsData,
  getPeriodDateRange,
} from '../../src/services/reportsService.js';

const {
  AuditLog,
  Farm,
  FarmApplication,
  FarmHealthReport,
  Product,
  User,
  sequelize,
  Sequelize,
} = db;
const { Op } = Sequelize;

const USER_A_EMAIL = 'reports_opt_user_a@agrosystem.test';
const USER_B_EMAIL = 'reports_opt_user_b@agrosystem.test';
const USER_EMPTY_EMAIL = 'reports_opt_user_empty@agrosystem.test';
const PASSWORD = 'ReportsOpt@1234';

const TEST_PRODUCT_NAMES = [
  '[TEST-1A13] Herbicida Alpha',
  '[TEST-1A13] Insecticida Beta',
  '[TEST-1A13] Insumo Privado B',
];

const decodePdfHexText = (streamText) => {
  const hexMatches = streamText.match(/<([0-9a-fA-F]+)>/g) || [];
  const decoded = hexMatches
    .map((token) => Buffer.from(token.slice(1, -1), 'hex').toString('latin1'))
    .join('');
  return `${streamText}\n${decoded}`;
};

const extractPdfReadableText = (pdfBuffer) => {
  const latin1 = pdfBuffer.toString('latin1');
  const chunks = [];
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match = streamRegex.exec(latin1);
  while (match) {
    const rawStream = Buffer.from(match[1], 'latin1');
    try {
      chunks.push(
        decodePdfHexText(zlib.inflateSync(rawStream).toString('latin1')),
      );
    } catch {
      chunks.push(decodePdfHexText(match[1]));
    }
    match = streamRegex.exec(latin1);
  }
  return chunks.join('\n');
};

const normalizeCategoryRef = (category) => {
  const val = (category || '').toLowerCase().trim();
  if (val.includes('herbicida')) return 'Herbicidas';
  if (val.includes('insecticida')) return 'Insecticidas';
  if (val.includes('fungicida')) return 'Fungicidas';
  if (val.includes('fertilizante') || val.includes('abono')) {
    return 'Fertilizantes';
  }
  return 'Otros';
};

const getYearMonthInTzRef = (date, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  return `${year}-${month}`;
};

const calculateLegacyMonthKeys = (referenceDate, timeZone) => {
  const [refYearStr, refMonthStr] = getYearMonthInTzRef(
    referenceDate,
    timeZone,
  ).split('-');
  const monthKeys = [];
  for (let i = 3; i >= 0; i -= 1) {
    const d = new Date(
      Date.UTC(Number(refYearStr), Number(refMonthStr) - 1 - i, 1),
    );
    monthKeys.push(
      `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`,
    );
  }
  return monthKeys;
};

const processLegacyApps = (apps, timeZone) => {
  const monthCountMap = new Map();
  const productCountsByName = {};
  for (const item of apps) {
    const raw = item.toJSON();
    const dateVal = raw.applied_at
      ? new Date(`${String(raw.applied_at).slice(0, 10)}T00:00:00.000Z`)
      : new Date(raw.createdAt);
    const ym = getYearMonthInTzRef(dateVal, timeZone);
    monthCountMap.set(ym, (monthCountMap.get(ym) || 0) + 1);

    const cat = normalizeCategoryRef(raw.product?.category);
    productCountsByName[cat] = (productCountsByName[cat] || 0) + 1;
  }
  return { monthCountMap, productCountsByName };
};

const calculateLegacyTopPlagues = (healthReports) => {
  const plagueMap = new Map();
  for (const r of healthReports) {
    plagueMap.set(r.plague_name, (plagueMap.get(r.plague_name) || 0) + 1);
  }
  return [...plagueMap.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 5);
};

const emptyLegacyResult = () => ({
  kpis: {
    reportedPlagues: 0,
    chemicalApplications: 0,
    criticalAlerts: 0,
    monitoredFarms: 0,
    formattedHectares: '0 ha',
  },
  monthlyCounts: [0, 0, 0, 0],
  productTotal: 0,
  productCountsByName: {},
  topPlagues: [],
  latestApplicationIds: [],
});

/**
 * Cálculo de referencia equivalente a la implementación legacy (previa a 1.A13)
 * para verificar paridad numérica estricta contra el motor SQL optimizado.
 */
const computeLegacyReferenceData = async (
  user,
  { period = 'mensual', farmId = null } = {},
  referenceDate = new Date(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
) => {
  const { startDate, endDate } = getPeriodDateRange(period, referenceDate);
  const farmWhere = getLandListWhere(user, { status: 'active' });
  if (farmId) farmWhere.id = farmId;

  const farms = await Farm.findAll({
    where: farmWhere,
    attributes: ['id', 'size_hectares'],
    raw: true,
  });
  const farmIds = farms.map((f) => f.id);

  if (farmIds.length === 0) {
    return emptyLegacyResult();
  }

  const [reportedPlagues, chemicalApplications, criticalAlerts] =
    await Promise.all([
      FarmHealthReport.count({
        where: {
          farm_id: { [Op.in]: farmIds },
          createdAt: { [Op.between]: [startDate, endDate] },
        },
      }),
      FarmApplication.count({
        where: {
          farm_id: { [Op.in]: farmIds },
          createdAt: { [Op.between]: [startDate, endDate] },
        },
      }),
      FarmHealthReport.count({
        where: {
          farm_id: { [Op.in]: farmIds },
          severity: { [Op.in]: ['high', 'critical'] },
          createdAt: { [Op.between]: [startDate, endDate] },
        },
      }),
    ]);

  const totalHectares = farms.reduce(
    (sum, f) => sum + (Number(f.size_hectares) || 0),
    0,
  );
  const formattedHectares = `${totalHectares.toLocaleString('es-MX', {
    maximumFractionDigits: 1,
  })} ha`;

  const apps = await FarmApplication.findAll({
    where: {
      farm_id: { [Op.in]: farmIds },
      createdAt: { [Op.between]: [startDate, endDate] },
    },
    include: [
      {
        model: Product,
        as: 'product',
        attributes: ['id', 'category'],
        required: false,
      },
    ],
    order: [
      ['applied_at', 'DESC'],
      ['id', 'DESC'],
    ],
  });

  const monthKeys = calculateLegacyMonthKeys(referenceDate, timeZone);
  const { monthCountMap, productCountsByName } = processLegacyApps(
    apps,
    timeZone,
  );

  const healthReports = await FarmHealthReport.findAll({
    where: {
      farm_id: { [Op.in]: farmIds },
      createdAt: { [Op.between]: [startDate, endDate] },
    },
    attributes: ['plague_name'],
    raw: true,
  });

  const topPlagues = calculateLegacyTopPlagues(healthReports);

  return {
    kpis: {
      reportedPlagues,
      chemicalApplications,
      criticalAlerts,
      monitoredFarms: farms.length,
      formattedHectares,
    },
    monthlyCounts: monthKeys.map((k) => monthCountMap.get(k) || 0),
    productTotal: apps.length,
    productCountsByName,
    topPlagues,
    latestApplicationIds: apps.slice(0, 10).map((a) => a.id),
  };
};

describe('1.A13 Optimización de Reportes, Paridad SQL, Tope farmOptions y Aislamiento', () => {
  let userA = null;
  let userB = null;
  let userEmpty = null;
  let agentA = null;
  let userAFarms = [];
  let userBActiveFarm = null;
  let boundaryFarm = null;
  let productHerb = null;
  let productInsect = null;
  let productB = null;

  const cleanupTestData = async () => {
    const existingUsers = await User.findAll({
      where: {
        email: [USER_A_EMAIL, USER_B_EMAIL, USER_EMPTY_EMAIL],
      },
      attributes: ['id'],
      raw: true,
    });
    const userIds = existingUsers.map((u) => u.id);

    if (userIds.length > 0) {
      const farms = await Farm.findAll({
        where: { user_id: userIds },
        attributes: ['id'],
        raw: true,
      });
      const farmIds = farms.map((f) => f.id);
      if (farmIds.length > 0) {
        await FarmApplication.destroy({ where: { farm_id: farmIds } });
        await FarmHealthReport.destroy({ where: { farm_id: farmIds } });
        await Farm.destroy({ where: { id: farmIds } });
      }
      await AuditLog.destroy({ where: { user_id: userIds } });
    }

    await Product.destroy({ where: { name: TEST_PRODUCT_NAMES } });

    if (userIds.length > 0) {
      await User.destroy({ where: { id: userIds } });
    }
  };

  beforeAll(async () => {
    await cleanupTestData();

    const passwordHash = await bcrypt.hash(PASSWORD, 10);
    userA = await User.create({
      full_name: 'Admin Reportes A',
      email: USER_A_EMAIL,
      password_hash: passwordHash,
      role: 'admin',
      status: 'activo',
    });
    userB = await User.create({
      full_name: 'Técnico Reportes B',
      email: USER_B_EMAIL,
      password_hash: passwordHash,
      role: 'inifap',
      status: 'activo',
    });
    userEmpty = await User.create({
      full_name: 'Agricultor Sin Predios',
      email: USER_EMPTY_EMAIL,
      password_hash: passwordHash,
      role: 'agricultor',
      status: 'activo',
    });

    productHerb = await Product.create({
      name: TEST_PRODUCT_NAMES[0],
      category: 'Herbicida',
      active_ingredient: 'Glifosato',
      registration_code: 'REG-1A13-HERB',
      manufacturer: 'Lab Test 1A13',
      status: true,
      workflow_status: 'published',
      created_by_user_id: userA.id,
    });
    productInsect = await Product.create({
      name: TEST_PRODUCT_NAMES[1],
      category: 'Insecticida',
      active_ingredient: 'Imidacloprid',
      registration_code: 'REG-1A13-INSECT',
      manufacturer: 'Lab Test 1A13',
      status: true,
      workflow_status: 'published',
      created_by_user_id: userA.id,
    });
    productB = await Product.create({
      name: TEST_PRODUCT_NAMES[2],
      category: 'Fungicida',
      active_ingredient: 'Azoxistrobina Privada',
      registration_code: 'REG-1A13-FUNGB',
      manufacturer: 'Lab Test B',
      status: true,
      workflow_status: 'published',
      created_by_user_id: userB.id,
    });

    const baseNow = Date.now();
    const farmRows = [];
    for (let i = 1; i <= 105; i += 1) {
      const ageDays = 200 - i; // Predio 1 más antiguo (200d), Predio 105 más reciente (95d)
      farmRows.push({
        name: `Predio A-${String(i).padStart(3, '0')}`,
        municipality: i % 2 === 0 ? 'Celaya' : 'Uruapan',
        size_hectares: Number((10 + (i % 5) * 2.5).toFixed(2)),
        status: true,
        user_id: userA.id,
        createdAt: new Date(baseNow - ageDays * 86400000),
        updatedAt: new Date(baseNow - ageDays * 86400000),
      });
    }
    userAFarms = await Farm.bulkCreate(farmRows, { returning: true });

    await Farm.create({
      name: 'Predio Archivado A-999',
      municipality: 'León',
      size_hectares: 50,
      status: false,
      user_id: userA.id,
    });

    // Predio dedicado para pruebas de frontera de mes con fechas fijas 2026-01/2026-02
    boundaryFarm = userAFarms[5]; // A-006 (activo, dentro de top 100)

    userBActiveFarm = await Farm.create({
      name: 'Predio Secreto B',
      municipality: 'Culiacán Privado',
      size_hectares: 77.5,
      status: true,
      user_id: userB.id,
    });

    const oldestFarmA = userAFarms[0]; // A-001 (fuera del top 100 más reciente)
    const newestFarmA = userAFarms[104]; // A-105 (más reciente)
    // Predios A-002..A-005 (fuera de los primeros 10 más recientes) para probar Top 4 real
    const alertFarms = [
      { farm: userAFarms[1], count: 5 },
      { farm: userAFarms[2], count: 4 },
      { farm: userAFarms[3], count: 3 },
      { farm: userAFarms[4], count: 2 },
    ];

    const recent5Days = new Date(baseNow - 5 * 86400000);
    const recent10Days = new Date(baseNow - 10 * 86400000);
    const outOfMonthly45Days = new Date(baseNow - 45 * 86400000);

    const healthRows = [];
    for (const entry of alertFarms) {
      for (let c = 0; c < entry.count; c += 1) {
        healthRows.push({
          farm_id: entry.farm.id,
          plague_name: 'Gusano Cogollero',
          severity: c % 2 === 0 ? 'critical' : 'high',
          description: 'Alerta crítica real',
          observed_at: recent5Days.toISOString().slice(0, 10),
          status: 'open',
          created_by_user_id: userA.id,
          createdAt: recent5Days,
          updatedAt: recent5Days,
        });
      }
    }

    // Reportes adicionales en A-001, A-105 y fuera de rango mensual (45 días)
    healthRows.push(
      {
        farm_id: oldestFarmA.id,
        plague_name: 'Roya del Maíz',
        severity: 'low',
        description: 'Reporte en predio antiguo A-001',
        observed_at: recent10Days.toISOString().slice(0, 10),
        status: 'open',
        created_by_user_id: userA.id,
        createdAt: recent10Days,
        updatedAt: recent10Days,
      },
      {
        farm_id: newestFarmA.id,
        plague_name: 'Trips',
        severity: 'medium',
        description: 'Fuera de ventana mensual (45 días)',
        observed_at: outOfMonthly45Days.toISOString().slice(0, 10),
        status: 'resolved',
        created_by_user_id: userA.id,
        createdAt: outOfMonthly45Days,
        updatedAt: outOfMonthly45Days,
      },
      {
        farm_id: userBActiveFarm.id,
        plague_name: 'Plaga Exclusiva B',
        severity: 'critical',
        description: 'No debe verse por usuario A',
        observed_at: recent5Days.toISOString().slice(0, 10),
        status: 'open',
        created_by_user_id: userB.id,
        createdAt: recent5Days,
        updatedAt: recent5Days,
      },
    );
    await FarmHealthReport.bulkCreate(healthRows);

    const appRows = [
      {
        farm_id: newestFarmA.id,
        product_id: productHerb.id,
        product_name: productHerb.name,
        active_ingredient: 'Glifosato',
        dose_value: 2.5,
        dose_unit: 'L/ha',
        applied_at: recent5Days.toISOString().slice(0, 10),
        created_by_user_id: userA.id,
        createdAt: recent5Days,
        updatedAt: recent5Days,
      },
      {
        farm_id: newestFarmA.id,
        product_id: null, // Aplicación sin producto en catálogo
        product_name: 'Producto Manual Sin Catálogo',
        active_ingredient: 'Compuesto Genérico',
        dose_value: 1.25,
        dose_unit: 'kg/ha',
        applied_at: recent10Days.toISOString().slice(0, 10),
        created_by_user_id: userA.id,
        createdAt: recent10Days,
        updatedAt: recent10Days,
      },
      {
        farm_id: oldestFarmA.id,
        product_id: productInsect.id,
        product_name: productInsect.name,
        active_ingredient: 'Imidacloprid',
        dose_value: 0.75,
        dose_unit: 'L/ha',
        applied_at: recent5Days.toISOString().slice(0, 10),
        created_by_user_id: userA.id,
        createdAt: recent5Days,
        updatedAt: recent5Days,
      },
      {
        farm_id: newestFarmA.id,
        product_id: productInsect.id,
        product_name: 'Aplicación Histórica 45d',
        active_ingredient: 'Imidacloprid',
        dose_value: 1.0,
        dose_unit: 'L/ha',
        applied_at: outOfMonthly45Days.toISOString().slice(0, 10),
        created_by_user_id: userA.id,
        createdAt: outOfMonthly45Days,
        updatedAt: outOfMonthly45Days,
      },
      // Frontera de mes 2026-01 / 2026-02 en boundaryFarm (fuera de ventana mensual actual)
      {
        farm_id: boundaryFarm.id,
        product_id: productHerb.id,
        product_name: 'Frontera 2026-01-31T23:30Z',
        active_ingredient: 'Glifosato',
        dose_value: 1.5,
        dose_unit: 'L/ha',
        applied_at: '2026-01-31',
        created_by_user_id: userA.id,
        createdAt: new Date('2026-01-31T23:30:00Z'),
        updatedAt: new Date('2026-01-31T23:30:00Z'),
      },
      {
        farm_id: boundaryFarm.id,
        product_id: productHerb.id,
        product_name: 'Frontera 2026-02-01T01:00Z',
        active_ingredient: 'Glifosato',
        dose_value: 1.5,
        dose_unit: 'L/ha',
        applied_at: '2026-02-01',
        created_by_user_id: userA.id,
        createdAt: new Date('2026-02-01T01:00:00Z'),
        updatedAt: new Date('2026-02-01T01:00:00Z'),
      },
      {
        farm_id: boundaryFarm.id,
        product_id: productHerb.id,
        product_name: 'Frontera 2026-02-01T06:30Z',
        active_ingredient: 'Glifosato',
        dose_value: 1.5,
        dose_unit: 'L/ha',
        applied_at: '2026-02-01',
        created_by_user_id: userA.id,
        createdAt: new Date('2026-02-01T06:30:00Z'),
        updatedAt: new Date('2026-02-01T06:30:00Z'),
      },
      // Registro exclusivo de usuario B
      {
        farm_id: userBActiveFarm.id,
        product_id: productB.id,
        product_name: productB.name,
        active_ingredient: 'Azoxistrobina Privada',
        dose_value: 3.0,
        dose_unit: 'L/ha',
        applied_at: recent5Days.toISOString().slice(0, 10),
        created_by_user_id: userB.id,
        createdAt: recent5Days,
        updatedAt: recent5Days,
      },
    ];
    await FarmApplication.bulkCreate(appRows);

    agentA = request.agent(app);
    const loginRes = await agentA
      .post('/auth/login')
      .send({ email: USER_A_EMAIL, password: PASSWORD });
    expect(loginRes.status).toBe(302);
  });

  afterAll(async () => {
    await cleanupTestData();
    await closeAppResources();
  });

  it('consolida SQL sin lecturas repetidas de Farms ni listas IN gigantes', async () => {
    const spy = jest.spyOn(sequelize, 'query');
    const data = await getOperationalReportsData(userA, { period: 'mensual' });
    const executedSql = spy.mock.calls.map((c) => String(c[0]));
    spy.mockRestore();

    expect(executedSql.length).toBeLessThanOrEqual(8);
    for (const sql of executedSql) {
      expect(sql).not.toMatch(/SELECT\s+"?id"?\s+FROM\s+"Farms"/i);
      expect(sql).not.toMatch(/farm_id\s+IN\s*\(/i);
    }
    expect(data.kpis.monitoredFarms).toBe(105);
  });

  it('topa farmOptions a 100 predios e incluye siempre el farmId propio seleccionado fuera del top 100', async () => {
    const oldestFarmA = userAFarms[0];

    const htmlDefault = await agentA.get('/private/reports?period=mensual');
    expect(htmlDefault.status).toBe(200);
    expect(htmlDefault.text).toContain(
      'Mostrando 100 de 105 predios recientes',
    );
    expect(htmlDefault.text).not.toContain(`value="${oldestFarmA.id}"`);

    const htmlFiltered = await agentA.get(
      `/private/reports?period=mensual&farmId=${oldestFarmA.id}`,
    );
    expect(htmlFiltered.status).toBe(200);
    expect(htmlFiltered.text).toContain(
      'Mostrando 100 de 105 predios recientes',
    );
    expect(htmlFiltered.text).toContain(`value="${oldestFarmA.id}"`);
    expect(htmlFiltered.text).toContain(oldestFarmA.name);

    const dataFiltered = await getOperationalReportsData(userA, {
      period: 'mensual',
      farmId: oldestFarmA.id,
    });
    expect(dataFiltered.farmOptions).toHaveLength(MAX_FARM_OPTIONS);
    const selectedOption = dataFiltered.farmOptions.find(
      (opt) => Number(opt.id) === Number(oldestFarmA.id),
    );
    expect(selectedOption).toBeDefined();
    expect(selectedOption.selected).toBe(true);
    expect(dataFiltered.farmSelectorMeta.isTruncated).toBe(true);
  });

  it('calcula el Top 4 real de predios activos en SQL sin limitarse a los primeros 10', async () => {
    const data = await getOperationalReportsData(userA, { period: 'mensual' });

    expect(data.activeFarms).toHaveLength(4);
    expect(data.activeFarms.map((f) => f.id)).toEqual([
      userAFarms[1].id,
      userAFarms[2].id,
      userAFarms[3].id,
      userAFarms[4].id,
    ]);
    expect(data.activeFarms.map((f) => f.alertsCount)).toEqual([5, 4, 3, 2]);
  });

  it('mantiene paridad numérica exacta contra cálculos de referencia (incluyendo product_id null, fuera de rango, predio vacío y usuario sin predios)', async () => {
    const fixedRef = new Date();
    const emptyFarm = userAFarms[99];

    const scenarios = [
      { label: 'userA mensual', user: userA, query: { period: 'mensual' } },
      {
        label: 'userA trimestral',
        user: userA,
        query: { period: 'trimestral' },
      },
      {
        label: 'predio sin aplicaciones ni reportes',
        user: userA,
        query: { period: 'mensual', farmId: emptyFarm.id },
      },
      {
        label: 'usuario sin predios',
        user: userEmpty,
        query: { period: 'mensual' },
      },
    ];

    for (const sc of scenarios) {
      const [refData, optData] = await Promise.all([
        computeLegacyReferenceData(sc.user, sc.query, fixedRef),
        getOperationalReportsData(sc.user, sc.query, {
          referenceDate: fixedRef,
        }),
      ]);

      expect(optData.kpis).toEqual(refData.kpis);
      expect(optData.monthlyApplications.map((m) => m.count)).toEqual(
        refData.monthlyCounts,
      );
      expect(optData.productDistribution.total).toBe(refData.productTotal);

      const optDistMap = Object.fromEntries(
        optData.productDistribution.types.map((t) => [t.name, t.count]),
      );
      expect(optDistMap).toEqual(refData.productCountsByName);

      expect(
        optData.topPlagues.map((p) => ({ name: p.name, count: p.count })),
      ).toEqual(refData.topPlagues);
      expect(optData.latestApplications.map((a) => a.id)).toEqual(
        refData.latestApplicationIds,
      );
    }
  });

  it('alinea TO_CHAR en PostgreSQL con el agrupamiento mensual JS en fronteras de mes y applied_at null', async () => {
    const refBoundary = new Date('2026-02-15T12:00:00Z');
    const boundaryRange = getPeriodDateRange('mensual', refBoundary);

    for (const tz of ['America/Mexico_City', 'UTC']) {
      const [refData, sqlMonthly] = await Promise.all([
        computeLegacyReferenceData(
          userA,
          { period: 'mensual', farmId: boundaryFarm.id },
          refBoundary,
          tz,
        ),
        calculateMonthlyApplications(
          boundaryRange,
          userA,
          boundaryFarm.id,
          refBoundary,
          tz,
        ),
      ]);

      expect(sqlMonthly.map((m) => m.count)).toEqual(refData.monthlyCounts);
      expect(sqlMonthly.map((m) => m.label)).toEqual([
        MONTH_ABBRS[10], // Nov
        MONTH_ABBRS[11], // Dic
        MONTH_ABBRS[0], // Ene
        MONTH_ABBRS[1], // Feb
      ]);
    }

    // Verificación directa en PostgreSQL para applied_at: null con COALESCE en fronteras de mes
    const boundaryTuples = [
      {
        appliedAt: null,
        createdAt: '2026-01-31T23:30:00Z',
        expected: { 'America/Mexico_City': '2026-01', UTC: '2026-01' },
      },
      {
        appliedAt: null,
        createdAt: '2026-02-01T01:00:00Z',
        expected: { 'America/Mexico_City': '2026-01', UTC: '2026-02' },
      },
      {
        appliedAt: null,
        createdAt: '2026-02-01T06:30:00Z',
        expected: { 'America/Mexico_City': '2026-02', UTC: '2026-02' },
      },
    ];

    for (const tz of ['America/Mexico_City', 'UTC']) {
      for (const sample of boundaryTuples) {
        const [row] = await sequelize.query(
          `SELECT TO_CHAR(
             COALESCE((:appliedAt::date::timestamp AT TIME ZONE 'UTC'), :createdAt::timestamptz) AT TIME ZONE :tz,
             'YYYY-MM'
           ) AS "monthKey"`,
          {
            replacements: {
              appliedAt: sample.appliedAt,
              createdAt: sample.createdAt,
              tz,
            },
            type: Sequelize.QueryTypes.SELECT,
          },
        );
        expect(row.monthKey).toBe(sample.expected[tz]);
      }
    }
  });

  it('cuando format=csv ejecuta únicamente la consulta de exportación (applications y health)', async () => {
    const isReportQuery = (sql) =>
      /FROM\s+"(Farms|FarmApplications|FarmHealthReports)"/i.test(sql) ||
      /WITH\s+alert_counts/i.test(sql);

    const spy = jest.spyOn(sequelize, 'query');
    const appsCsvRes = await agentA.get(
      '/private/reports?format=csv&period=mensual&reportType=applications',
    );
    const appsReportQueries = spy.mock.calls
      .map((c) => String(c[0]))
      .filter(isReportQuery);
    spy.mockClear();

    const healthCsvRes = await agentA.get(
      '/private/reports?format=csv&period=mensual&reportType=health',
    );
    const healthReportQueries = spy.mock.calls
      .map((c) => String(c[0]))
      .filter(isReportQuery);
    spy.mockRestore();

    expect(appsCsvRes.status).toBe(200);
    expect(appsCsvRes.text.startsWith('\uFEFF')).toBe(true);
    expect(appsCsvRes.text).toContain('Producto Manual Sin Catálogo');
    expect(appsReportQueries).toHaveLength(1);
    expect(appsReportQueries[0]).toContain('FROM "FarmApplications" fa');

    expect(healthCsvRes.status).toBe(200);
    expect(healthCsvRes.text.startsWith('\uFEFF')).toBe(true);
    expect(healthCsvRes.text).toContain('Gusano Cogollero');
    expect(healthReportQueries).toHaveLength(1);
    expect(healthReportQueries[0]).toContain('FROM "FarmHealthReports" hr');
  });

  it('garantiza aislamiento estricto por user_id en HTML, PDF y CSV (sin farmId, propio y ajeno)', async () => {
    const ownFarm = userAFarms[104];
    const foreignFarmId = userBActiveFarm.id;

    // 1. Sin farmId: nunca expone datos de usuario B
    const htmlAll = await agentA.get('/private/reports?period=mensual');
    expect(htmlAll.status).toBe(200);
    expect(htmlAll.text).not.toContain('Predio Secreto B');
    expect(htmlAll.text).not.toContain('Plaga Exclusiva B');
    expect(htmlAll.text).not.toContain(productB.name);

    const pdfAll = await agentA
      .get('/private/reports?period=mensual&format=pdf')
      .buffer(true);
    expect(pdfAll.status).toBe(200);
    const pdfAllText = extractPdfReadableText(pdfAll.body);
    expect(pdfAllText).toContain(productHerb.name);
    expect(pdfAllText).not.toContain('Predio Secreto B');
    expect(pdfAllText).not.toContain('Plaga Exclusiva B');

    const csvAppsAll = await agentA.get(
      '/private/reports?period=mensual&format=csv&reportType=applications',
    );
    expect(csvAppsAll.text).toContain(productHerb.name);
    expect(csvAppsAll.text).not.toContain(productB.name);

    const csvHealthAll = await agentA.get(
      '/private/reports?period=mensual&format=csv&reportType=health',
    );
    expect(csvHealthAll.text).toContain('Gusano Cogollero');
    expect(csvHealthAll.text).not.toContain('Plaga Exclusiva B');

    // 2. Con farmId propio: filtra únicamente a ese predio
    const htmlOwn = await agentA.get(
      `/private/reports?period=mensual&farmId=${ownFarm.id}`,
    );
    expect(htmlOwn.status).toBe(200);
    expect(htmlOwn.text).toContain(ownFarm.name);
    expect(htmlOwn.text).toContain(productHerb.name);

    const csvOwn = await agentA.get(
      `/private/reports?period=mensual&format=csv&reportType=applications&farmId=${ownFarm.id}`,
    );
    expect(csvOwn.text).toContain(ownFarm.name);
    expect(csvOwn.text).not.toContain(userAFarms[0].name);

    // 3. Con farmId ajeno (de usuario B): cero fuga y resultado limpio vacío
    const htmlForeign = await agentA.get(
      `/private/reports?period=mensual&farmId=${foreignFarmId}`,
    );
    expect(htmlForeign.status).toBe(200);
    expect(htmlForeign.text).not.toContain('Predio Secreto B');
    expect(htmlForeign.text).not.toContain('Plaga Exclusiva B');
    expect(htmlForeign.text).not.toContain(productB.name);
    expect(htmlForeign.text).not.toContain(`value="${foreignFarmId}"`);

    const pdfForeign = await agentA
      .get(`/private/reports?period=mensual&format=pdf&farmId=${foreignFarmId}`)
      .buffer(true);
    expect(pdfForeign.status).toBe(200);
    const pdfForeignText = extractPdfReadableText(pdfForeign.body);
    expect(pdfForeignText).not.toContain('Predio Secreto B');
    expect(pdfForeignText).not.toContain('Plaga Exclusiva B');
    expect(pdfForeignText).not.toContain(productB.name);

    const csvAppsForeign = await agentA.get(
      `/private/reports?period=mensual&format=csv&reportType=applications&farmId=${foreignFarmId}`,
    );
    expect(csvAppsForeign.status).toBe(200);
    expect(csvAppsForeign.text.trim().split(/\r?\n/)).toHaveLength(1); // Solo encabezado

    const csvHealthForeign = await agentA.get(
      `/private/reports?period=mensual&format=csv&reportType=health&farmId=${foreignFarmId}`,
    );
    expect(csvHealthForeign.status).toBe(200);
    expect(csvHealthForeign.text.trim().split(/\r?\n/)).toHaveLength(1); // Solo encabezado

    // Verificación también de fetchHealthReportsForExport directamente
    const directHealth = await fetchHealthReportsForExport(
      getPeriodDateRange('mensual'),
      userA,
      foreignFarmId,
    );
    expect(directHealth).toEqual([]);
  });
});
