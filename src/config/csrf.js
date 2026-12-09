import path from 'path';
import { fileURLToPath } from 'url';
import { doubleCsrf } from 'csrf-csrf';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicLayout = path.join(__dirname, '../views/layouts/public');
const privateLayout = path.join(__dirname, '../views/layouts/private');

export const CSRF_COOKIE_NAME = 'agrosystem.csrf';
export const CSRF_COOKIE_PATH = '/';
export const CSRF_COOKIE_SAME_SITE = 'lax';
export const ANONYMOUS_CSRF_SESSION_ID = 'anonymous';
export const CSRF_EXCLUDED_POST_PATH = '/api/csp-report';
export const CSRF_ERROR_MESSAGE =
  'Token de seguridad CSRF inválido o expirado. Recarga la página e inténtalo de nuevo.';

export const resolveCsrfCookieSecure = (env = process.env) =>
  env.NODE_ENV === 'production' && env.COOKIE_SECURE !== 'false';

// Express 5 exige omitir maxAge y expires en clearCookie para no emitir advertencias.
export const buildCsrfClearCookieOptions = (env = process.env) => ({
  path: CSRF_COOKIE_PATH,
  httpOnly: true,
  sameSite: CSRF_COOKIE_SAME_SITE,
  secure: resolveCsrfCookieSecure(env),
});

// Con saveUninitialized=false los visitantes anónimos no reciben sid en GET;
// vincularlos a 'anonymous' preserva 0 filas anónimas en PostgreSQL y rota al autenticar.
export const resolveCsrfSessionIdentifier = (req) => {
  const isAuthenticatedSession = Boolean(
    req?.session &&
    (req.user || req.session?.passport?.user) &&
    typeof req.sessionID === 'string' &&
    req.sessionID.length > 0,
  );
  return isAuthenticatedSession ? req.sessionID : ANONYMOUS_CSRF_SESSION_ID;
};

export const getCsrfTokenFromRequest = (req) =>
  req?.headers?.['x-csrf-token'] || req?.body?._csrf || req?.query?._csrf;

export const isCsrfEnforced = (env = process.env) =>
  env.CSRF_ENFORCE === 'true';

export const shouldSkipCsrfProtection = (req, env = process.env) => {
  if (!isCsrfEnforced(env)) {
    return true;
  }
  return req?.method === 'POST' && req?.path === CSRF_EXCLUDED_POST_PATH;
};

const {
  invalidCsrfTokenError,
  generateCsrfToken,
  validateRequest,
  doubleCsrfProtection,
} = doubleCsrf({
  getSecret: () => process.env.CSRF_SECRET || process.env.SESSION_SECRET,
  cookieName: CSRF_COOKIE_NAME,
  cookieOptions: buildCsrfClearCookieOptions(),
  size: 64,
  ignoredMethods: ['GET', 'HEAD', 'OPTIONS'],
  getSessionIdentifier: resolveCsrfSessionIdentifier,
  getCsrfTokenFromRequest,
  skipCsrfProtection: (req) => shouldSkipCsrfProtection(req),
});

export { invalidCsrfTokenError, validateRequest as validateCsrfRequest };

export const csrfProtectionMiddleware = doubleCsrfProtection;

export const csrfTokenMiddleware = (req, res, next) => {
  if (req?.cookies && typeof res?.cookie === 'function') {
    const existingCookie = req.cookies[CSRF_COOKIE_NAME] || '';
    const token = generateCsrfToken(req, res);
    // No reemitir Set-Cookie cuando el cliente ya envió exactamente la cookie válida (1.A6)
    if (existingCookie && token === existingCookie) {
      stripCsrfCookieHeaders(res);
    }
    if (res.locals) {
      res.locals.csrfToken = token;
    }
  }
  next();
};

const stripCsrfCookieHeaders = (res) => {
  const existing = res?.getHeader?.('Set-Cookie');
  if (!existing || typeof res?.setHeader !== 'function') {
    return;
  }
  const list = Array.isArray(existing) ? existing : [existing];
  const prefix = `${CSRF_COOKIE_NAME}=`;
  const remaining = list.filter((entry) => !String(entry).startsWith(prefix));
  if (remaining.length > 0) {
    res.setHeader('Set-Cookie', remaining);
  } else if (typeof res?.removeHeader === 'function') {
    res.removeHeader('Set-Cookie');
  }
};

export const rotateCsrfToken = (req, res) => {
  if (!req?.cookies || typeof res?.cookie !== 'function') {
    return null;
  }
  stripCsrfCookieHeaders(res);
  const token = generateCsrfToken(req, res, { overwrite: true });
  if (res.locals) {
    res.locals.csrfToken = token;
  }
  return token;
};

export const clearCsrfCookie = (res) => {
  if (typeof res?.clearCookie !== 'function') {
    return;
  }
  stripCsrfCookieHeaders(res);
  res.clearCookie(CSRF_COOKIE_NAME, buildCsrfClearCookieOptions());
};

const isFetchHeader = (headers) =>
  String(headers['x-requested-with'] || '').toLowerCase() === 'fetch';

const acceptsJsonHeader = (headers) =>
  typeof headers.accept === 'string' &&
  headers.accept.includes('application/json');

const isJsonCsrfErrorRequest = (req) => {
  const headers = req && req.headers ? req.headers : {};
  const reqPath = req && typeof req.path === 'string' ? req.path : '';
  return Boolean(
    req?.xhr ||
    isFetchHeader(headers) ||
    acceptsJsonHeader(headers) ||
    reqPath.startsWith('/api/'),
  );
};

const isPrivateErrorArea = (req) => {
  const fullPath = `${req?.baseUrl || ''}${req?.path || ''}`;
  const origUrl = req?.originalUrl || '';
  const hasPrivatePrefix = (value) =>
    typeof value === 'string' &&
    (value.startsWith('/private') || value.startsWith('/dashboard'));
  return hasPrivatePrefix(fullPath) || hasPrivatePrefix(origUrl);
};

const resolveCsrfErrorLayout = (req) => {
  const user = req?.user || req?.session?.user;
  const hasPanelRole = user?.role === 'admin' || user?.role === 'inifap';
  return isPrivateErrorArea(req) && hasPanelRole ? privateLayout : publicLayout;
};

const ensureErrorViewCsrfToken = (req, res) => {
  if (!res.locals) {
    res.locals = {};
  }
  if (
    !res.locals.csrfToken &&
    req?.cookies &&
    typeof res.cookie === 'function'
  ) {
    res.locals.csrfToken = generateCsrfToken(req, res);
  }
  return res.locals.csrfToken || '';
};

const isCsrfMismatchError = (err) =>
  Boolean(
    err && (err === invalidCsrfTokenError || err.code === 'EBADCSRFTOKEN'),
  );

const renderCsrfForbiddenHtml = (req, res) => {
  const user = req.user || (req.session ? req.session.user : null);
  const role = user ? user.role : null;
  const canAccessPanel = role === 'admin' || role === 'inifap';
  return res.status(403).render('errors/403', {
    layout: resolveCsrfErrorLayout(req),
    pageTitle: 'Solicitud Inválida (403)',
    errorMessage: CSRF_ERROR_MESSAGE,
    requestedPath: req.originalUrl || req.path || '/',
    csrfToken: ensureErrorViewCsrfToken(req, res),
    canAccessPanel,
  });
};

export const csrfErrorHandler = (err, req, res, next) => {
  if (!isCsrfMismatchError(err)) {
    return next(err);
  }
  if (isJsonCsrfErrorRequest(req)) {
    return res.status(403).json({
      ok: false,
      error: CSRF_ERROR_MESSAGE,
    });
  }
  if (typeof res.render === 'function') {
    return renderCsrfForbiddenHtml(req, res);
  }
  return res.status(403).send(CSRF_ERROR_MESSAGE);
};
