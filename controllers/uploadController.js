const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pool } = require('../config/database');
const uploadModel = require('../models/uploadModel');
const { getWorkbookSummary, getWorksheetPreview, WorkbookValidationError } = require('../services/excelService');
const storagePaths = require('../config/storagePaths');
const columnMappingModel = require('../models/columnMappingModel');
const {
  getHeaderSignature,
  getSavedMapping,
  buildMappingReview,
  parseSubmittedMapping,
  getMissingRequiredFields,
  STANDARD_FIELDS
} = require('../services/columnMappingService');
const excelStreamService = require('../services/excelStreamService');
const fileStorageService = require('../services/fileStorageService');

const uploadsDirectory = storagePaths.uploads;
const PAGE_SIZE = 10;
const UPLOAD_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPLOAD_IDEMPOTENCY_MIGRATION_MESSAGE = 'Apply database/upload-submission-idempotency.sql and restart the app before uploading workbooks.';

function setNotice(req, message) {
  req.session.notice = message;
}

async function getUploads(req, res, options = {}) {
  const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
  const parsedPage = Number(req.query.page);
  const page = Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const uploadIdempotencyReady = !req.app || req.app.locals.uploadIdempotencyReady !== false;
  const result = await uploadModel.listUploadsForUser(req.session.user.id, {
    page,
    pageSize: PAGE_SIZE,
    search
  });
  const pageCount = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
  const fileStorageSchemaReady = !req.app || req.app.locals.fileStorageSchemaReady !== false;
  const fileStorageConfigurationError = req.app && req.app.locals.fileStorageConfigurationError;
  res.render('uploads', {
    title: 'Excel Upload',
    activePage: 'uploads',
    uploads: result.uploads,
    page: Math.min(page, pageCount),
    pageCount,
    search,
    uploadToken: crypto.randomUUID(),
    uploadIdempotencyReady,
    fileStorageSchemaReady,
    fileStorageConfigurationError,
    errorMessage: options.errorMessage
      || (!fileStorageSchemaReady
        ? 'Apply database/vercel-blob-private-storage.sql and restart the app before uploading or previewing workbooks.'
        : fileStorageConfigurationError
          || (uploadIdempotencyReady ? null : UPLOAD_IDEMPOTENCY_MIGRATION_MESSAGE)),
    successMessage: options.successMessage || null
  });
}

async function removeRejectedUpload(filePath) {
  try {
    await fs.unlink(filePath);
  } catch (cleanupError) {
    if (cleanupError.code !== 'ENOENT') {
      console.error('Failed to remove rejected upload:', cleanupError.message);
    }
  }
}

async function redirectIfAlreadyUploaded(req, res, next) {
  const submissionToken = req.query && req.query.uploadToken;
  if (typeof submissionToken !== 'string' || !UPLOAD_TOKEN_PATTERN.test(submissionToken)) {
    return next();
  }

  try {
    const existingUploadId = await uploadModel.getUploadIdBySubmissionToken(
      req.session.user.id,
      submissionToken
    );
    if (!existingUploadId) return next();
    req.resume();
    return res.redirect('/uploads');
  } catch (error) {
    return next(error);
  }
}

async function postUpload(req, res, next) {
  if (!req.file) {
    return getUploads(req, res, { errorMessage: 'Choose a workbook to upload.' });
  }
  const submissionToken = req.body && req.body.uploadToken;
  if (typeof submissionToken !== 'string' || !UPLOAD_TOKEN_PATTERN.test(submissionToken)) {
    await removeRejectedUpload(req.file.path);
    return getUploads(req, res, {
      errorMessage: 'This upload form has expired. Reload the page and choose the workbook again.'
    });
  }

  let connection;
  let uploadedBlobPath = null;
  let preserveLocalFile = true;
  try {
    const extension = path.extname(req.file.originalname).toLowerCase();
    const worksheets = await getWorkbookSummary(req.file.path);
    const originalName = path.basename(req.file.originalname.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255);
    const storageProvider = fileStorageService.getWriteProvider();
    const storageMetadata = storageProvider === 'vercel_blob'
      ? await fileStorageService.uploadPrivateFile(
        req.file.path,
        `uploads/${req.file.filename}`,
        fileStorageService.contentTypeFor(req.file.filename)
      )
      : {
        storageProvider: 'local',
        blobPathname: null,
        contentType: fileStorageService.contentTypeFor(req.file.filename)
      };
    if (storageProvider === 'vercel_blob') {
      uploadedBlobPath = storageMetadata.blobPathname;
      preserveLocalFile = false;
    }
    connection = await pool.getConnection();
    await connection.beginTransaction();
    await uploadModel.createUpload(connection, {
      userId: req.session.user.id,
      originalName: originalName || `workbook${extension}`,
      storedName: req.file.filename,
      extension: extension.slice(1),
      size: req.file.size,
      storageProvider: storageMetadata.storageProvider,
      blobPathname: storageMetadata.blobPathname,
      contentType: storageMetadata.contentType,
      worksheets,
      submissionToken
    });
    await connection.commit();
    setNotice(req, `${originalName || 'Workbook'} was uploaded and is ready to preview.`);
    res.redirect('/uploads');
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Upload transaction rollback failed:', rollbackError.code || rollbackError.message);
      }
    }
    await removeRejectedUpload(req.file.path);
    if (uploadedBlobPath) {
      try {
        await fileStorageService.deletePrivateBlob(uploadedBlobPath);
      } catch (cleanupError) {
        console.error('Unable to remove an unregistered private workbook:', cleanupError.code || cleanupError.message);
      }
    }
    if (error.code === 'ER_DUP_ENTRY') {
      try {
        const existingUploadId = await uploadModel.getUploadIdBySubmissionToken(
          req.session.user.id,
          submissionToken
        );
        if (existingUploadId) {
          setNotice(req, 'This upload was already received. No duplicate workbook was created.');
          return res.redirect('/uploads');
        }
      } catch (lookupError) {
        return next(lookupError);
      }
    }
    if (error instanceof fileStorageService.FileStorageConfigurationError) {
      return getUploads(req, res, { errorMessage: error.message });
    }
    if (error instanceof WorkbookValidationError) {
      return getUploads(req, res, { errorMessage: error.message });
    }
    next(error);
  } finally {
    if (connection) connection.release();
    if (!preserveLocalFile) await removeRejectedUpload(req.file.path);
  }
}

async function getUploadPreview(req, res, next, options = {}) {
  const uploadId = Number(req.params.uploadId);
  const worksheetIndex = Number(req.params.worksheetIndex);
  if (!Number.isSafeInteger(uploadId) || uploadId < 1 || !Number.isInteger(worksheetIndex) || worksheetIndex < 0) {
    return res.status(404).render('error', {
      title: 'Workbook not found',
      message: 'This workbook or worksheet is not available in your account.',
      statusCode: 404
    });
  }

  try {
    const upload = await uploadModel.getUploadForUser(req.session.user.id, uploadId);
    if (!upload) {
      return res.status(404).render('error', {
        title: 'Workbook not found',
        message: 'This workbook or worksheet is not available in your account.',
        statusCode: 404
      });
    }
    const worksheet = upload.worksheets.find((item) => item.worksheet_index === worksheetIndex);
    if (!worksheet) {
      return res.status(404).render('error', {
        title: 'Worksheet not found',
        message: 'This worksheet is not available in your account.',
        statusCode: 404
      });
    }

    const storedFile = await fileStorageService.materializeStoredFile(upload, {
      localDirectory: uploadsDirectory,
      localName: upload.stored_name
    });
    try {
      const preview = await getWorksheetPreview(storedFile.filePath, worksheetIndex);
      const mappingData = await excelStreamService.getWorksheetMappingData(
        storedFile.filePath,
        worksheetIndex,
        Number(worksheet.columnCount)
      );
      const mappingSchemaReady = req.app.locals.mappingSchemaReady !== false;
      const savedConfigs = mappingSchemaReady
        ? await columnMappingModel.listRecentMappingsForUser(req.session.user.id)
        : [];
      const savedMapping = options.mappingOverride
        ? options.mappingOverride
        : getSavedMapping(mappingData.headers, savedConfigs);
      const mappingReview = buildMappingReview(
        mappingData.headers,
        mappingData.samplesByColumn,
        savedMapping,
        !options.mappingOverride && Boolean(savedMapping)
      );
      res.render('upload-preview', {
        title: upload.original_name,
        activePage: 'uploads',
        upload,
        worksheet,
        preview,
        mappingReview,
        mappingSchemaReady,
        standardFields: STANDARD_FIELDS,
        mappingErrorMessage: options.errorMessage || null
      });
    } finally {
      await storedFile.cleanup();
    }
  } catch (error) {
    next(error);
  }
}

async function postSaveColumnMapping(req, res, next) {
  const uploadId = Number(req.params.uploadId);
  const worksheetIndex = Number(req.params.worksheetIndex);
  if (!Number.isSafeInteger(uploadId) || uploadId < 1
    || !Number.isInteger(worksheetIndex) || worksheetIndex < 0) {
    return res.status(404).render('error', {
      title: 'Workbook not found',
      message: 'This workbook or worksheet is not available in your account.',
      statusCode: 404
    });
  }
  if (req.app.locals.mappingSchemaReady === false) {
    return getUploadPreview(req, res, next, {
      errorMessage: 'Apply database/phase10-smart-column-mapping.sql and restart the app before saving mappings.'
    });
  }

  try {
    const upload = await uploadModel.getUploadForUser(req.session.user.id, uploadId);
    const worksheet = upload && upload.worksheets.find((item) => item.worksheet_index === worksheetIndex);
    if (!upload || !worksheet) {
      return res.status(404).render('error', {
        title: 'Workbook not found',
        message: 'This workbook or worksheet is not available in your account.',
        statusCode: 404
      });
    }

    const storedFile = await fileStorageService.materializeStoredFile(upload, {
      localDirectory: uploadsDirectory,
      localName: upload.stored_name
    });
    let mappingData;
    try {
      mappingData = await excelStreamService.getWorksheetMappingData(
        storedFile.filePath,
        worksheetIndex,
        Number(worksheet.columnCount)
      );
    } finally {
      await storedFile.cleanup();
    }
    let mappings;
    try {
      mappings = parseSubmittedMapping(req.body.mappingJson, mappingData.headers.length);
    } catch (error) {
      return getUploadPreview(req, res, next, {
        errorMessage: error.message,
        mappingOverride: Array.isArray(req.body.mappingJson) ? [] : parseMappingForPreview(req.body.mappingJson, mappingData.headers.length)
      });
    }

    const missingRequiredFields = getMissingRequiredFields(mappings);
    if (missingRequiredFields.length && req.body.confirmPartialMapping !== 'on') {
      return getUploadPreview(req, res, next, {
        errorMessage: 'Confirm that you reviewed the missing required fields before saving this partial mapping.',
        mappingOverride: mappings
      });
    }

    await columnMappingModel.saveApprovedMapping({
      userId: req.session.user.id,
      headerSignature: getHeaderSignature(mappingData.headers),
      sourceHeaders: mappingData.headers,
      mappings
    });
    req.session.notice = missingRequiredFields.length
      ? `Mapping saved. ${missingRequiredFields.length} required Standard Data Format fields remain unmapped; their export columns will be blank.`
      : 'Column mapping saved and approved for reuse.';
    return res.redirect(303, `/profiling?source=${uploadId}:${worksheetIndex}`);
  } catch (error) {
    return next(error);
  }
}

function parseMappingForPreview(value, columnCount) {
  if (typeof value !== 'string' || value.length > 500000) return null;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length !== columnCount) return null;
    return parsed.map((field) => STANDARD_FIELDS.includes(field) ? field : '');
  } catch {
    return null;
  }
}

module.exports = {
  getUploads,
  redirectIfAlreadyUploaded,
  postUpload,
  getUploadPreview,
  postSaveColumnMapping
};