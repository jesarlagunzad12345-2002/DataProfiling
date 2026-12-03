const express = require('express');
const { requireAuthentication } = require('../middleware/auth');
const { createOperationLimiter } = require('../middleware/operationLimiter');
const { requireFileStorageSchema } = require('../middleware/fileStorage');
const profilingController = require('../controllers/profilingController');

const router = express.Router();
const profilingLimiter = createOperationLimiter(5);

function requireProfilingSchema(req, res, next) {
  if (req.app.locals.profilingSchemaReady === false) {
    return res.status(503).render('error', {
      title: 'Profiling database setup required',
      message: 'Apply database/schema.sql and database/phase9-anomaly-detection.sql in MySQL Workbench, then restart the app to enable Data Profiling.',
      statusCode: 503
    });
  }
  next();
}

router.get('/profiling', requireAuthentication, requireFileStorageSchema, requireProfilingSchema, profilingController.getProfilingPage);
router.post('/profiling', requireAuthentication, profilingLimiter, requireFileStorageSchema, requireProfilingSchema, profilingController.postProfiling);
router.get('/profiling/:runId', requireAuthentication, requireFileStorageSchema, requireProfilingSchema, profilingController.getProfileResults);
router.post('/profiling/:runId/duplicates/:groupId/review', requireAuthentication, profilingLimiter, requireFileStorageSchema, requireProfilingSchema, profilingController.postDuplicateReview);
router.post('/profiling/:runId/anomalies/:anomalyId/review', requireAuthentication, profilingLimiter, requireFileStorageSchema, requireProfilingSchema, profilingController.postAnomalyReview);

module.exports = router;
