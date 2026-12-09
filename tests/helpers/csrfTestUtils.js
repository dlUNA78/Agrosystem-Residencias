export const CSRF_COOKIE_NAME = 'agrosystem.csrf';

export const extractCsrfTokenFromHtml = (html = '') => {
  const source = String(html || '');
  const match =
    source.match(
      /<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']*)["']/i,
    ) ||
    source.match(
      /<meta[^>]+content=["']([^"']*)["'][^>]+name=["']csrf-token["']/i,
    );
  return match ? match[1] : '';
};

export const extractCookieFromSetCookie = (
  setCookies,
  cookieName = CSRF_COOKIE_NAME,
) => {
  const list = Array.isArray(setCookies)
    ? setCookies
    : setCookies
      ? [setCookies]
      : [];
  const prefix = `${cookieName}=`;

  for (const raw of list) {
    const firstPart = String(raw || '')
      .split(';')[0]
      .trim();
    if (firstPart.startsWith(prefix)) {
      return firstPart.slice(prefix.length);
    }
  }
  return '';
};

export const fetchCsrfToken = async (agent, targetPath = '/auth/login') => {
  const res = await agent.get(targetPath);
  return {
    token: extractCsrfTokenFromHtml(res.text),
    res,
  };
};

export const withCsrfHeaders = (token, extraHeaders = {}) => ({
  ...(token ? { 'X-CSRF-Token': token } : {}),
  ...extraHeaders,
});

export const loginWithCsrf = async (agent, { email, password }) => {
  const { token } = await fetchCsrfToken(agent, '/auth/login');
  return agent
    .post('/auth/login')
    .set(withCsrfHeaders(token))
    .send({ email, password, _csrf: token });
};
