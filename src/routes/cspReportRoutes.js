import express, { Router } from 'express';
import {
  CSP_REPORT_CONTENT_TYPES,
  CSP_REPORT_ENDPOINT,
  CSP_REPORT_MAX_BYTES,
} from '../config/csp.js';
import { handleCspReport } from '../controllers/cspReportController.js';
import { cspReportLimiter } from '../middlewares/rateLimiter.js';

const router = Router();

const cspReportJsonParser = express.json({
  type: CSP_REPORT_CONTENT_TYPES,
  limit: CSP_REPORT_MAX_BYTES,
});

const cspReportParserErrorHandler = (err, _req, res, next) => {
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({ error: 'Payload Too Large' });
  }
  if (err?.type === 'entity.parse.failed' || err?.status === 400) {
    return res.status(400).json({ error: 'Invalid CSP report payload' });
  }
  return next(err);
};

router.post(
  CSP_REPORT_ENDPOINT,
  cspReportLimiter,
  cspReportJsonParser,
  handleCspReport,
  cspReportParserErrorHandler,
);

export default router;
