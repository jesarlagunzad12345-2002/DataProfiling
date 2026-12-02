const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const test = require('node:test');
const { pool } = require('../config/database');
const uploadController = require('../controllers/uploadController');
const uploadModel = require('../models/uploadModel');
const columnMappingModel = require('../models/columnMappingModel');
const excelStreamService = require('../services/excelStreamService');
const { isAllowedWorkbookType } = require('../middleware/upload');

test('only accepts workbook extensions paired with their expected Excel MIME type', () => {
  assert.equal(isAllowedWorkbookType({
    originalname: 'customers.xlsx',
    mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  }), true);
  assert.equal(isAllowedWorkbookType({
    originalname: 'legacy.xls',
    mimetype: 'application/vnd.ms-excel'
  }), true);
  assert.equal(isAllowedWorkbookType({
    originalname: 'customers.xlsx',
    mimetype: 'text/html'
  }), false);
  assert.equal(isAllowedWorkbookType({
    originalname: 'payload.exe',
    mimetype: 'application/vnd.ms-excel'
  }), false);
});

test('a repeated upload submission token does not create another upload record', async (t) => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'upload-idempotency-test-'));
  t.after(() => fs.rm(tempDirectory, { recursive: true, force: true }));
  const filePath = path.join(tempDirectory, 'duplicate.xlsx');
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Customers').addRow(['Company']);
  await workbook.xlsx.writeFile(filePath);
  const fileStats = await fs.stat(filePath);
  const submissionToken = '123e4567-e89b-42d3-a456-426614174000';
  const duplicateError = Object.assign(new Error('Duplicate upload token'), { code: 'ER_DUP_ENTRY' });
  let insertedParameters;
  let rollbackCount = 0;
  let redirectPath;
  const connection = {
    async beginTransaction() {},
    async execute(sql, parameters) {
      assert.match(sql, /INSERT INTO uploads/);
      insertedParameters = parameters;
      throw duplicateError;
    },
    async rollback() { rollbackCount += 1; },
    release() {}
  };
  t.mock.method(pool, 'getConnection', async () => connection);
  t.mock.method(pool, 'execute', async (sql, parameters) => {
    assert.match(sql, /submission_token/);
    assert.deepEqual(parameters, [7, submissionToken]);
    return [[{ id: 42 }], []];
  });

  const req = {
    file: {
      path: filePath,
      originalname: 'duplicate.xlsx',
      filename: 'temporary-upload.xlsx',
      size: fileStats.size
    },
    body: { uploadToken: submissionToken },
    session: { user: { id: 7 } }
  };
  const res = {
    redirect(location) { redirectPath = location; }
  };
  await uploadController.postUpload(req, res, (error) => {
    if (error) throw error;
  });

  assert.equal(insertedParameters[5], submissionToken);
  assert.equal(rollbackCount, 1);
  assert.equal(redirectPath, '/uploads');
  assert.match(req.session.notice, /already received/);
  await assert.rejects(fs.access(filePath), { code: 'ENOENT' });
});

test('a previously saved submission redirects before it can hit the upload rate limit', async (t) => {
  const submissionToken = '123e4567-e89b-42d3-a456-426614174000';
  let redirectPath;
  let resumed = false;
  t.mock.method(pool, 'execute', async (sql, parameters) => {
    assert.match(sql, /submission_token/);
    assert.deepEqual(parameters, [7, submissionToken]);
    return [[{ id: 42 }], []];
  });

  await uploadController.redirectIfAlreadyUploaded({
    query: { uploadToken: submissionToken },
    session: { user: { id: 7 } },
    resume() { resumed = true; }
  }, {
    redirect(location) { redirectPath = location; }
  }, (error) => {
    if (error) throw error;
    assert.fail('A saved submission should not continue to the rate limiter.');
  });

  assert.equal(redirectPath, '/uploads');
  assert.equal(resumed, true);
});

test('saving a worksheet mapping persists the selected fields and continues to profiling', async (t) => {
  const savedMapping = {};
  t.mock.method(uploadModel, 'getUploadForUser', async (userId, uploadId) => {
    assert.equal(userId, 7);
    assert.equal(uploadId, 42);
    return {
      id: uploadId,
      stored_name: '11111111-1111-4111-8111-111111111111.xlsx',
      worksheets: [{ worksheet_index: 1, columnCount: 2 }]
    };
  });
  t.mock.method(excelStreamService, 'getWorksheetMappingData', async (_filePath, worksheetIndex, columnCount) => {
    assert.equal(worksheetIndex, 1);
    assert.equal(columnCount, 2);
    return { headers: ['Email', 'Phone'] };
  });
  t.mock.method(columnMappingModel, 'saveApprovedMapping', async (mapping) => {
    Object.assign(savedMapping, mapping);
  });

  const req = {
    app: { locals: { mappingSchemaReady: true } },
    params: { uploadId: '42', worksheetIndex: '1' },
    session: { user: { id: 7 } },
    body: {
      mappingJson: JSON.stringify(['EMAIL', 'PHONE']),
      confirmPartialMapping: 'on'
    }
  };
  const res = {
    redirectStatus: null,
    redirectPath: null,
    redirect(status, location) {
      this.redirectStatus = status;
      this.redirectPath = location;
    }
  };

  await uploadController.postSaveColumnMapping(req, res, (error) => {
    if (error) throw error;
  });

  assert.equal(savedMapping.userId, 7);
  assert.deepEqual(savedMapping.sourceHeaders, ['Email', 'Phone']);
  assert.deepEqual(savedMapping.mappings, ['EMAIL', 'PHONE']);
  assert.match(savedMapping.headerSignature, /^[a-f0-9]{64}$/);
  assert.equal(res.redirectStatus, 303);
  assert.equal(res.redirectPath, '/profiling?source=42:1');
  assert.match(req.session.notice, /Mapping saved/);
});