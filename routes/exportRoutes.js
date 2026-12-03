const express = require('express');
const { requireAuthentication } = require('../middleware/auth');
const { createOperationLimiter } = require('../middleware/operationLimiter');
const { requireFileStorageSchema } = require('../middleware/fileStorage');
const exportController = require('../controllers/exportController');

const router = express.Router();
const exportLimiter = createOperationLimiter(5);

function requireExportSchema(req, res, next) {
  if (req.app.locals.exportSchemaReady === false) {
    return res.status(503).render('error', {
      title: 'Excel Export database setup required',
      message: 'Apply the current database/schema.sql in MySQL Workbench, then restart the app to enable exports.',
      statusCode: 503
    });
  }
  next();
}

router.get('/exports', requireAuthentication, requireFileStorageSchema, requireExportSchema, exportController.getExports);
router.post('/exports', requireAuthentication, requireFileStorageSchema, exportLimiter, requireExportSchema, exportController.postExport);
router.get('/exports/:exportId', requireAuthentication, requireFileStorageSchema, requireExportSchema, exportController.getExportDetails);
router.get('/exports/:exportId/download', requireAuthentication, requireFileStorageSchema, requireExportSchema, exportController.getExportDownload);

module.exports = router;
