const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ExcelJS = require('exceljs');
const reviewService = require('../services/reviewService');
const reviewController = require('../controllers/reviewController');
const { pool } = require('../config/database');
const reviewModel = require('../models/reviewModel');
const manipulationModel = require('../models/manipulationModel');
const fileStorageService = require('../services/fileStorageService');

function makeChange({
  id,
  column,
  columnName,
  cellReference,
  sourceKey,
  proposedValue,
  originalValue = 'original'
}) {
  return {
    id,
    user_id: 3,
    upload_id: 8,
    worksheet_index: 0,
    cell_reference: cellReference,
    excel_row_number: 2,
    column_index: column,
    column_name: columnName,
    original_value_json: JSON.stringify(originalValue),
    proposed_value_json: JSON.stringify(proposedValue),
    source_type: 'profiling',
    source_key: sourceKey,
    source_history_id: null,
    status: 'pending',
    is_actionable: 1
  };
}

async function prepareApprovalEnvironment(t, changes) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clearsheet-review-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));

  const originalPath = path.join(directory, 'original.xlsx');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('People');
  sheet.addRow(['Name', 'Phone', 'Country', 'Address']);
  sheet.addRow(['Ada', '(415) 555-0100', 'US', '1 Main St, Springfield']);
  await workbook.xlsx.writeFile(originalPath);

  const workingName = `${crypto.randomUUID()}.xlsx`;
  const workingPath = path.join(directory, workingName);
  await fs.copyFile(originalPath, workingPath);

  const changeById = new Map(changes.map((change) => [change.id, change]));
  const audits = [];
  const updates = [];
  const job = { id: 90, working_name: workingName, revision: 0 };
  const connection = {
    commitCount: 0,
    rollbackCount: 0,
    async beginTransaction() {},
    async commit() { this.commitCount += 1; },
    async rollback() { this.rollbackCount += 1; },
    release() {}
  };

  t.mock.method(pool, 'getConnection', async () => connection);
  t.mock.method(reviewModel, 'getChangesForUpdate', async (_connection, _userId, ids) =>
    ids.map((id) => changeById.get(id)).filter(Boolean)
  );
  t.mock.method(reviewModel, 'getChangeForUpdate', async (_connection, _userId, id) =>
    changeById.get(id) || null
  );
  t.mock.method(reviewModel, 'lockUpload', async (_connection, _userId, uploadId) => ({
    id: uploadId,
    stored_name: 'unused.xlsx',
    file_extension: 'xlsx'
  }));
  t.mock.method(reviewModel, 'updateChange', async (_connection, change, update) => {
    updates.push({ changeId: change.id, ...update });
    change.proposed_value_json = JSON.stringify(update.proposedValue);
    change.status = update.status;
    change.is_actionable = update.isActionable;
  });
  t.mock.method(reviewModel, 'insertAudit', async (_connection, rows) => {
    audits.push(...rows);
  });
  t.mock.method(manipulationModel, 'getJobForUpdate', async () => job);
  t.mock.method(manipulationModel, 'updateJobRevision', async (_connection, jobId, revision) => {
    assert.equal(jobId, job.id);
    job.revision = revision;
  });

  return { directory, originalPath, workingPath, connection, audits, updates, job };
}

async function readWorkbookCell(filePath, cellReference) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  return workbook.worksheets[0].getCell(cellReference).value;
}

test('validates and normalizes phone, country, and manually confirmed address values', () => {
  const makeValidationChange = (sourceKey) => ({
    source_type: 'profiling',
    source_key: `profile:21:44:${sourceKey}`,
    cell_reference: 'A2',
    column_index: 0
  });

  assert.equal(
    reviewService.getApprovalValue(makeValidationChange('phone'), '+1 415 555 0100'),
    '+14155550100'
  );
  assert.equal(
    reviewService.getApprovalValue({
      ...makeValidationChange('phone-issue'),
      source_run_options_json: JSON.stringify({ defaultCountry: 'US' })
    }, '(415) 555-0100'),
    '+14155550100'
  );
  assert.equal(
    reviewService.getApprovalValue(makeValidationChange('country'), 'u.s.'),
    'United States of America'
  );
  assert.equal(
    reviewService.getApprovalValue(makeValidationChange('address'), '  45 Bay Street, Toronto, Canada  '),
    '45 Bay Street, Toronto, Canada'
  );
  assert.throws(
    () => reviewService.getApprovalValue(makeValidationChange('phone-issue'), 'not a phone'),
    /valid phone number/
  );
  assert.throws(
    () => reviewService.getApprovalValue(makeValidationChange('country-issue'), 'Atlantis'),
    /recognized country/
  );
  assert.throws(
    () => reviewService.getApprovalValue(makeValidationChange('address-issue'), '45 Bay Street'),
    /street and locality/
  );
  assert.throws(
    () => reviewService.getApprovalValue(makeValidationChange('phone'), ''),
    /complete value/
  );
  assert.throws(
    () => reviewService.getApprovalValue({
      source_type: 'profiling',
      source_key: 'profile:21:44:missing',
      cell_reference: null,
      column_index: null
    }, 'invented value'),
    /informational/
  );
});

test('approves multiple finding types, updates the correct cells, and audits canonical values', async (t) => {
  const phone = makeChange({
    id: 12,
    column: 1,
    columnName: 'Phone',
    cellReference: 'B2',
    sourceKey: 'profile:21:44:phone',
    proposedValue: '+14155550100',
    originalValue: '(415) 555-0100'
  });
  const country = makeChange({
    id: 13,
    column: 2,
    columnName: 'Country',
    cellReference: 'C2',
    sourceKey: 'profile:21:44:country',
    proposedValue: 'US',
    originalValue: 'US'
  });
  const state = await prepareApprovalEnvironment(t, [phone, country]);

  const result = await reviewService.decideChanges(3, ['12', '13'], 'approve', state.directory);

  assert.equal(result.affectedCount, 2);
  assert.equal(state.connection.commitCount, 1);
  assert.equal(state.job.revision, 1);
  assert.equal(await readWorkbookCell(state.workingPath, 'B2'), '+14155550100');
  assert.equal(await readWorkbookCell(state.workingPath, 'C2'), 'United States of America');
  assert.equal(await readWorkbookCell(state.originalPath, 'B2'), '(415) 555-0100');
  assert.equal(await readWorkbookCell(state.originalPath, 'C2'), 'US');
  assert.deepEqual(state.audits.map((audit) => [audit.userId, audit.action, audit.proposedValue]), [
    [3, 'approved', '+14155550100'],
    [3, 'approved', 'United States of America']
  ]);
  assert.ok(state.updates.every((update) => update.reviewed && update.reviewedBy === 3));
  await assert.rejects(
    reviewService.decideChanges(3, ['12'], 'approve', state.directory),
    (error) => error instanceof reviewService.ReviewValidationError && /already reviewed/.test(error.message)
  );
  assert.equal(state.connection.commitCount, 1);
  assert.equal(state.audits.length, 2);
});

test('persists bulk approvals to private Blob and advances the working-copy pathname', async (t) => {
  const phone = makeChange({
    id: 41,
    column: 1,
    columnName: 'Phone',
    cellReference: 'B2',
    sourceKey: 'profile:21:44:phone',
    proposedValue: '+14155550100'
  });
  const country = makeChange({
    id: 42,
    column: 2,
    columnName: 'Country',
    cellReference: 'C2',
    sourceKey: 'profile:21:44:country',
    proposedValue: 'United States of America'
  });
  const state = await prepareApprovalEnvironment(t, [phone, country]);
  const oldPathname = 'working-copies/old-revision.xlsx';
  let newPathname;
  const deletedPathnames = [];
  const savedStorage = [];
  state.job.storage_provider = 'vercel_blob';
  state.job.blob_pathname = oldPathname;

  t.mock.method(manipulationModel, 'updateJobStorage', async (_connection, jobId, metadata) => {
    assert.equal(jobId, state.job.id);
    Object.assign(state.job, {
      storage_provider: metadata.storageProvider,
      blob_pathname: metadata.blobPathname,
      content_type: metadata.contentType,
      file_size: metadata.fileSize
    });
    savedStorage.push(metadata);
  });
  t.mock.method(fileStorageService, 'materializeStoredFile', async (record) => {
    assert.equal(record.blob_pathname, oldPathname);
    return { filePath: state.workingPath, async cleanup() {} };
  });
  t.mock.method(fileStorageService, 'uploadPrivateFile', async (filePath, pathname, contentType) => {
    assert.match(pathname, /^working-copies\/[0-9a-f-]{36}\.xlsx$/i);
    newPathname = pathname;
    await fs.copyFile(filePath, state.workingPath);
    return {
      storageProvider: 'vercel_blob',
      blobPathname: pathname,
      contentType,
      fileSize: (await fs.stat(filePath)).size
    };
  });
  t.mock.method(fileStorageService, 'deletePrivateBlob', async (pathname) => {
    deletedPathnames.push(pathname);
  });

  const result = await reviewService.decideChanges(3, ['41', '42'], 'approve', state.directory);

  assert.equal(result.affectedCount, 2);
  assert.equal(state.job.blob_pathname, newPathname);
  assert.equal(state.job.revision, 1);
  assert.deepEqual(deletedPathnames, [oldPathname]);
  assert.equal(savedStorage.length, 1);
  assert.equal(await readWorkbookCell(state.workingPath, 'B2'), '+14155550100');
  assert.equal(await readWorkbookCell(state.workingPath, 'C2'), 'United States of America');
  assert.equal(state.audits.length, 2);
});

test('uses an edited value submitted with approval and rejects invalid cell coordinates', async (t) => {
  const phone = makeChange({
    id: 14,
    column: 1,
    columnName: 'Phone',
    cellReference: 'B2',
    sourceKey: 'profile:21:44:phone',
    proposedValue: '+14155550100'
  });
  const state = await prepareApprovalEnvironment(t, [phone]);

  await reviewService.decideChanges(3, ['14'], 'approve', state.directory, '+1 212 555 0100');

  assert.equal(await readWorkbookCell(state.workingPath, 'B2'), '+12125550100');
  assert.equal(state.updates[0].proposedValue, '+12125550100');
  assert.equal(state.audits[0].proposedValue, '+12125550100');
  assert.equal(state.audits[0].previousProposedValue, '+14155550100');
});

test('requires a complete manual address value before approval and applies it to its cell', async (t) => {
  const address = makeChange({
    id: 18,
    column: 3,
    columnName: 'Address',
    cellReference: 'D2',
    sourceKey: 'profile:21:44:address',
    proposedValue: null,
    originalValue: '1 Main St'
  });
  address.status = 'requires_review';
  address.is_actionable = 0;
  const state = await prepareApprovalEnvironment(t, [address]);

  await assert.rejects(
    reviewService.editProposedValue(3, 18, '45 Bay Street'),
    (error) => error instanceof reviewService.ReviewValidationError && /street and locality/.test(error.message)
  );
  assert.equal(address.status, 'requires_review');
  assert.equal(state.connection.commitCount, 0);

  await reviewService.editProposedValue(3, 18, '45 Bay Street, Toronto, Canada');
  assert.equal(address.status, 'pending');
  assert.equal(address.is_actionable, true);
  const result = await reviewService.decideChanges(3, ['18'], 'approve', state.directory);

  assert.equal(result.affectedCount, 1);
  assert.equal(await readWorkbookCell(state.workingPath, 'D2'), '45 Bay Street, Toronto, Canada');
  assert.deepEqual(state.audits.map((audit) => audit.action), ['edited', 'approved']);
  assert.equal(state.audits[0].originalValue, '1 Main St');
  assert.equal(state.audits[1].proposedValue, '45 Bay Street, Toronto, Canada');
  assert.equal(state.connection.commitCount, 2);
});

test('rejects invalid cell coordinates without changing the workbook or writing audit rows', async (t) => {
  const invalidTarget = makeChange({
    id: 15,
    column: 2,
    columnName: 'Country',
    cellReference: 'B2',
    sourceKey: 'profile:21:44:country',
    proposedValue: 'United States'
  });
  const invalidState = await prepareApprovalEnvironment(t, [invalidTarget]);
  const before = await fs.readFile(invalidState.workingPath);

  await assert.rejects(
    reviewService.decideChanges(3, ['15'], 'approve', invalidState.directory),
    (error) => error instanceof reviewService.ReviewValidationError && /target cell does not match/.test(error.message)
  );
  assert.equal(invalidState.connection.commitCount, 0);
  assert.equal(invalidState.updates.length, 0);
  assert.equal(invalidState.audits.length, 0);
  assert.deepEqual(await fs.readFile(invalidState.workingPath), before);
});

test('blocks invalid phone approvals without changing the workbook or writing audit rows', async (t) => {
  const phone = makeChange({
    id: 16,
    column: 1,
    columnName: 'Phone',
    cellReference: 'B2',
    sourceKey: 'profile:21:44:phone',
    proposedValue: 'not a phone'
  });
  const state = await prepareApprovalEnvironment(t, [phone]);
  const before = await fs.readFile(state.workingPath);

  await assert.rejects(
    reviewService.decideChanges(3, ['16'], 'approve', state.directory),
    (error) => error instanceof reviewService.ReviewValidationError && /valid phone number/.test(error.message)
  );
  assert.equal(state.connection.commitCount, 0);
  assert.equal(state.updates.length, 0);
  assert.equal(state.audits.length, 0);
  assert.deepEqual(await fs.readFile(state.workingPath), before);
});

test('reports when the saved working workbook is no longer available', async (t) => {
  const phone = makeChange({
    id: 17,
    column: 1,
    columnName: 'Phone',
    cellReference: 'B2',
    sourceKey: 'profile:21:44:phone',
    proposedValue: '+14155550100'
  });
  const state = await prepareApprovalEnvironment(t, [phone]);
  await fs.unlink(state.workingPath);

  await assert.rejects(
    reviewService.decideChanges(3, ['17'], 'approve', state.directory),
    (error) => error.name === 'StoredFileNotFoundError'
      && error.status === 409
      && /no longer available/.test(error.message)
  );
  assert.equal(state.connection.commitCount, 0);
  assert.equal(state.updates.length, 0);
  assert.equal(state.audits.length, 0);
});

test('passes the unsaved single-item proposal through the approval controller', async (t) => {
  let callArguments;
  t.mock.method(reviewService, 'decideChanges', async (...args) => {
    callArguments = args;
    return { affectedCount: 1, uploadId: 8 };
  });
  const request = {
    params: { changeId: '12' },
    body: { proposedValue: '+1 212 555 0100', proposedValueProvided: '1' },
    session: { user: { id: 3 } }
  };
  const response = {
    redirect(status, location) {
      this.status = status;
      this.location = location;
    }
  };

  await reviewController.postApprove(request, response, (error) => {
    throw error;
  });

  assert.deepEqual(callArguments, [3, ['12'], 'approve', undefined, '+1 212 555 0100']);
  assert.equal(response.status, 303);
  assert.equal(response.location, '/review?upload=8');
});
