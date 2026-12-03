const assert = require('node:assert/strict');
const test = require('node:test');
const reviewController = require('../controllers/reviewController');
const reviewModel = require('../models/reviewModel');
const reviewService = require('../services/reviewService');
const uploadModel = require('../models/uploadModel');

test('single rejection returns a post/redirect/get response after the service commits', async (t) => {
  t.mock.method(reviewService, 'decideChanges', async (userId, ids, action) => {
    assert.equal(userId, 7);
    assert.deepEqual(ids, ['12']);
    assert.equal(action, 'reject');
    return { action, affectedCount: 1, uploadId: 54 };
  });

  const req = {
    params: { changeId: '12' },
    session: { user: { id: 7 } }
  };
  const res = {
    statusCode: null,
    location: null,
    redirect(statusCode, location) {
      this.statusCode = statusCode;
      this.location = location;
    }
  };

  await reviewController.postReject(req, res, (error) => {
    if (error) throw error;
  });

  assert.equal(res.statusCode, 303);
  assert.equal(res.location, '/review?upload=54');
  assert.match(req.session.notice, /1 change rejected/);
});

test('bulk rejection refreshes the same workbook after the selected rows commit', async (t) => {
  t.mock.method(reviewService, 'decideChanges', async (userId, ids, action) => {
    assert.equal(userId, 7);
    assert.deepEqual(ids, ['12', '13']);
    assert.equal(action, 'reject');
    return { action, affectedCount: 2, uploadId: 54 };
  });

  const req = {
    body: { ids: ['12', '13'], action: 'reject' },
    session: { user: { id: 7 } }
  };
  const res = {
    statusCode: null,
    location: null,
    redirect(statusCode, location) {
      this.statusCode = statusCode;
      this.location = location;
    }
  };

  await reviewController.postBulk(req, res, (error) => {
    if (error) throw error;
  });

  assert.equal(res.statusCode, 303);
  assert.equal(res.location, '/review?upload=54');
  assert.match(req.session.notice, /2 selected changes rejected/);
});

test('review refresh removes rejected findings and still renders their audit entries', async (t) => {
  t.mock.method(reviewModel, 'listUploads', async () => [{
    upload_id: 54,
    original_name: 'customers.xlsx',
    uploaded_at: new Date('2026-01-01T00:00:00Z')
  }]);
  t.mock.method(uploadModel, 'getUploadForUser', async (userId, uploadId) => {
    assert.equal(userId, 7);
    assert.equal(uploadId, 54);
    return { id: uploadId, worksheets: [] };
  });
  t.mock.method(reviewModel, 'getSummary', async () => ({
    pending_count: 0,
    approved_count: 0,
    rejected_count: 1,
    requires_review_count: 0
  }));
  t.mock.method(reviewModel, 'listChanges', async () => ({
    changes: [],
    total: 0,
    page: 1,
    pageCount: 1
  }));
  t.mock.method(reviewModel, 'listRecentAudit', async () => [{
    action: 'rejected',
    new_status: 'rejected',
    original_value_json: '"before"',
    proposed_value_json: '"after"',
    previous_proposed_value_json: '"after"'
  }]);

  let rendered;
  await reviewController.getDashboard({
    query: { upload: '54' },
    session: { user: { id: 7 } }
  }, {
    render(view, locals) {
      rendered = { view, locals };
    }
  }, (error) => {
    if (error) throw error;
  });

  assert.equal(rendered.view, 'review');
  assert.deepEqual(rendered.locals.changes, []);
  assert.equal(rendered.locals.audit.length, 1);
  assert.equal(rendered.locals.audit[0].action, 'rejected');
  assert.equal(rendered.locals.audit[0].displayOriginal, 'before');
  assert.equal(rendered.locals.audit[0].displayProposed, 'after');
});

test('upload-specific review validates ownership directly instead of relying on the selector rows', async (t) => {
  t.mock.method(reviewModel, 'listUploads', async () => []);
  t.mock.method(uploadModel, 'getUploadForUser', async (userId, uploadId) => {
    assert.equal(userId, 7);
    assert.equal(uploadId, 54);
    return { id: 54, worksheets: [] };
  });
  t.mock.method(reviewModel, 'getSummary', async () => ({
    pending_count: 0,
    approved_count: 0,
    rejected_count: 0,
    requires_review_count: 0
  }));
  t.mock.method(reviewModel, 'listChanges', async () => ({
    changes: [],
    total: 0,
    page: 1,
    pageCount: 1
  }));
  t.mock.method(reviewModel, 'listRecentAudit', async () => []);

  let rendered;
  await reviewController.getDashboard({
    query: { upload: '54' },
    session: { user: { id: 7 } }
  }, {
    render(view, locals) {
      rendered = { view, locals };
    }
  }, (error) => {
    if (error) throw error;
  });

  assert.equal(rendered.view, 'review');
  assert.equal(rendered.locals.selectedUploadId, 54);
});

test('upload-specific review returns not found for an upload owned by another user', async (t) => {
  t.mock.method(reviewModel, 'listUploads', async () => []);
  t.mock.method(uploadModel, 'getUploadForUser', async () => null);
  const response = {
    statusCode: null,
    view: null,
    locals: null,
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    render(view, locals) {
      this.view = view;
      this.locals = locals;
      return this;
    }
  };

  await reviewController.getDashboard({
    query: { upload: '54' },
    session: { user: { id: 7 } }
  }, response, (error) => {
    if (error) throw error;
  });

  assert.equal(response.statusCode, 404);
  assert.equal(response.view, 'error');
});
