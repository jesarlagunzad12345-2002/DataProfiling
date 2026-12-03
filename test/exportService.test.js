const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const ExcelJS = require('exceljs');
const legacyXlsx = require('@e965/xlsx');
const fileStorageService = require('../services/fileStorageService');
const exportController = require('../controllers/exportController');
const exportModel = require('../models/exportModel');
const {
  normalizeExportOptions,
  createFilename,
  applyXlsxExportOptions,
  applyLegacyExportOptions,
  writeStandardDataFormatExport,
  createExportForUser,
  getExportFilePath,
  cleanupExpiredExports,
  EXPORT_RETENTION_HOURS
} = require('../services/exportService');
const { STANDARD_FIELDS, getHeaderSignature } = require('../services/columnMappingService');

const sampleUpload = {
  file_extension: 'xlsx',
  original_name: 'Quarterly report.xlsx',
  worksheets: [
    { worksheet_index: 0, name: 'Customers', rowCount: 4, columnCount: 3 },
    { worksheet_index: 1, name: 'Archive', rowCount: 2, columnCount: 2 }
  ]
};

test('validates worksheet and column export selections', () => {
  const config = normalizeExportOptions({
    exportType: 'cleaned',
    recordFilter: 'incomplete',
    worksheetIndexes: ['0'],
    columns: ['0:0', '0:2']
  }, sampleUpload);

  assert.equal(config.recordFilter, 'incomplete');
  assert.deepEqual(config.selectedSheets, [{
    worksheetIndex: 0,
    columnCount: 3,
    columns: [0, 2],
    allColumns: false
  }]);

  assert.throws(() => normalizeExportOptions({
    exportType: 'complete',
    worksheetIndexes: ['9'],
    columns: ['9:0']
  }, sampleUpload), /invalid worksheet/);
  assert.throws(() => normalizeExportOptions({
    exportType: 'cleaned',
    worksheetIndexes: ['0'],
    columns: ['0:8']
  }, sampleUpload), /invalid column/);
  assert.throws(() => normalizeExportOptions({
    exportType: 'complete',
    worksheetIndexes: ['0'],
    columns: []
  }, sampleUpload), /at least one column/);

  const standard = normalizeExportOptions({
    exportType: 'standard',
    worksheetIndexes: ['1']
  }, sampleUpload);
  assert.deepEqual(standard.selectedSheets, [{
    worksheetIndex: 1,
    columnCount: 2,
    columns: [],
    allColumns: true
  }]);
  assert.throws(() => normalizeExportOptions({
    exportType: 'standard',
    worksheetIndexes: []
  }, sampleUpload), /at least one worksheet/);
});

test('original export selection always includes every worksheet and column', () => {
  const config = normalizeExportOptions({ exportType: 'original' }, sampleUpload);
  assert.deepEqual(config.selectedSheets.map((sheet) => sheet.worksheetIndex), [0, 1]);
  assert.deepEqual(config.selectedSheets.map((sheet) => sheet.columns), [[0, 1, 2], [0, 1]]);
});

test('creates safe descriptive filenames with a stable timestamp', () => {
  const filename = createFilename(
    '../../Customer Data.xlsx',
    'cleaned',
    '.xlsx',
    new Date('2026-11-21T11:01:02.000Z')
  );
  assert.equal(filename, 'Customer-Data-cleaned-20261121T110102Z.xlsx');
  assert.doesNotMatch(filename, /[\\/]/);
  assert.match(createFilename('customers.xlsx', 'standard', '.xlsx'), /standard-data-format/);
});

test('writes standardized fields in the exact configured order without changing source values', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clearsheet-standard-export-'));
  try {
    const sourcePath = path.join(directory, 'source.xlsx');
    const outputPath = path.join(directory, 'standard.xlsx');
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Customers');
    sheet.addRow(['First Name', 'Email Address', 'Unmapped']);
    sheet.addRow(['Ada', 'ada@example.com', 'source value']);
    await workbook.xlsx.writeFile(sourcePath);

    const recordCount = await writeStandardDataFormatExport(sourcePath, outputPath, [{
      name: 'Customers',
      worksheetIndex: 0,
      headerRowNumber: 1,
      mappings: ['FIRSTNAME', 'EMAIL', '']
    }]);
    const result = new ExcelJS.Workbook();
    await result.xlsx.readFile(outputPath);
    const output = result.worksheets[0];
    assert.deepEqual(output.getRow(1).values.slice(1), STANDARD_FIELDS);
    assert.equal(output.getCell(2, STANDARD_FIELDS.indexOf('FIRSTNAME') + 1).value, 'Ada');
    assert.equal(output.getCell(2, STANDARD_FIELDS.indexOf('EMAIL') + 1).value, 'ada@example.com');
    assert.equal(output.getCell(2, STANDARD_FIELDS.indexOf('PHONE') + 1).value, null);
    assert.equal(recordCount, 1);

    const source = new ExcelJS.Workbook();
    await source.xlsx.readFile(sourcePath);
    assert.equal(source.worksheets[0].getCell('A2').value, 'Ada');
    assert.equal(source.worksheets[0].getCell('C2').value, 'source value');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('projects legacy .xls values into the Standard Data Format workbook', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clearsheet-standard-xls-'));
  try {
    const sourcePath = path.join(directory, 'source.xls');
    const outputPath = path.join(directory, 'standard.xlsx');
    const sourceSheet = legacyXlsx.utils.aoa_to_sheet([
      ['Company Name', 'Postal Code'],
      ['Example Ltd', '90210']
    ]);
    const sourceWorkbook = legacyXlsx.utils.book_new();
    legacyXlsx.utils.book_append_sheet(sourceWorkbook, sourceSheet, 'Companies');
    legacyXlsx.writeFile(sourceWorkbook, sourcePath, { bookType: 'xls' });

    const recordCount = await writeStandardDataFormatExport(sourcePath, outputPath, [{
      name: 'Companies',
      worksheetIndex: 0,
      headerRowNumber: 1,
      mappings: ['COMPANY', 'ZIPCODE']
    }]);
    const result = new ExcelJS.Workbook();
    await result.xlsx.readFile(outputPath);
    const sheet = result.worksheets[0];
    assert.equal(sheet.getCell(2, STANDARD_FIELDS.indexOf('COMPANY') + 1).value, 'Example Ltd');
    assert.equal(sheet.getCell(2, STANDARD_FIELDS.indexOf('ZIPCODE') + 1).value, '90210');
    assert.equal(recordCount, 1);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('filters xlsx rows, worksheets, and columns while preserving retained cell styles', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Customers');
  sheet.columns = [{ width: 24 }, { width: 18 }, { width: 14 }];
  sheet.addRow(['Name', 'Unused', 'Amount']);
  sheet.addRow(['Ada', 'x', 1234.5]);
  sheet.addRow(['Missing', '', 20]);
  sheet.addRow(['Footer', '', 'kept']);
  sheet.getCell('A1').font = { bold: true };
  sheet.getCell('C2').numFmt = '$#,##0.00';
  workbook.addWorksheet('Archive').addRow(['Not included']);

  const profiles = new Map([[0, {
    filterRows: true,
    profiledRows: new Set([2, 3]),
    includedRows: new Set([2])
  }]]);
  applyXlsxExportOptions(workbook, {
    selectedSheets: [{
      worksheetIndex: 0,
      columnCount: 3,
      columns: [0, 2]
    }]
  }, profiles);

  const output = workbook.worksheets[0];
  assert.equal(workbook.worksheets.length, 1);
  assert.equal(output.name, 'Customers');
  assert.deepEqual(output.getRow(1).values.slice(1), ['Name', 'Amount']);
  assert.deepEqual(output.getRow(2).values.slice(1), ['Ada', 1234.5]);
  assert.deepEqual(output.getRow(3).values.slice(1), ['Footer', 'kept']);
  assert.equal(output.getCell('A1').font.bold, true);
  assert.equal(output.getCell('B2').numFmt, '$#,##0.00');
  assert.equal(output.getColumn(1).width, 24);
  assert.equal(output.getColumn(2).width, 14);
});

test('converts filtered legacy xls sheets into a readable xlsx without changing source', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clearsheet-export-test-'));
  try {
    const sourcePath = path.join(directory, 'source.xls');
    const outputPath = path.join(directory, 'filtered.xlsx');
    const sourceSheet = legacyXlsx.utils.aoa_to_sheet([
      ['Name', 'Unused', 'Amount'],
      ['Ada', 'x', 12],
      ['Missing', '', 20]
    ]);
    const sourceWorkbook = legacyXlsx.utils.book_new();
    legacyXlsx.utils.book_append_sheet(sourceWorkbook, sourceSheet, 'Customers');
    legacyXlsx.writeFile(sourceWorkbook, sourcePath, { bookType: 'xls' });

    const legacyWorkbook = legacyXlsx.readFile(sourcePath, { cellDates: true, cellStyles: true });
    const profiles = new Map([[0, {
      filterRows: true,
      profiledRows: new Set([2, 3]),
      includedRows: new Set([2])
    }]]);
    applyLegacyExportOptions(legacyWorkbook, {
      selectedSheets: [{
        worksheetIndex: 0,
        columnCount: 3,
        columns: [0, 2]
      }]
    }, profiles);
    legacyXlsx.writeFile(legacyWorkbook, outputPath, { bookType: 'xlsx' });

    const result = new ExcelJS.Workbook();
    await result.xlsx.readFile(outputPath);
    assert.equal(result.worksheets[0].name, 'Customers');
    assert.deepEqual(result.worksheets[0].getRow(1).values.slice(1), ['Name', 'Amount']);
    assert.deepEqual(result.worksheets[0].getRow(2).values.slice(1), ['Ada', 12]);
    assert.equal(result.worksheets[0].getRow(3).getCell(1).value, null);

    const original = legacyXlsx.readFile(sourcePath);
    assert.equal(legacyXlsx.utils.sheet_to_json(original.Sheets.Customers, { header: 1 })[2][0], 'Missing');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('creates original, complete, incomplete, and approved-only exports with summaries', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clearsheet-export-flow-'));
  const uploadDirectory = path.join(directory, 'uploads');
  const workingDirectory = path.join(directory, 'working-copies');
  const exportDirectory = path.join(directory, 'exports');
  await Promise.all([
    fs.mkdir(uploadDirectory),
    fs.mkdir(workingDirectory),
    fs.mkdir(exportDirectory)
  ]);
  try {
    const storedName = '11111111-1111-4111-8111-111111111111.xlsx';
    const workingName = `${crypto.randomUUID()}.xlsx`;
    const uploadPath = path.join(uploadDirectory, storedName);
    const workingPath = path.join(workingDirectory, workingName);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Customers');
    sheet.addRow(['Name', 'Email']);
    sheet.addRow(['Complete', 'ada@example.com']);
    sheet.addRow(['Incomplete', '']);
    workbook.addWorksheet('Archive').addRow(['Not exported']);
    await workbook.xlsx.writeFile(uploadPath);

    const approvedWorkbook = new ExcelJS.Workbook();
    const approvedSheet = approvedWorkbook.addWorksheet('Customers');
    approvedSheet.addRow(['Name', 'Email']);
    approvedSheet.addRow(['Approved name', 'ada@example.com']);
    approvedSheet.addRow(['Incomplete', '']);
    approvedWorkbook.addWorksheet('Archive').addRow(['Not exported']);
    await approvedWorkbook.xlsx.writeFile(workingPath);

    const upload = {
      id: 8,
      original_name: 'Quarterly report.xlsx',
      stored_name: storedName,
      file_extension: 'xlsx',
      worksheets: [
        { worksheet_index: 0, name: 'Customers', rowCount: 3, columnCount: 2 },
        { worksheet_index: 1, name: 'Archive', rowCount: 1, columnCount: 1 }
      ]
    };
    const savedExports = new Map();
    let nextExportId = 1;
    const repositories = {
      upload: {
        async getUploadForUser() { return upload; }
      },
      manipulation: {
        async getJobForUpload() { return { working_name: workingName }; }
      },
      export: {
        async getLatestCompletedRuns(_userId, _uploadId, worksheetIndexes) {
          return worksheetIndexes.includes(0)
            ? [{
              id: 15,
              worksheet_index: 0,
              total_records: 2,
              complete_records: 1,
              incomplete_records: 1
            }]
            : [];
        },
        async listProfileRowsAfter(_runId, lastId) {
          return [
            { id: 1, excel_row_number: 2, missing_count: 0 },
            { id: 2, excel_row_number: 3, missing_count: 1 }
          ].filter((row) => row.id > lastId);
        },
        async getDecisionCounts() { return { approved: 1, rejected: 2 }; },
        async createExport(record) {
          const id = nextExportId++;
          savedExports.set(id, {
            id,
            upload_id: record.uploadId,
            export_type: record.exportType,
            record_filter: record.recordFilter,
            stored_name: record.storedName,
            filename: record.filename,
            record_count: record.recordCount,
            complete_count: record.completeCount,
            incomplete_count: record.incompleteCount,
            approved_change_count: record.approvedChangeCount,
            rejected_change_count: record.rejectedChangeCount,
            worksheet_count: record.worksheetCount,
            column_count: record.columnCount,
            expires_at: record.expiresAt,
            original_name: upload.original_name
          });

          return id;
        },
        async getExportForUser(_userId, id) { return savedExports.get(id); }
      },
      mapping: {
        async getApprovedMappingForUser(_userId, signature) {
          assert.equal(signature, getHeaderSignature(['Name', 'Email']));
          return { mappings_json: JSON.stringify(['FIRSTNAME', 'EMAIL']) };
        }
      }
    };
    const options = {
      profilingReady: true,
      reviewReady: true,
      manipulationReady: true,
      standardExportReady: true,
      now: new Date('2026-11-21T11:01:02.000Z'),
      repositories,
      directories: {
        uploads: uploadDirectory,
        working: workingDirectory,
        exports: exportDirectory
      }
    };
    const selectCustomerColumns = {
      uploadId: '8',
      worksheetIndexes: ['0'],
      columns: ['0:0', '0:1']
    };

    const originalExport = await createExportForUser(3, {
      uploadId: '8',
      exportType: 'original'
    }, options);
    const originalBytes = await fs.readFile(uploadPath);
    const downloadedOriginal = await fs.readFile(getExportFilePath(originalExport.stored_name, exportDirectory));
    assert.deepEqual(downloadedOriginal, originalBytes);
    assert.equal(originalExport.export_type, 'original');

    const completeExport = await createExportForUser(3, {
      ...selectCustomerColumns,
      exportType: 'complete'
    }, options);
    const completeWorkbook = new ExcelJS.Workbook();
    await completeWorkbook.xlsx.readFile(getExportFilePath(completeExport.stored_name, exportDirectory));
    assert.equal(completeWorkbook.worksheets.length, 1);
    assert.deepEqual(completeWorkbook.worksheets[0].getRow(2).values.slice(1), ['Complete', 'ada@example.com']);
    assert.equal(completeWorkbook.worksheets[0].getRow(3).getCell(1).value, null);
    assert.equal(Number(completeExport.record_count), 1);
    assert.equal(Number(completeExport.complete_count), 1);
    assert.equal(Number(completeExport.incomplete_count), 1);

    const incompleteExport = await createExportForUser(3, {
      ...selectCustomerColumns,
      exportType: 'incomplete'
    }, options);
    const incompleteWorkbook = new ExcelJS.Workbook();
    await incompleteWorkbook.xlsx.readFile(getExportFilePath(incompleteExport.stored_name, exportDirectory));
    assert.deepEqual(incompleteWorkbook.worksheets[0].getRow(2).values.slice(1), ['Incomplete', '']);
    assert.equal(Number(incompleteExport.record_count), 1);

    const cleanedExport = await createExportForUser(3, {
      ...selectCustomerColumns,
      exportType: 'cleaned',
      recordFilter: 'all'
    }, options);
    const cleanedWorkbook = new ExcelJS.Workbook();
    await cleanedWorkbook.xlsx.readFile(getExportFilePath(cleanedExport.stored_name, exportDirectory));
    assert.equal(cleanedWorkbook.worksheets[0].getCell('A2').value, 'Approved name');
    assert.equal(cleanedWorkbook.worksheets[0].getCell('B2').value, 'ada@example.com');
    assert.equal(Number(cleanedExport.approved_change_count), 1);
    assert.equal(Number(cleanedExport.rejected_change_count), 2);

    const standardExport = await createExportForUser(3, {
      uploadId: '8',
      exportType: 'standard',
      worksheetIndexes: ['0']
    }, options);
    const standardWorkbook = new ExcelJS.Workbook();
    await standardWorkbook.xlsx.readFile(getExportFilePath(standardExport.stored_name, exportDirectory));
    const standardSheet = standardWorkbook.worksheets[0];
    assert.deepEqual(standardSheet.getRow(1).values.slice(1), STANDARD_FIELDS);
    assert.equal(standardSheet.getCell(2, STANDARD_FIELDS.indexOf('FIRSTNAME') + 1).value, 'Complete');
    assert.equal(standardSheet.getCell(2, STANDARD_FIELDS.indexOf('EMAIL') + 1).value, 'ada@example.com');
    assert.equal(standardSheet.getCell(3, STANDARD_FIELDS.indexOf('FIRSTNAME') + 1).value, 'Incomplete');
    assert.equal(Number(standardExport.record_count), 2);
    assert.equal(Number(standardExport.column_count), STANDARD_FIELDS.length);

    const untouched = new ExcelJS.Workbook();
    await untouched.xlsx.readFile(uploadPath);
    assert.equal(untouched.worksheets[0].getCell('A2').value, 'Complete');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('creates a private Blob export and persists its storage metadata', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clearsheet-private-export-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, 'source.xlsx');
  const blobPath = path.join(directory, 'private-export.xlsx');
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Customers').addRow(['Company']);
  await workbook.xlsx.writeFile(sourcePath);
  const upload = {
    id: 8,
    original_name: 'Quarterly report.xlsx',
    stored_name: 'source.xlsx',
    file_extension: 'xlsx',
    storage_provider: 'vercel_blob',
    blob_pathname: 'uploads/source.xlsx',
    worksheets: [{ worksheet_index: 0, name: 'Customers', rowCount: 1, columnCount: 1 }]
  };
  let createdRecord;
  const savedExport = { id: 91, filename: 'Quarterly-report-original.xlsx' };
  const repositories = {
    upload: {
      async getUploadForUser(userId, uploadId) {
        assert.equal(userId, 3);
        assert.equal(uploadId, 8);
        return upload;
      }
    },
    export: {
      async getDecisionCounts() { return { approved: 0, rejected: 0 }; },
      async createExport(record) {
        createdRecord = record;
        return savedExport.id;
      },
      async getExportForUser(userId, exportId) {
        assert.equal(userId, 3);
        assert.equal(exportId, savedExport.id);
        return savedExport;
      }
    }
  };
  t.mock.method(fileStorageService, 'materializeStoredFile', async (record) => {
    assert.equal(record.blob_pathname, upload.blob_pathname);
    return { filePath: sourcePath, async cleanup() {} };
  });
  t.mock.method(fileStorageService, 'getWriteProvider', () => 'vercel_blob');
  t.mock.method(fileStorageService, 'uploadPrivateFile', async (filePath, pathname, contentType) => {
    await fs.copyFile(filePath, blobPath);
    return {
      storageProvider: 'vercel_blob',
      blobPathname: pathname,
      contentType,
      fileSize: (await fs.stat(filePath)).size
    };
  });

  const result = await createExportForUser(3, { uploadId: '8', exportType: 'original' }, {
    profilingReady: false,
    repositories,
    directories: { uploads: directory, working: directory, exports: path.join(directory, 'exports') }
  });

  assert.equal(result, savedExport);
  assert.equal(createdRecord.storageProvider, 'vercel_blob');
  assert.match(createdRecord.blobPathname, /^exports\/[0-9a-f-]{36}\.xlsx$/i);
  assert.equal(createdRecord.fileSize, (await fs.stat(blobPath)).size);
  assert.deepEqual(await fs.readFile(sourcePath), await fs.readFile(blobPath));
});

test('streams private Blob exports through the authenticated download controller', async (t) => {
  const pathname = 'exports/account/export.xlsx';
  const item = {
    storage_provider: 'vercel_blob',
    blob_pathname: pathname,
    content_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    filename: 'Quarterly-report-original.xlsx',
    expires_at: new Date(Date.now() + 60_000),
    file_deleted_at: null
  };
  let fetchedExportId;
  let streamed;
  t.mock.method(exportModel, 'getExportForUser', async (userId, exportId) => {
    assert.equal(userId, 3);
    fetchedExportId = exportId;
    return item;
  });
  t.mock.method(fileStorageService, 'writePrivateBlobToResponse', async (blobPathname, res, options) => {
    streamed = { blobPathname, res, options };
  });
  const res = {};

  await exportController.getExportDownload({
    params: { exportId: '91' },
    session: { user: { id: 3 } }
  }, res, (error) => {
    if (error) throw error;
  });

  assert.equal(fetchedExportId, 91);
  assert.equal(streamed.blobPathname, pathname);
  assert.equal(streamed.res, res);
  assert.deepEqual(streamed.options, {
    contentType: item.content_type,
    filename: item.filename
  });
});

test('expires export files while retaining summary history and active downloads', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clearsheet-export-cleanup-'));
  const now = Date.now();
  const expiredName = '11111111-1111-4111-8111-111111111111.xlsx';
  const activeName = '22222222-2222-4222-8222-222222222222.xlsx';
  const temporaryName = '.33333333-3333-4333-8333-333333333333.tmp';
  const history = new Map([[17, {
    id: 17,
    stored_name: expiredName,
    filename: 'report.xlsx',
    file_deleted_at: null
  }]]);
  const expiredIds = [];
  let expiredBatchReturned = false;
  try {
    await Promise.all([
      fs.writeFile(path.join(directory, expiredName), 'expired'),
      fs.writeFile(path.join(directory, activeName), 'active'),
      fs.writeFile(path.join(directory, temporaryName), 'temporary')
    ]);
    const oldTime = new Date(now - (EXPORT_RETENTION_HOURS + 1) * 60 * 60 * 1000);
    await fs.utimes(path.join(directory, temporaryName), oldTime, oldTime);

    const model = {
      async listExpiredExports() {
        if (expiredBatchReturned) return [];
        expiredBatchReturned = true;
        return [{ id: 17, stored_name: expiredName }];
      },
      async markExportFileDeleted(id) {
        expiredIds.push(id);
        history.get(id).file_deleted_at = new Date(now);
      },
      async listStoredExportNames() { return [activeName]; }
    };

    const removed = await cleanupExpiredExports({ model, directory, now });

    assert.equal(removed, 1);
    assert.deepEqual(expiredIds, [17]);
    assert.ok(history.get(17).file_deleted_at instanceof Date);
    await assert.rejects(fs.access(path.join(directory, expiredName)), { code: 'ENOENT' });
    await assert.rejects(fs.access(path.join(directory, temporaryName)), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(directory, activeName), 'utf8'), 'active');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
