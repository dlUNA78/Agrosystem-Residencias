import { sanitizeCspReports } from '../config/csp.js';

export const handleCspReport = (req, res) => {
  const reports = sanitizeCspReports(req.body);
  for (const report of reports) {
    console.warn('[CSP-REPORT]', JSON.stringify(report));
  }
  return res.status(204).end();
};
