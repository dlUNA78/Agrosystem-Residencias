import db from '../models/index.js';
import { getLandListWhere } from './landAuthorizationService.js';

const { Farm, Sequelize } = db;

export const MONTH_ABBRS = [
  'Ene',
  'Feb',
  'Mar',
  'Abr',
  'May',
  'Jun',
  'Jul',
  'Ago',
  'Sep',
  'Oct',
  'Nov',
  'Dic',
];

export const MAX_FARM_OPTIONS = 100;

const MAX_PG_INT = 2147483647;
const PALETTE = ['#1b4332', '#2d6a4f', '#40916c', '#d97706', '#e11d48'];

const CATEGORY_COLORS = {
  herbicida: '#1b4332',
  insecticida: '#0f172a',
  fungicida: '#059669',
  fertilizante: '#d97706',
  otros: '#64748b',
};

const DONUT_RADIUS = 44;
const DONUT_CIRCUMFERENCE = Number((2 * Math.PI * DONUT_RADIUS).toFixed(2));

const EMPTY_KPIS = Object.freeze({
  reportedPlagues: 0,
  chemicalApplications: 0,
  criticalAlerts: 0,
  monitoredFarms: 0,
  formattedHectares: '0 ha',
});

const EMPTY_PRODUCT_DISTRIBUTION = Object.freeze({
  total: 0,
  conicGradientStyle: 'background: #e2e8f0;',
  types: [],
});

const selectRows = async (sql, replacements = {}) =>
  db.sequelize.query(sql, {
    replacements,
    type: Sequelize?.QueryTypes?.SELECT || 'SELECT',
  });

const parsePositiveFarmId = (rawFarmId) => {
  if (rawFarmId === null || rawFarmId === undefined || rawFarmId === '') {
    return null;
  }
  const parsed = Number(rawFarmId);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > MAX_PG_INT) {
    return null;
  }
  return parsed;
};

/**
 * Resuelve la zona horaria IANA efectiva de la aplicación para alinear
 * las agrupaciones mensuales de PostgreSQL con JavaScript.
 */
export const resolveReportTimeZone = (timeZoneOverride = null) => {
  if (typeof timeZoneOverride === 'string' && timeZoneOverride.trim()) {
    return timeZoneOverride.trim();
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
};

/**
 * Normaliza y sanea los parámetros de consulta de reportes
 */
export const normalizeReportQuery = (query = {}) => {
  const allowedPeriods = ['semanal', 'mensual', 'trimestral', 'anual'];
  const rawPeriod =
    typeof query.period === 'string' ? query.period.trim().toLowerCase() : '';
  const period = allowedPeriods.includes(rawPeriod) ? rawPeriod : 'mensual';

  const allowedFormats = ['csv', 'pdf'];
  const rawFormat =
    typeof query.format === 'string' ? query.format.trim().toLowerCase() : '';
  const format = allowedFormats.includes(rawFormat) ? rawFormat : '';

  const allowedTypes = ['general', 'health', 'applications'];
  const rawType =
    typeof query.reportType === 'string'
      ? query.reportType.trim().toLowerCase()
      : '';
  const reportType = allowedTypes.includes(rawType) ? rawType : 'general';

  const farmId = parsePositiveFarmId(query.farmId);

  return { period, format, reportType, farmId };
};

/**
 * Calcula el rango de fechas [startDate, endDate] para el período seleccionado
 */
export const getPeriodDateRange = (period, referenceDate = new Date()) => {
  const periodDaysMap = {
    semanal: 7,
    mensual: 30,
    trimestral: 90,
    anual: 365,
  };

  const days = periodDaysMap[period] ?? 30;
  const startDate = new Date(referenceDate);
  startDate.setDate(startDate.getDate() - days);
  startDate.setHours(0, 0, 0, 0);

  const endDate = new Date(referenceDate);
  endDate.setHours(23, 59, 59, 999);

  return { startDate, endDate, days };
};

/**
 * Formatea una fecha a representación humana legible sin desfase por zona horaria
 */
export const formatDisplayDate = (dateStr) => {
  if (!dateStr) return 'Sin fecha';
  if (typeof dateStr === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    const [year, month, day] = dateStr.slice(0, 10).split('-');
    const monthIndex = parseInt(month, 10) - 1;
    const monthName = MONTH_ABBRS[monthIndex] ?? month;
    return `${parseInt(day, 10)} ${monthName} ${year}`;
  }

  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return String(dateStr);
  const day = d.getDate();
  const monthName = MONTH_ABBRS[d.getMonth()] ?? '';
  const year = d.getFullYear();
  return `${day} ${monthName} ${year}`;
};

/**
 * Extrae las iniciales de dos caracteres de un nombre completo
 */
export const getTechnicianInitials = (fullName) => {
  if (!fullName || typeof fullName !== 'string') return 'TK';
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return fullName.slice(0, 2).toUpperCase() || 'TK';
};

/**
 * Retorna las clases visuales de Tailwind según la categoría de producto
 */
export const getCategoryBadgeClass = (category) => {
  const norm = (category || '').toLowerCase();
  const badgeMap = {
    herbicida: 'bg-primary/10 text-primary',
    insecticida: 'bg-red-50 text-red-600',
    fungicida: 'bg-blue-50 text-blue-600',
    fertilizante: 'bg-amber-50 text-amber-600',
  };
  return badgeMap[norm] ?? 'bg-slate-100 text-slate-600';
};

export const buildFarmScope = (user, farmId) => {
  const farmWhere = getLandListWhere(user, { status: 'active' });
  if (farmId) {
    farmWhere.id = farmId;
  }

  return {
    farmWhere,
    includeFarm: {
      model: Farm,
      as: 'farm',
      where: farmWhere,
      required: true,
      attributes: ['id', 'name', 'municipality', 'size_hectares'],
    },
  };
};

const buildFarmSqlScope = (user, farmId = null, alias = 'f') => {
  const conditions = [`${alias}."status" = true`];
  const replacements = {};

  if (user?.id) {
    conditions.push(`${alias}."user_id" = :userId`);
    replacements.userId = Number(user.id);
  }

  if (farmId) {
    conditions.push(`${alias}."id" = :farmId`);
    replacements.farmId = Number(farmId);
  }

  return {
    whereSql: conditions.join(' AND '),
    replacements,
  };
};

const formatHectaresText = (rawHectares) => {
  const hectares = Number(rawHectares) || 0;
  return `${hectares.toLocaleString('es-MX', {
    maximumFractionDigits: 1,
  })} ha`;
};

const fetchFarmKpiStats = async (user, farmId) => {
  const { whereSql: baseWhereSql, replacements: baseReplacements } =
    buildFarmSqlScope(user, null, 'f');

  if (farmId) {
    const rows = await selectRows(
      `SELECT
         COUNT(*) FILTER (WHERE f."id" = :farmId)::int AS "monitoredFarms",
         COALESCE(SUM(f."size_hectares") FILTER (WHERE f."id" = :farmId), 0) AS "totalHectares",
         COUNT(*)::int AS "totalAccessibleFarms"
       FROM "Farms" f
       WHERE ${baseWhereSql}`,
      { ...baseReplacements, farmId: Number(farmId) },
    );
    return rows[0] || {};
  }

  const rows = await selectRows(
    `SELECT
       COUNT(*)::int AS "monitoredFarms",
       COALESCE(SUM(f."size_hectares"), 0) AS "totalHectares",
       COUNT(*)::int AS "totalAccessibleFarms"
     FROM "Farms" f
     WHERE ${baseWhereSql}`,
    baseReplacements,
  );
  return rows[0] || {};
};

const fetchHealthKpiStats = async (dateRange, user, farmId) => {
  const { startDate, endDate } = dateRange;
  const { whereSql, replacements } = buildFarmSqlScope(user, farmId, 'f');

  const rows = await selectRows(
    `SELECT
       COUNT(hr."id")::int AS "reportedPlagues",
       COUNT(hr."id") FILTER (WHERE hr."severity" IN ('high', 'critical'))::int AS "criticalAlerts"
     FROM "FarmHealthReports" hr
     INNER JOIN "Farms" f ON f."id" = hr."farm_id"
     WHERE ${whereSql}
       AND hr."createdAt" BETWEEN :startDate AND :endDate`,
    { ...replacements, startDate, endDate },
  );

  return rows[0] || {};
};

const fetchApplicationsCount = async (dateRange, user, farmId) => {
  const { startDate, endDate } = dateRange;
  const { whereSql, replacements } = buildFarmSqlScope(user, farmId, 'f');

  const rows = await selectRows(
    `SELECT COUNT(fa."id")::int AS "chemicalApplications"
     FROM "FarmApplications" fa
     INNER JOIN "Farms" f ON f."id" = fa."farm_id"
     WHERE ${whereSql}
       AND fa."createdAt" BETWEEN :startDate AND :endDate`,
    { ...replacements, startDate, endDate },
  );

  return Number(rows[0]?.chemicalApplications) || 0;
};

const buildKpisPayload = (farmStats, healthStats, chemicalApplications) => {
  const monitoredFarms = Number(farmStats?.monitoredFarms) || 0;
  if (monitoredFarms === 0) {
    return { ...EMPTY_KPIS };
  }

  return {
    reportedPlagues: Number(healthStats?.reportedPlagues) || 0,
    chemicalApplications: Number(chemicalApplications) || 0,
    criticalAlerts: Number(healthStats?.criticalAlerts) || 0,
    monitoredFarms,
    formattedHectares: formatHectaresText(farmStats?.totalHectares),
  };
};

export const calculateKpis = async (dateRange, user, farmId) => {
  const [farmStats, healthStats, chemicalApplications] = await Promise.all([
    fetchFarmKpiStats(user, farmId),
    fetchHealthKpiStats(dateRange, user, farmId),
    fetchApplicationsCount(dateRange, user, farmId),
  ]);

  return buildKpisPayload(farmStats, healthStats, chemicalApplications);
};

const getYearMonthInTimeZone = (date, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  const month = Number(parts.find((p) => p.type === 'month')?.value);
  return { year, monthIndex: month - 1 };
};

const buildRecentMonthsSequence = (
  count = 4,
  referenceDate = new Date(),
  timeZone = resolveReportTimeZone(),
) => {
  const list = [];
  const ref = new Date(referenceDate);
  const { year, monthIndex } = getYearMonthInTimeZone(ref, timeZone);

  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(year, monthIndex - i, 1));
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth();
    list.push({
      year: y,
      monthIndex: m,
      label: MONTH_ABBRS[m],
      key: `${y}-${String(m + 1).padStart(2, '0')}`,
      count: 0,
    });
  }
  return list;
};

const attachSvgBarMetrics = (months, maxCount) =>
  months.map((m, idx) => {
    const heightPercentage =
      maxCount > 0 ? Math.max(12, Math.round((m.count / maxCount) * 100)) : 8;
    const barHeight = Math.max(8, Math.round((heightPercentage / 100) * 102));
    const barX = 28 + idx * 82;
    const barY = 126 - barHeight;

    return {
      label: m.label,
      count: m.count,
      heightPercentage,
      barColor: m.count > 0 ? '#1b4332' : '#e2e8f0',
      barX,
      barY,
      barWidth: 46,
      barHeight,
      centerX: barX + 23,
      countY: Math.max(14, barY - 6),
    };
  });

export const calculateMonthlyApplications = async (
  dateRange,
  user,
  farmId,
  referenceDate = new Date(),
  timeZoneOverride = null,
) => {
  const { startDate, endDate } = dateRange;
  const timeZone = resolveReportTimeZone(timeZoneOverride);
  const months = buildRecentMonthsSequence(4, referenceDate, timeZone);
  const { whereSql, replacements } = buildFarmSqlScope(user, farmId, 'f');

  // applied_at es DATE (sin hora); interpretarlo en UTC y luego convertir a :timeZone
  // replica exactamente new Date('YYYY-MM-DD') en JS local, y COALESCE usa createdAt (timestamptz).
  const rows = await selectRows(
    `SELECT
       TO_CHAR(
         COALESCE((fa."applied_at"::timestamp AT TIME ZONE 'UTC'), fa."createdAt") AT TIME ZONE :timeZone,
         'YYYY-MM'
       ) AS "monthKey",
       COUNT(fa."id")::int AS "count"
     FROM "FarmApplications" fa
     INNER JOIN "Farms" f ON f."id" = fa."farm_id"
     WHERE ${whereSql}
       AND fa."createdAt" BETWEEN :startDate AND :endDate
     GROUP BY 1`,
    { ...replacements, startDate, endDate, timeZone },
  );

  const countByMonth = new Map();
  for (const row of rows || []) {
    if (row.monthKey) {
      countByMonth.set(row.monthKey, Number(row.count) || 0);
    }
  }

  let maxCount = 0;
  for (const item of months) {
    item.count = countByMonth.get(item.key) || 0;
    if (item.count > maxCount) maxCount = item.count;
  }

  return attachSvgBarMetrics(months, maxCount);
};

const buildDonutSegments = (counts, total) => {
  let currentPercent = 0;
  let cumulativeArc = 0;
  const gradientStops = [];
  const types = [];

  for (const [name, count] of counts.entries()) {
    const pct = Math.round((count / total) * 100);
    const colorKey = name.toLowerCase().replace(/s$/, '');
    const color = CATEGORY_COLORS[colorKey] || CATEGORY_COLORS.otros;
    const nextPercent = currentPercent + pct;
    const arcLength = Number(
      ((count / total) * DONUT_CIRCUMFERENCE).toFixed(2),
    );
    const dashOffset = Number((-cumulativeArc).toFixed(2));

    gradientStops.push(`${color} ${currentPercent}% ${nextPercent}%`);
    currentPercent = nextPercent;
    cumulativeArc += arcLength;

    types.push({
      name,
      count,
      percentage: pct,
      color,
      dashArray: `${arcLength} ${DONUT_CIRCUMFERENCE}`,
      dashOffset,
    });
  }

  return { types, gradientStops };
};

export const calculateProductDistribution = async (dateRange, user, farmId) => {
  const { startDate, endDate } = dateRange;
  const { whereSql, replacements } = buildFarmSqlScope(user, farmId, 'f');

  const rows = await selectRows(
    `SELECT
       CASE
         WHEN LOWER(TRIM(COALESCE(p."category", ''))) LIKE '%herbicida%' THEN 'Herbicidas'
         WHEN LOWER(TRIM(COALESCE(p."category", ''))) LIKE '%insecticida%' THEN 'Insecticidas'
         WHEN LOWER(TRIM(COALESCE(p."category", ''))) LIKE '%fungicida%' THEN 'Fungicidas'
         WHEN LOWER(TRIM(COALESCE(p."category", ''))) LIKE '%fertilizante%'
           OR LOWER(TRIM(COALESCE(p."category", ''))) LIKE '%abono%' THEN 'Fertilizantes'
         ELSE 'Otros'
       END AS "categoryName",
       COUNT(fa."id")::int AS "count"
     FROM "FarmApplications" fa
     INNER JOIN "Farms" f ON f."id" = fa."farm_id"
     LEFT JOIN "Products" p ON p."id" = fa."product_id"
     WHERE ${whereSql}
       AND fa."createdAt" BETWEEN :startDate AND :endDate
     GROUP BY 1
     ORDER BY "count" DESC, "categoryName" ASC`,
    { ...replacements, startDate, endDate },
  );

  if (!rows || rows.length === 0) {
    return { ...EMPTY_PRODUCT_DISTRIBUTION, types: [] };
  }

  const counts = new Map();
  let total = 0;
  for (const row of rows) {
    const count = Number(row.count) || 0;
    if (count > 0) {
      counts.set(row.categoryName, count);
      total += count;
    }
  }

  if (total === 0) {
    return { ...EMPTY_PRODUCT_DISTRIBUTION, types: [] };
  }

  const { types, gradientStops } = buildDonutSegments(counts, total);
  return {
    total,
    conicGradientStyle: `background: conic-gradient(${gradientStops.join(', ')});`,
    types,
  };
};

export const calculateTopPlagues = async (dateRange, user, farmId) => {
  const { startDate, endDate } = dateRange;
  const { whereSql, replacements } = buildFarmSqlScope(user, farmId, 'f');

  const reports = await selectRows(
    `SELECT
       hr."plague_name",
       COUNT(hr."id")::int AS "count"
     FROM "FarmHealthReports" hr
     INNER JOIN "Farms" f ON f."id" = hr."farm_id"
     WHERE ${whereSql}
       AND hr."createdAt" BETWEEN :startDate AND :endDate
     GROUP BY hr."plague_name"
     ORDER BY "count" DESC, hr."plague_name" ASC
     LIMIT 5`,
    { ...replacements, startDate, endDate },
  );

  if (!reports || reports.length === 0) {
    return [];
  }

  const maxCount = Number(reports[0]?.count) || 1;

  return reports.map((row, index) => {
    const count = Number(row.count) || 0;
    const percentage = Math.max(15, Math.round((count / maxCount) * 100));
    return {
      name: row.plague_name || 'Plaga no identificada',
      count,
      percentage,
      color: PALETTE[index % PALETTE.length],
    };
  });
};

const getAlertBadgeInfo = (count) => {
  if (count >= 3) {
    return {
      badgeClass: 'bg-rose-50 text-rose-700 border border-rose-200',
      badgeText: `${count} alertas`,
    };
  }
  if (count === 2) {
    return {
      badgeClass: 'bg-amber-50 text-amber-700 border border-amber-200',
      badgeText: `${count} alertas`,
    };
  }
  if (count === 1) {
    return {
      badgeClass: 'bg-emerald-50 text-emerald-700 border border-emerald-200',
      badgeText: '1 alerta',
    };
  }
  return {
    badgeClass: 'bg-slate-100 text-slate-600 border border-slate-200',
    badgeText: 'Sin alertas',
  };
};

export const calculateActiveFarms = async (dateRange, user, farmId) => {
  const { startDate, endDate } = dateRange;
  const { whereSql, replacements } = buildFarmSqlScope(user, farmId, 'f');

  // Top 4 real global sobre todos los predios activos del usuario, evitando
  // escanear todos los predios cuando hay miles y completando hasta 4 si hay <4 con alertas.
  const rows = await selectRows(
    `WITH alert_counts AS (
       SELECT
         hr."farm_id",
         f."createdAt" AS "farm_created_at",
         COUNT(hr."id")::int AS "alertsCount"
       FROM "FarmHealthReports" hr
       INNER JOIN "Farms" f ON f."id" = hr."farm_id"
       WHERE ${whereSql}
         AND hr."severity" IN ('high', 'critical')
         AND hr."createdAt" BETWEEN :startDate AND :endDate
       GROUP BY hr."farm_id", f."createdAt"
       ORDER BY "alertsCount" DESC, f."createdAt" DESC, hr."farm_id" DESC
       LIMIT 4
     ),
     top_with_alerts AS (
       SELECT
         f."id",
         f."name",
         f."municipality",
         f."size_hectares",
         f."createdAt" AS "farm_created_at",
         ac."alertsCount"
       FROM alert_counts ac
       INNER JOIN "Farms" f ON f."id" = ac."farm_id"
     ),
     fallback_farms AS (
       SELECT
         f."id",
         f."name",
         f."municipality",
         f."size_hectares",
         f."createdAt" AS "farm_created_at",
         0::int AS "alertsCount"
       FROM "Farms" f
       WHERE ${whereSql}
         AND NOT EXISTS (
           SELECT 1 FROM alert_counts ac WHERE ac."farm_id" = f."id"
         )
       ORDER BY f."createdAt" DESC, f."id" DESC
       LIMIT 4
     )
     SELECT "id", "name", "municipality", "size_hectares", "alertsCount"
     FROM (
       SELECT * FROM top_with_alerts
       UNION ALL
       SELECT * FROM fallback_farms
     ) combined
     ORDER BY "alertsCount" DESC, "farm_created_at" DESC, "id" DESC
     LIMIT 4`,
    { ...replacements, startDate, endDate },
  );

  return (rows || []).map((f) => {
    const alertsCount = Number(f.alertsCount) || 0;
    const badge = getAlertBadgeInfo(alertsCount);
    return {
      id: f.id,
      name: f.name,
      municipality: f.municipality || 'Sinaloa',
      sizeHectares: Number(f.size_hectares) || 0,
      alertsCount,
      alertBadgeClass: badge.badgeClass,
      alertBadgeText: badge.badgeText,
    };
  });
};

const extractFarmMeta = (farm) => {
  const f = farm || {};
  const municipality = f.municipality || 'Lote';
  const hectares = f.size_hectares || 0;
  return {
    farmName: f.name || 'Predio sin nombre',
    farmDetails: `${municipality} · ${hectares} ha`,
  };
};

const extractProductMeta = (raw, product) => {
  const p = product || {};
  const category = p.category || 'Químico';
  const doseValue = raw.dose_value || '0';
  const doseUnit = raw.dose_unit || 'L/ha';

  return {
    productName: raw.product_name || p.name || 'Producto agrícola',
    category,
    categoryBadgeClass: getCategoryBadgeClass(category),
    activeIngredient: raw.active_ingredient || 'No especificado',
    doseText: `${doseValue} ${doseUnit}`,
  };
};

const extractTechnicianMeta = (technician) => {
  const t = technician || {};
  const fullName = t.full_name || 'Técnico de campo';
  return {
    technicianName: fullName,
    technicianInitials: getTechnicianInitials(fullName),
  };
};

const formatApplicationItem = (item) => {
  const raw = item.toJSON ? item.toJSON() : item;
  const { farmName, farmDetails } = extractFarmMeta(raw.farm);
  const prodMeta = extractProductMeta(raw, raw.product);
  const techMeta = extractTechnicianMeta(raw.createdBy);

  return {
    id: raw.id,
    formattedDate: formatDisplayDate(raw.applied_at || raw.createdAt),
    farmName,
    farmDetails,
    ...prodMeta,
    ...techMeta,
  };
};

const mapApplicationSqlRow = (row) =>
  formatApplicationItem({
    ...row,
    farm: {
      name: row.farm_name,
      municipality: row.farm_municipality,
      size_hectares: row.farm_size_hectares,
    },
    product:
      row.product_catalog_name || row.product_category
        ? {
            name: row.product_catalog_name,
            category: row.product_category,
          }
        : null,
    createdBy: row.technician_full_name
      ? { full_name: row.technician_full_name }
      : null,
  });

const queryApplications = async (dateRange, user, farmId, limit = null) => {
  const { startDate, endDate } = dateRange;
  const { whereSql, replacements } = buildFarmSqlScope(user, farmId, 'f');
  const limitClause = limit ? 'LIMIT :limit' : '';

  const rows = await selectRows(
    `SELECT
       fa."id",
       TO_CHAR(fa."applied_at", 'YYYY-MM-DD') AS "applied_at",
       fa."createdAt",
       fa."product_name",
       fa."active_ingredient",
       fa."dose_value",
       fa."dose_unit",
       f."name" AS "farm_name",
       f."municipality" AS "farm_municipality",
       f."size_hectares" AS "farm_size_hectares",
       p."name" AS "product_catalog_name",
       p."category" AS "product_category",
       u."full_name" AS "technician_full_name"
     FROM "FarmApplications" fa
     INNER JOIN "Farms" f ON f."id" = fa."farm_id"
     LEFT JOIN "Products" p ON p."id" = fa."product_id"
     LEFT JOIN "Users" u ON u."id" = fa."created_by_user_id"
     WHERE ${whereSql}
       AND fa."createdAt" BETWEEN :startDate AND :endDate
     ORDER BY fa."applied_at" DESC, fa."id" DESC
     ${limitClause}`,
    {
      ...replacements,
      startDate,
      endDate,
      ...(limit ? { limit: Number(limit) } : {}),
    },
  );

  return (rows || []).map(mapApplicationSqlRow);
};

export const fetchLatestApplications = async (
  dateRange,
  user,
  farmId,
  limit = 10,
) => queryApplications(dateRange, user, farmId, limit);

export const fetchApplicationsForExport = async (dateRange, user, farmId) =>
  queryApplications(dateRange, user, farmId, null);

const getHealthMeta = (raw) => ({
  date: formatDisplayDate(raw.observed_at || raw.createdAt),
  farm: raw.farm?.name || 'Predio',
  plague: raw.plague_name || 'Plaga',
});

const getHealthStatus = (raw) => ({
  severity: raw.severity || 'low',
  status: raw.status || 'open',
  description: raw.description || '',
  technician: raw.createdBy?.full_name || 'Técnico',
});

const formatHealthReportItem = (item) => {
  const raw = item.toJSON ? item.toJSON() : item;
  return {
    ...getHealthMeta(raw),
    ...getHealthStatus(raw),
  };
};

export const fetchHealthReportsForExport = async (dateRange, user, farmId) => {
  const { startDate, endDate } = dateRange;
  const { whereSql, replacements } = buildFarmSqlScope(user, farmId, 'f');

  const rows = await selectRows(
    `SELECT
       hr."id",
       TO_CHAR(hr."observed_at", 'YYYY-MM-DD') AS "observed_at",
       hr."createdAt",
       hr."plague_name",
       hr."severity",
       hr."status",
       hr."description",
       f."name" AS "farm_name",
       u."full_name" AS "technician_full_name"
     FROM "FarmHealthReports" hr
     INNER JOIN "Farms" f ON f."id" = hr."farm_id"
     LEFT JOIN "Users" u ON u."id" = hr."created_by_user_id"
     WHERE ${whereSql}
       AND hr."createdAt" BETWEEN :startDate AND :endDate
     ORDER BY hr."observed_at" DESC, hr."id" DESC`,
    { ...replacements, startDate, endDate },
  );

  return (rows || []).map((row) =>
    formatHealthReportItem({
      ...row,
      farm: { name: row.farm_name },
      createdBy: row.technician_full_name
        ? { full_name: row.technician_full_name }
        : null,
    }),
  );
};

export const fetchAccessibleFarmOptions = async (
  user,
  selectedFarmId = null,
  { maxOptions = MAX_FARM_OPTIONS } = {},
) => {
  const { whereSql, replacements } = buildFarmSqlScope(user, null, 'f');
  const farms = await selectRows(
    `SELECT f."id", f."name", f."municipality"
     FROM "Farms" f
     WHERE ${whereSql}
     ORDER BY f."createdAt" DESC, f."id" DESC
     LIMIT :limit`,
    { ...replacements, limit: maxOptions },
  );

  let finalFarms = Array.isArray(farms) ? [...farms] : [];
  const normalizedSelectedId = parsePositiveFarmId(selectedFarmId);

  if (
    normalizedSelectedId &&
    !finalFarms.some((farm) => Number(farm.id) === normalizedSelectedId)
  ) {
    const { whereSql: selectedWhere, replacements: selectedRepl } =
      buildFarmSqlScope(user, normalizedSelectedId, 'f');
    const selectedRows = await selectRows(
      `SELECT f."id", f."name", f."municipality"
       FROM "Farms" f
       WHERE ${selectedWhere}
       LIMIT 1`,
      selectedRepl,
    );
    const selectedFarm = selectedRows?.[0];

    if (selectedFarm) {
      finalFarms = [
        selectedFarm,
        ...finalFarms.slice(0, Math.max(0, maxOptions - 1)),
      ];
    }
  }

  return finalFarms.map((farm) => ({
    id: farm.id,
    name: farm.name,
    municipality: farm.municipality || '',
    selected: Number(farm.id) === normalizedSelectedId,
  }));
};

const buildFarmSelectorMeta = (farmStats, farmOptions) => {
  const totalCount = Number(farmStats?.totalAccessibleFarms) || 0;
  const shownCount = farmOptions.length;
  return {
    totalCount,
    shownCount,
    maxOptions: MAX_FARM_OPTIONS,
    isTruncated: totalCount > MAX_FARM_OPTIONS,
  };
};

export const getOperationalReportsData = async (
  user,
  query = {},
  {
    includeFarmOptions = true,
    referenceDate = new Date(),
    timeZone = null,
  } = {},
) => {
  const normalizedQuery = normalizeReportQuery(query);
  const dateRange = getPeriodDateRange(normalizedQuery.period, referenceDate);

  const [
    farmStats,
    healthStats,
    productDistribution,
    monthlyApplications,
    topPlagues,
    activeFarms,
    latestApplications,
    farmOptions,
  ] = await Promise.all([
    fetchFarmKpiStats(user, normalizedQuery.farmId),
    fetchHealthKpiStats(dateRange, user, normalizedQuery.farmId),
    calculateProductDistribution(dateRange, user, normalizedQuery.farmId),
    calculateMonthlyApplications(
      dateRange,
      user,
      normalizedQuery.farmId,
      referenceDate,
      timeZone,
    ),
    calculateTopPlagues(dateRange, user, normalizedQuery.farmId),
    calculateActiveFarms(dateRange, user, normalizedQuery.farmId),
    fetchLatestApplications(dateRange, user, normalizedQuery.farmId, 10),
    includeFarmOptions
      ? fetchAccessibleFarmOptions(user, normalizedQuery.farmId)
      : Promise.resolve([]),
  ]);

  const kpis = buildKpisPayload(
    farmStats,
    healthStats,
    productDistribution.total,
  );

  return {
    query: normalizedQuery,
    kpis,
    monthlyApplications,
    productDistribution,
    topPlagues,
    activeFarms,
    farmOptions,
    farmSelectorMeta: buildFarmSelectorMeta(farmStats, farmOptions),
    latestApplications,
    hasApplications: latestApplications.length > 0,
    hasPlagues: topPlagues.length > 0,
  };
};

const escapeCsv = (val) => {
  if (val === null || val === undefined) return '""';
  const str = String(val).replace(/"/g, '""');
  if (/^[=+\-@]/.test(str)) {
    return `"'${str}"`;
  }
  return `"${str}"`;
};

const buildHealthCsvRows = (healthRows) => {
  const header = [
    'Fecha Observada',
    'Predio',
    'Plaga / Enfermedad',
    'Severidad',
    'Estado',
    'Descripción / Síntomas',
    'Técnico Responsable',
  ];
  const rows = healthRows.map((r) => [
    r.date,
    r.farm,
    r.plague,
    r.severity,
    r.status,
    r.description,
    r.technician,
  ]);
  return [header, ...rows];
};

const buildApplicationsCsvRows = (applications) => {
  const header = [
    'Fecha Aplicación',
    'Predio',
    'Producto Comercial',
    'Categoría',
    'Ingrediente Activo',
    'Dosis',
    'Técnico Aplicador',
  ];
  const rows = applications.map((app) => [
    app.formattedDate,
    app.farmName,
    app.productName,
    app.category,
    app.activeIngredient,
    app.doseText,
    app.technicianName,
  ]);
  return [header, ...rows];
};

const resolveCsvTableRows = async (reportType, data, user, query = null) => {
  const resolvedQuery = query || data?.query || {};
  const dateRange = getPeriodDateRange(resolvedQuery.period);

  if (reportType === 'health') {
    const healthRows = await fetchHealthReportsForExport(
      dateRange,
      user,
      resolvedQuery.farmId,
    );
    return buildHealthCsvRows(healthRows);
  }

  if (!query && Array.isArray(data?.latestApplications)) {
    return buildApplicationsCsvRows(data.latestApplications);
  }

  const applicationRows = await fetchApplicationsForExport(
    dateRange,
    user,
    resolvedQuery.farmId,
  );
  return buildApplicationsCsvRows(applicationRows);
};

export const generateOperationalReportCsv = async ({
  reportType,
  data,
  user,
  query = null,
}) => {
  const UTF8_BOM = '\uFEFF';
  const tableRows = await resolveCsvTableRows(reportType, data, user, query);

  const csvBody = tableRows
    .map((row) => row.map(escapeCsv).join(','))
    .join('\r\n');

  return UTF8_BOM + csvBody;
};
