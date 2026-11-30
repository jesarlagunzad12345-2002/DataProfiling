const assert = require('node:assert/strict');
const test = require('node:test');
const {
  STANDARD_FIELDS,
  buildMappingReview,
  getHeaderSignature,
  getMissingRequiredFields,
  getSavedMapping,
  parseSubmittedMapping
} = require('../services/columnMappingService');

test('recognizes the exact Standard Data Format field list in its configured order', () => {
  const review = buildMappingReview(STANDARD_FIELDS);

  assert.equal(STANDARD_FIELDS.length, 58);
  assert.deepEqual(review.columns.map((column) => column.selectedField), STANDARD_FIELDS);
  assert.equal(review.detectedFormat, 'Standard Data Format');
  assert.deepEqual(review.missingRequiredFields, []);
  assert.ok(review.columns.every((column) => column.status === 'Automatically Matched'));
});

test('matches case, spacing, aliases, and spelling variations while flagging fuzzy suggestions for review', () => {
  const review = buildMappingReview([
    'phone number',
    'E-mail Address',
    'Company Name',
    'Compny'
  ]);

  assert.deepEqual(review.columns.map((column) => column.selectedField), [
    'PHONE',
    'EMAIL',
    'COMPANY',
    'COMPANY'
  ]);
  assert.equal(review.columns[3].status, 'Duplicate Mapping');
  assert.equal(review.detectedFormat, 'Partial Standard Data Format');
});

test('uses email and phone sample values only as review-required suggestions', () => {
  const review = buildMappingReview(
    ['Contact data', 'Numbers'],
    [
      ['person@example.com', 'other@example.org'],
      ['+1 (415) 555-0100', '0044 20 7946 0958']
    ]
  );

  assert.deepEqual(review.columns.map((column) => column.selectedField), ['EMAIL', 'PHONE']);
  assert.ok(review.columns.every((column) => column.confidence < 90));
  assert.ok(review.columns.every((column) => column.status === 'Needs Review'));
});

test('reports duplicate source headers and blocks duplicate target assignments', () => {
  const review = buildMappingReview(['Email', 'email']);
  assert.deepEqual(review.duplicateHeaders, ['Email', 'email']);
  assert.ok(review.columns.every((column) => column.status === 'Duplicate Mapping'));

  assert.throws(
    () => parseSubmittedMapping(JSON.stringify(['EMAIL', 'EMAIL']), 2),
    /only be mapped to one workbook column/
  );
  assert.throws(
    () => parseSubmittedMapping(JSON.stringify(['EMAIL']), 2),
    /valid standard field/
  );
});

test('allows partial mapping only with missing required fields identified', () => {
  const mappings = ['EMAIL', ''];
  const missing = getMissingRequiredFields(mappings);
  assert.equal(missing.length, STANDARD_FIELDS.length - 1);
  assert.ok(missing.includes('PHONE'));
  assert.ok(!missing.includes('EMAIL'));
  assert.deepEqual(parseSubmittedMapping(JSON.stringify(mappings), 2), mappings);
});

test('reuses approved mappings for matching headers and near-identical header sets', () => {
  const headers = ['Contact Email', 'Company Name', 'City'];
  const saved = [{
    source_headers_json: JSON.stringify(headers),
    mappings_json: JSON.stringify(['EMAIL', 'COMPANY', 'CITY'])
  }];
  const reused = getSavedMapping(['Contact E-mail', 'Company Name', 'City'], saved);

  assert.deepEqual(reused, ['EMAIL', 'COMPANY', 'CITY']);
  assert.equal(
    getHeaderSignature(['Contact Email', 'Company Name']),
    getHeaderSignature(['CONTACT EMAIL', 'Company-Name'])
  );
});
