import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { buildOperationalReportPdfBuffer } from '../../src/services/reportPdfService.js';

const mockDb = {
  Sequelize: {
    Op: {
      between: Symbol('between'),
      in: Symbol('in'),
    },
    QueryTypes: {
      SELECT: 'SELECT',
    },
    fn: jest.fn((name, arg) => ({ fn: name, arg })),
    col: jest.fn((name) => ({ col: name })),
    literal: jest.fn((expr) => ({ literal: expr })),
  },
  sequelize: {
    query: jest.fn(),
  },
  Farm: {
    count: jest.fn(),
    sum: jest.fn(),
    findAll: jest.fn(),
  },
  FarmHealthReport: {
    count: jest.fn(),
    findAll: jest.fn(),
  },
  FarmApplication: {
    count: jest.fn(),
    findAll: jest.fn(),
  },
  Product: {},
  User: {},
  AuditLog: {
    create: jest.fn(),
  },
};

jest.unstable_mockModule('../../src/models/index.js', () => ({
  default: mockDb,
}));

const {
  MAX_FARM_OPTIONS,
  normalizeReportQuery,
  getPeriodDateRange,
  formatDisplayDate,
  getTechnicianInitials,
  getCategoryBadgeClass,
  fetchAccessibleFarmOptions,
  fetchLatestApplications,
  generateOperationalReportCsv,
} = await import('../../src/services/reportsService.js');

const { reportsPrivate } =
  await import('../../src/controllers/private/reportsController.js');

const createMockRes = () => ({
  render: jest.fn(),
  status: jest.fn().mockReturnThis(),
  setHeader: jest.fn(),
  send: jest.fn(),
});

const defaultSqlMatchRules = (overrides) => [
  {
    test: (sql) => sql.includes('AS "monitoredFarms"'),
    result: () =>
      overrides.farmStats ?? [
        {
          monitoredFarms: 12,
          totalHectares: '540.5',
          totalAccessibleFarms: 12,
        },
      ],
  },
  {
    test: (sql) => sql.includes('AS "reportedPlagues"'),
    result: () =>
      overrides.healthStats ?? [{ reportedPlagues: 45, criticalAlerts: 3 }],
  },
  {
    test: (sql) => sql.includes('AS "categoryName"'),
    result: () =>
      overrides.productDistribution ?? [
        { categoryName: 'Herbicidas', count: 18 },
        { categoryName: 'Insecticidas', count: 10 },
      ],
  },
  {
    test: (sql) => sql.includes('AS "monthKey"'),
    result: () => overrides.monthly ?? [],
  },
  {
    test: (sql) =>
      sql.includes('AS "count"') && sql.includes('hr."plague_name"'),
    result: () =>
      overrides.topPlagues ?? [{ plague_name: 'Gusano Cogollero', count: 18 }],
  },
  {
    test: (sql) => sql.includes('WITH alert_counts AS'),
    result: () =>
      overrides.activeFarms ?? [
        {
          id: 1,
          name: 'La Esperanza',
          municipality: 'Culiacán',
          size_hectares: '120',
          alertsCount: 3,
        },
      ],
  },
  {
    test: (sql) => sql.includes('FROM "FarmApplications" fa'),
    result: () =>
      overrides.applications ?? [
        {
          id: 1,
          applied_at: '2026-04-14',
          createdAt: new Date('2026-04-14T12:00:00Z'),
          product_name: 'Roundup',
          active_ingredient: 'Glifosato',
          dose_value: '2.5',
          dose_unit: 'L/ha',
          farm_name: 'La Esperanza',
          farm_municipality: 'Culiacán',
          farm_size_hectares: '120',
          product_catalog_name: 'Roundup',
          product_category: 'Herbicida',
          technician_full_name: 'Carlos Ruiz',
        },
      ],
  },
  {
    test: (sql) => sql.includes('FROM "FarmHealthReports" hr'),
    result: () => overrides.healthExport ?? [],
  },
  {
    test: (sql, options) =>
      sql.includes('FROM "Farms" f') && Boolean(options.replacements?.limit),
    result: () =>
      overrides.farmOptions ?? [
        { id: 1, name: 'La Esperanza', municipality: 'Culiacán' },
      ],
  },
  {
    test: (sql, options) =>
      sql.includes('FROM "Farms" f') && Boolean(options.replacements?.farmId),
    result: () => overrides.selectedFarm ?? [],
  },
];

const buildSqlRouter = (overrides = {}) => {
  const rules = defaultSqlMatchRules(overrides);
  return jest.fn(async (sql, options = {}) => {
    const matched = rules.find((r) => r.test(sql, options));
    return matched ? matched.result() : [];
  });
};

describe('módulo privado de reportes y estadísticas operativas', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('reportsService - funciones puras de soporte', () => {
    it('normaliza parámetros de consulta por defecto ante valores inválidos o vacíos', () => {
      const q = normalizeReportQuery({});
      expect(q.period).toBe('mensual');
      expect(q.format).toBe('');
      expect(q.reportType).toBe('general');
      expect(q.farmId).toBeNull();
    });

    it('acepta períodos válidos, formatos permitidos y sanea farmId entero positivo', () => {
      const q = normalizeReportQuery({
        period: 'TRIMESTRAL',
        format: 'CSV',
        reportType: 'HEALTH',
        farmId: '12',
      });
      expect(q.period).toBe('trimestral');
      expect(q.format).toBe('csv');
      expect(q.reportType).toBe('health');
      expect(q.farmId).toBe(12);

      expect(normalizeReportQuery({ farmId: '-5' }).farmId).toBeNull();
      expect(normalizeReportQuery({ farmId: '1.5' }).farmId).toBeNull();
      expect(
        normalizeReportQuery({ farmId: '999999999999999' }).farmId,
      ).toBeNull();
    });

    it('calcula rangos de fechas correctos para períodos mensual, trimestral y anual', () => {
      const ref = new Date('2026-06-30T12:00:00Z');
      const mensual = getPeriodDateRange('mensual', ref);
      expect(mensual.days).toBe(30);

      const trimestral = getPeriodDateRange('trimestral', ref);
      expect(trimestral.days).toBe(90);

      const anual = getPeriodDateRange('anual', ref);
      expect(anual.days).toBe(365);
    });

    it('formatea fechas sin desfase horario', () => {
      expect(formatDisplayDate('2026-04-14')).toBe('14 Abr 2026');
      expect(formatDisplayDate(null)).toBe('Sin fecha');
      expect(formatDisplayDate('fecha-invalida')).toBe('fecha-invalida');
    });

    it('extrae iniciales de dos letras para el técnico responsable', () => {
      expect(getTechnicianInitials('Luis Vázquez')).toBe('LV');
      expect(getTechnicianInitials('Pedro')).toBe('PE');
      expect(getTechnicianInitials('')).toBe('TK');
      expect(getTechnicianInitials(null)).toBe('TK');
    });

    it('asigna insignias de tailwind según la categoría de producto', () => {
      expect(getCategoryBadgeClass('Herbicida')).toContain('text-primary');
      expect(getCategoryBadgeClass('Insecticida')).toContain('text-red-600');
      expect(getCategoryBadgeClass('Fungicida')).toContain('text-blue-600');
      expect(getCategoryBadgeClass('Fertilizante')).toContain('text-amber-600');
      expect(getCategoryBadgeClass('Biológico')).toContain('text-slate-600');
    });

    it('genera archivo CSV con encabezados y BOM UTF-8 usando datos precalculados', async () => {
      const sampleData = {
        query: { period: 'mensual', farmId: null },
        latestApplications: [
          {
            formattedDate: '14 Abr 2026',
            farmName: 'La Esperanza',
            productName: 'Roundup Max',
            category: 'Herbicida',
            activeIngredient: 'Glifosato',
            doseText: '2.5 L/ha',
            technicianName: 'Luis Vázquez',
          },
        ],
      };

      const csv = await generateOperationalReportCsv({
        reportType: 'applications',
        data: sampleData,
        user: { id: 1, role: 'admin' },
      });

      expect(csv.startsWith('\uFEFF')).toBe(true);
      expect(csv).toContain('Fecha Aplicación');
      expect(csv).toContain('"Roundup Max"');
      expect(csv).toContain('"Glifosato"');
      expect(mockDb.sequelize.query).not.toHaveBeenCalled();
    });

    it('limita farmOptions a MAX_FARM_OPTIONS=100 e incluye el farmId seleccionado fuera del top 100', async () => {
      const top100 = Array.from({ length: MAX_FARM_OPTIONS }, (_, idx) => ({
        id: 2000 - idx,
        name: `Predio ${2000 - idx}`,
        municipality: 'Celaya',
      }));

      mockDb.sequelize.query
        .mockResolvedValueOnce(top100)
        .mockResolvedValueOnce([
          { id: 42, name: 'Predio Antiguo 42', municipality: 'Uruapan' },
        ]);

      const options = await fetchAccessibleFarmOptions(
        { id: 1, role: 'admin' },
        42,
      );

      expect(options).toHaveLength(MAX_FARM_OPTIONS);
      expect(options[0]).toEqual({
        id: 42,
        name: 'Predio Antiguo 42',
        municipality: 'Uruapan',
        selected: true,
      });
      expect(options.filter((o) => o.selected)).toHaveLength(1);
    });

    it('formatea aplicaciones con applied_at: null y product_id: null usando createdAt y categoría fallback', async () => {
      const createdAt = new Date(2026, 3, 18, 12, 0, 0);
      mockDb.sequelize.query.mockResolvedValueOnce([
        {
          id: 77,
          applied_at: null,
          createdAt,
          product_name: 'Bioestimulante Local',
          active_ingredient: null,
          dose_value: '1.5',
          dose_unit: 'L/ha',
          farm_name: 'Parcela Norte',
          farm_municipality: 'Celaya',
          farm_size_hectares: '25',
          product_catalog_name: null,
          product_category: null,
          technician_full_name: null,
        },
      ]);

      const rows = await fetchLatestApplications(
        getPeriodDateRange('mensual', createdAt),
        { id: 1, role: 'admin' },
        null,
        10,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: 77,
        formattedDate: '18 Abr 2026',
        productName: 'Bioestimulante Local',
        category: 'Químico',
        activeIngredient: 'No especificado',
        technicianName: 'Técnico de campo',
      });
    });
  });

  describe('controlador reportsPrivate', () => {
    it('renderiza la vista de reportes con métricas consolidadas en SQL sin listas IN gigantes', async () => {
      mockDb.sequelize.query.mockImplementation(buildSqlRouter());

      const req = {
        session: { user: { id: 1, role: 'admin' } },
        query: { period: 'mensual' },
      };
      const res = createMockRes();

      await reportsPrivate(req, res);

      expect(res.render).toHaveBeenCalledTimes(1);
      const [viewPath, renderData] = res.render.mock.calls[0];
      expect(viewPath).toBe('private/admin/reports');
      expect(renderData.activePage).toBe('reports');
      expect(renderData.kpis.reportedPlagues).toBe(45);
      expect(renderData.kpis.chemicalApplications).toBe(28);
      expect(renderData.kpis.criticalAlerts).toBe(3);
      expect(renderData.kpis.monitoredFarms).toBe(12);
      expect(renderData.hasApplications).toBe(true);
      expect(renderData.latestApplications[0].farmName).toBe('La Esperanza');
      expect(renderData.farmSelectorMeta).toEqual({
        totalCount: 12,
        shownCount: 1,
        maxOptions: 100,
        isTruncated: false,
      });
      expect(mockDb.Farm.findAll).not.toHaveBeenCalled();
      expect(mockDb.sequelize.query).toHaveBeenCalledTimes(8);
    });

    it('cuando format=csv ejecuta únicamente la consulta CSV y omite KPIs, gráficas y farmOptions', async () => {
      mockDb.sequelize.query.mockImplementation(
        buildSqlRouter({
          applications: [
            {
              id: 9,
              applied_at: '2026-04-14',
              createdAt: new Date('2026-04-14T12:00:00Z'),
              product_name: 'Roundup Max',
              active_ingredient: 'Glifosato',
              dose_value: '2.5',
              dose_unit: 'L/ha',
              farm_name: 'La Esperanza',
              farm_municipality: 'Culiacán',
              farm_size_hectares: '120',
              product_catalog_name: 'Roundup Max',
              product_category: 'Herbicida',
              technician_full_name: 'Luis Vázquez',
            },
          ],
        }),
      );
      mockDb.AuditLog.create.mockResolvedValue({});

      const req = {
        session: { user: { id: 2, role: 'admin' } },
        query: { format: 'csv', period: 'mensual', reportType: 'applications' },
      };
      const res = createMockRes();

      await reportsPrivate(req, res);

      expect(mockDb.sequelize.query).toHaveBeenCalledTimes(1);
      const [executedSql] = mockDb.sequelize.query.mock.calls[0];
      expect(executedSql).toContain('FROM "FarmApplications" fa');
      expect(executedSql).not.toContain('LIMIT');

      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Type',
        'text/csv; charset=utf-8',
      );
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        expect.stringContaining('attachment; filename='),
      );
      expect(res.send).toHaveBeenCalledTimes(1);
      expect(res.send.mock.calls[0][0]).toContain('"Roundup Max"');
      expect(mockDb.AuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: 2,
          action: 'export',
          table_name: 'Reports',
        }),
      );
    });

    it('cuando format=csv&reportType=health ejecuta únicamente la consulta de sanidad', async () => {
      mockDb.sequelize.query.mockImplementation(
        buildSqlRouter({
          healthExport: [
            {
              id: 4,
              observed_at: '2026-04-15',
              createdAt: new Date('2026-04-15T12:00:00Z'),
              plague_name: 'Roya',
              severity: 'high',
              status: 'open',
              description: 'Manchas en hoja',
              farm_name: 'Parcela Sur',
              technician_full_name: 'Ana López',
            },
          ],
        }),
      );
      mockDb.AuditLog.create.mockResolvedValue({});

      const req = {
        session: { user: { id: 2, role: 'inifap' } },
        query: { format: 'csv', period: 'mensual', reportType: 'health' },
      };
      const res = createMockRes();

      await reportsPrivate(req, res);

      expect(mockDb.sequelize.query).toHaveBeenCalledTimes(1);
      const [executedSql] = mockDb.sequelize.query.mock.calls[0];
      expect(executedSql).toContain('FROM "FarmHealthReports" hr');
      expect(res.send.mock.calls[0][0]).toContain('"Roya"');
    });

    it('responde 500 con fallback seguro ante error de base de datos', async () => {
      mockDb.sequelize.query.mockRejectedValue(new Error('DB failure'));

      const req = {
        session: { user: { id: 1, role: 'admin' } },
        query: {},
      };
      const res = createMockRes();

      await reportsPrivate(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.render).toHaveBeenCalledWith(
        'private/admin/reports',
        expect.objectContaining({
          errorMessage:
            'Ocurrió un error al cargar las estadísticas del sistema.',
          hasApplications: false,
          farmSelectorMeta: expect.objectContaining({
            maxOptions: 100,
            isTruncated: false,
          }),
        }),
      );
    });

    it('genera Resumen Ejecutivo en PDF (format=pdf) sin consultar farmOptions y soporta inline', async () => {
      mockDb.sequelize.query.mockImplementation(
        buildSqlRouter({
          farmStats: [
            {
              monitoredFarms: 0,
              totalHectares: 0,
              totalAccessibleFarms: 0,
            },
          ],
          healthStats: [{ reportedPlagues: 0, criticalAlerts: 0 }],
          productDistribution: [],
          topPlagues: [],
          activeFarms: [],
          applications: [],
        }),
      );
      mockDb.AuditLog.create.mockResolvedValue({});

      const req = {
        user: { id: 3, role: 'admin', full_name: 'Dra. Elena Ríos' },
        query: { format: 'pdf', period: 'semanal', disposition: 'inline' },
      };
      const res = createMockRes();

      await reportsPrivate(req, res);

      expect(mockDb.sequelize.query).toHaveBeenCalledTimes(7);
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Type',
        'application/pdf',
      );
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        expect.stringContaining(
          'inline; filename="INIFAP-Reporte-Operativo-semanal-',
        ),
      );
      const sentBuffer = res.send.mock.calls[0][0];
      expect(Buffer.isBuffer(sentBuffer)).toBe(true);
      expect(sentBuffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(mockDb.AuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: 3,
          action: 'export',
          table_name: 'Reports',
          new_values: expect.objectContaining({
            format: 'pdf',
            period: 'semanal',
          }),
        }),
      );
    });

    it('construye PDF con secciones completas y la plantilla reports.hbs cumple cero estilos/scripts inline', async () => {
      const pdfBuf = await buildOperationalReportPdfBuffer(
        {
          query: { period: 'trimestral' },
          kpis: {
            reportedPlagues: 12,
            chemicalApplications: 8,
            criticalAlerts: 2,
            monitoredFarms: 4,
            formattedHectares: '85.5 ha',
          },
          monthlyApplications: [{ label: 'Oct', count: 5 }],
          productDistribution: {
            total: 8,
            types: [{ name: 'Herbicidas', count: 5, percentage: 63 }],
          },
          topPlagues: [{ name: 'Roya Amarilla', count: 6, percentage: 100 }],
          activeFarms: [
            {
              name: 'Campo Celaya',
              municipality: 'Celaya',
              sizeHectares: 40,
              alertBadgeText: '2 alertas',
            },
          ],
          latestApplications: [
            {
              formattedDate: '20 Oct 2026',
              farmName: 'Campo Celaya',
              productName: 'Belt 480 SC',
              doseText: '0.2 L/ha',
              technicianName: 'Ing. Ruiz',
            },
          ],
        },
        { full_name: 'Ing. Ruiz' },
      );

      expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(pdfBuf.length).toBeGreaterThan(1200);

      const templateContent = fs.readFileSync(
        path.resolve('src/views/private/admin/reports.hbs'),
        'utf8',
      );
      expect(templateContent).not.toMatch(/<main\b/i);
      expect(templateContent).not.toMatch(/\bstyle\s*=\s*["']/i);
      expect(templateContent).not.toMatch(/\bon[a-z]+\s*=/i);
    });
  });
});
