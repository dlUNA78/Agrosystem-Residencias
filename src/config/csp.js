export const CSP_REPORT_ENDPOINT = '/api/csp-report';
export const CSP_REPORT_MAX_BYTES = '16kb';
export const CSP_REPORT_MAX_ITEMS = 5;
export const CSP_REPORT_MAX_FIELD_LENGTH = 200;

export const CSP_REPORT_CONTENT_TYPES = Object.freeze([
  'application/json',
  'application/csp-report',
  'application/reports+json',
]);

export const buildCspDirectives = () => ({
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'"],
  scriptSrcAttr: ["'none'"],
  styleSrc: ["'self'", "'unsafe-inline'"],
  imgSrc: [
    "'self'",
    'data:',
    'blob:',
    'https://tile.openstreetmap.org',
    'https://server.arcgisonline.com',
    'https://images.unsplash.com',
  ],
  fontSrc: ["'self'"],
  connectSrc: ["'self'"],
  frameSrc: ["'self'"],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],
  frameAncestors: ["'none'"],
  reportUri: [CSP_REPORT_ENDPOINT],
});

// useDefaults=false evita inyectar upgrade-insecure-requests y https: no solicitados.
export const buildHelmetCspOptions = () => ({
  reportOnly: true,
  useDefaults: false,
  directives: buildCspDirectives(),
});

const stripControlChars = (rawValue) => {
  if (typeof rawValue !== 'string') {
    return null;
  }
  let normalized = '';
  for (let i = 0; i < rawValue.length; i += 1) {
    const code = rawValue.charCodeAt(i);
    normalized += code < 32 || code === 127 ? ' ' : rawValue[i];
  }
  const collapsed = normalized.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return null;
  }
  return collapsed.slice(0, CSP_REPORT_MAX_FIELD_LENGTH);
};

const stripUriQueryAndHash = (value) => {
  const queryIndex = value.indexOf('?');
  const hashIndex = value.indexOf('#');
  let cutIndex = value.length;
  if (queryIndex !== -1 && queryIndex < cutIndex) {
    cutIndex = queryIndex;
  }
  if (hashIndex !== -1 && hashIndex < cutIndex) {
    cutIndex = hashIndex;
  }
  return value.slice(0, cutIndex).slice(0, CSP_REPORT_MAX_FIELD_LENGTH);
};

export const sanitizeCspUri = (rawValue) => {
  const clean = stripControlChars(rawValue);
  if (!clean) {
    return null;
  }
  if (/^https?:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      return `${parsed.origin}${parsed.pathname}`.slice(
        0,
        CSP_REPORT_MAX_FIELD_LENGTH,
      );
    } catch {
      return stripUriQueryAndHash(clean);
    }
  }
  return stripUriQueryAndHash(clean);
};

const pickFirstString = (obj, keys) => {
  for (const key of keys) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return obj[key];
    }
  }
  return null;
};

const REPORT_FIELD_SPECS = Object.freeze([
  [
    'violated-directive',
    ['violated-directive', 'violatedDirective'],
    stripControlChars,
  ],
  [
    'effective-directive',
    ['effective-directive', 'effectiveDirective'],
    stripControlChars,
  ],
  ['blocked-uri', ['blocked-uri', 'blockedURL'], sanitizeCspUri],
  ['document-uri', ['document-uri', 'documentURL'], sanitizeCspUri],
  ['disposition', ['disposition'], stripControlChars],
]);

const extractReportFields = (rawReport) => {
  if (!rawReport || typeof rawReport !== 'object' || Array.isArray(rawReport)) {
    return null;
  }

  const sanitized = {};
  for (const [targetKey, sourceKeys, sanitizeFn] of REPORT_FIELD_SPECS) {
    const cleanValue = sanitizeFn(pickFirstString(rawReport, sourceKeys));
    if (cleanValue) {
      sanitized[targetKey] = cleanValue;
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : null;
};

const unwrapReportingApiEntry = (entry) => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }
  if (
    entry.body &&
    typeof entry.body === 'object' &&
    !Array.isArray(entry.body)
  ) {
    return entry.body;
  }
  return entry;
};

export const sanitizeCspReports = (body) => {
  if (!body || typeof body !== 'object') {
    return [];
  }

  if (Array.isArray(body)) {
    return body
      .slice(0, CSP_REPORT_MAX_ITEMS)
      .map(unwrapReportingApiEntry)
      .map(extractReportFields)
      .filter(Boolean);
  }

  const candidate =
    body['csp-report'] && typeof body['csp-report'] === 'object'
      ? body['csp-report']
      : body;
  const extracted = extractReportFields(candidate);
  return extracted ? [extracted] : [];
};
