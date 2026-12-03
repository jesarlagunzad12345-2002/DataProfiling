function requireFileStorageSchema(req, res, next) {
  if (req.app.locals.fileStorageSchemaReady === false) {
    return res.status(503).render('error', {
      title: 'Private file storage database setup required',
      message: 'Apply database/vercel-blob-private-storage.sql in MySQL Workbench, then restart the app before using workbook files.',
      statusCode: 503
    });
  }
  next();
}

module.exports = { requireFileStorageSchema };
