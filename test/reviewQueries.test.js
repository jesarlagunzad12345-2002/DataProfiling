const assert = require('node:assert/strict');
const test = require('node:test');
const { pool } = require('../config/database');
const reviewModel = require('../models/reviewModel');

test('review upload list retains owned uploads without worksheet rows', async (t) => {
  let query;
  t.mock.method(pool, 'execute', async (sql, values) => {
    query = { sql, values };
    return [[{
      upload_id: 54,
      original_name: 'customers.xlsx',
      uploaded_at: new Date('2026-01-01T00:00:00Z'),
      worksheet_index: null,
      worksheet_name: null
    }], []];
  });

  const rows = await reviewModel.listUploads(7);

  assert.match(query.sql, /LEFT JOIN worksheets/);
  assert.deepEqual(query.values, [7]);
  assert.equal(rows[0].upload_id, 54);
});

test('review findings exclude rejected rows from counts and pages while retaining filters', async (t) => {
  const queries = [];
  t.mock.method(pool, 'execute', async (sql, values) => {
    queries.push({ sql, values });
    return queries.length === 1 ? [[{ total: 0 }], []] : [[], []];
  });

  const result = await reviewModel.listChanges(7, {
    uploadId: 54,
    status: 'rejected',
    sourceType: 'profiling',
    search: 'Ada',
    page: 1,
    pageSize: 25
  });

  assert.equal(result.total, 0);
  assert.deepEqual(result.changes, []);
  assert.equal(queries.length, 2);
  for (const query of queries) {
    assert.match(query.sql, /c\.status <> 'rejected'/);
    assert.match(query.sql, /c\.status = \?/);
    assert.match(query.sql, /c\.source_type = \?/);
    assert.match(query.sql, /u\.original_name LIKE/);
    assert.deepEqual(query.values.slice(0, 5), [7, 54, 'rejected', 'profiling', '%Ada%']);
  }
});

test('review updates record the acting user and time while audit rows preserve both values', async () => {
  const statements = [];
  const connection = {
    async execute(sql, values) {
      statements.push({ sql, values });
    }
  };
  await reviewModel.updateChange(connection, { id: 12, user_id: 7 }, {
    proposedValue: 'proposed',
    status: 'rejected',
    isActionable: true,
    reviewedBy: 7,
    reviewed: true
  });
  await reviewModel.insertAudit(connection, [{
    changeId: 12,
    userId: 7,
    uploadId: 54,
    worksheetIndex: 0,
    cellReference: 'A2',
    originalValue: 'original',
    previousProposedValue: 'proposed',
    proposedValue: 'proposed',
    previousStatus: 'pending',
    newStatus: 'rejected',
    action: 'rejected'
  }]);

  assert.match(statements[0].sql, /reviewed_by = \?, reviewed_at = \?/);
  assert.equal(statements[0].values[3], 7);
  assert.ok(statements[0].values[4] instanceof Date);
  assert.match(statements[1].sql, /original_value, previous_proposed_value, proposed_value/);
  assert.equal(statements[1].values[1], 7);
  assert.equal(statements[1].values[5], '"original"');
  assert.equal(statements[1].values[6], '"proposed"');
  assert.equal(statements[1].values[7], '"proposed"');
  assert.doesNotMatch(statements[1].sql, /created_at/);
});
