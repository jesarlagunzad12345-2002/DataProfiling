const crypto = require('node:crypto');

const STANDARD_FIELDS = Object.freeze([
  'PHONE',
  'COMPANY',
  'TITLE',
  'FIRSTNAME',
  'INITIAL',
  'LASTNAME',
  'SUFFIX',
  'POSITION',
  'LEVEL',
  'FUNCTION',
  'ADDRESS1',
  'CITY',
  'STATE',
  'ZIPCODE',
  'COUNTRY',
  'EMAIL',
  'FACEBOOK',
  'TWITTER',
  'LINKED IN',
  'FAX',
  'MOBILE',
  'DIRECTNO',
  'EXT',
  'DEPARTMENT',
  'LOCATION TYPE',
  'COMPANY EMAIL',
  'COMPANY LINKED IN',
  'WEBSITE',
  'COUNTY',
  'ACTUAL ANNUAL SALES',
  'ACTUAL EMPSIZE',
  'INCOME RANGE',
  'HOME VALUE',
  'AGE',
  'GENDER',
  'BIZTYPE',
  'OTHER1',
  'OTHER2',
  'SICCODE',
  'SICDESC',
  'SICCODE2',
  'SICDESC2',
  'NAICSCODE',
  'NAICSDESCRIPTION',
  'CREDITRATING',
  'PROPERTY AREA',
  'PC COUNT',
  'YEAR FOUNDED',
  'PROFILE',
  'INDUSTRY',
  'TECHNOLOGY USED',
  'NOTES',
  'DESCRIPTION',
  'LAST CALL RESULT',
  'LAST CALLED',
  'CALL RESULT NOTES',
  'MASTER_ID',
  'SOURCE'
]);

const REQUIRED_FIELDS = new Set(STANDARD_FIELDS);
const FIELD_SET = new Set(STANDARD_FIELDS);

const FIELD_ALIASES = {
  PHONE: ['phone number', 'telephone', 'telephone number', 'tel'],
  COMPANY: ['company name', 'organization', 'organisation', 'business name', 'firm'],
  TITLE: ['salutation', 'contact title'],
  FIRSTNAME: ['first name', 'given name', 'forename'],
  INITIAL: ['middle initial', 'middle name initial'],
  LASTNAME: ['last name', 'surname', 'family name'],
  SUFFIX: ['name suffix'],
  POSITION: ['job title', 'job position', 'role'],
  LEVEL: ['seniority', 'management level'],
  FUNCTION: ['job function'],
  ADDRESS1: ['address', 'street', 'street address', 'address line 1', 'address 1'],
  STATE: ['province', 'state or province', 'region'],
  ZIPCODE: ['zip', 'zip code', 'postal code', 'postcode'],
  COUNTRY: ['country name', 'country code', 'nation'],
  EMAIL: ['email address', 'contact email', 'personal email'],
  FACEBOOK: ['facebook url', 'facebook profile'],
  TWITTER: ['twitter url', 'twitter handle', 'x profile'],
  'LINKED IN': ['linkedin', 'linkedin url', 'linkedin profile', 'linked in url'],
  MOBILE: ['mobile phone', 'cell', 'cell phone', 'mobile number'],
  DIRECTNO: ['direct number', 'direct phone', 'direct line'],
  EXT: ['extension', 'phone extension'],
  DEPARTMENT: ['dept'],
  'LOCATION TYPE': ['location type', 'site type'],
  'COMPANY EMAIL': ['business email', 'work email', 'company email address'],
  'COMPANY LINKED IN': ['company linkedin', 'company linkedin url', 'organization linkedin'],
  WEBSITE: ['web site', 'url', 'company website', 'website url'],
  'ACTUAL ANNUAL SALES': ['annual sales', 'annual revenue', 'revenue'],
  'ACTUAL EMPSIZE': ['employee size', 'employees', 'employee count', 'number of employees'],
  'INCOME RANGE': ['household income'],
  'HOME VALUE': ['property value', 'home price'],
  BIZTYPE: ['business type', 'business category'],
  COUNTY: ['county name'],
  CREDITRATING: ['credit rating'],
  'PROPERTY AREA': ['property size', 'property area'],
  SICCODE: ['sic code'],
  SICDESC: ['sic description'],
  SICCODE2: ['sic code 2', 'secondary sic code'],
  SICDESC2: ['sic description 2', 'secondary sic description'],
  NAICSCODE: ['naics code'],
  NAICSDESCRIPTION: ['naics description'],
  'PC COUNT': ['pc count', 'computer count'],
  'YEAR FOUNDED': ['year founded', 'founded year', 'established year'],
  'TECHNOLOGY USED': ['technologies used', 'technology'],
  'LAST CALL RESULT': ['last call outcome'],
  'LAST CALLED': ['last call date', 'last called date'],
  'CALL RESULT NOTES': ['call notes', 'call result note'],
  MASTER_ID: ['master id', 'master record id'],
  SOURCE: ['source system', 'record source']
};

const ALIAS_LOOKUP = new Map();
for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
  for (const alias of aliases) ALIAS_LOOKUP.set(normalizeHeader(alias), field);
}

function normalizeHeader(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sampleText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function getHeaderSignature(headers) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(headers.map(normalizeHeader)))
    .digest('hex');
}

function levenshteinDistance(left, right) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    let diagonal = previous[0];
    previous[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const above = previous[rightIndex];
      previous[rightIndex] = Math.min(
        previous[rightIndex] + 1,
        previous[rightIndex - 1] + 1,
        diagonal + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      );
      diagonal = above;
    }
  }
  return previous[right.length];
}

function similarity(left, right) {
  if (!left || !right) return 0;
  return 1 - levenshteinDistance(left, right) / Math.max(left.length, right.length);
}

function getSampleCandidate(samples) {
  const values = samples.map((value) => sampleText(value).trim()).filter(Boolean);
  if (!values.length) return null;
  const ratio = (predicate) => values.filter(predicate).length / values.length;
  if (ratio((value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) >= 0.75) {
    return { field: 'EMAIL', confidence: 78 };
  }
  if (ratio((value) => {
    const digits = value.replace(/\D/g, '');
    return digits.length >= 7 && digits.length <= 15;
  }) >= 0.75) {
    return { field: 'PHONE', confidence: 74 };
  }
  if (ratio((value) => /^(?:https?:\/\/|www\.)/i.test(value)) >= 0.75) {
    return { field: 'WEBSITE', confidence: 76 };
  }
  return null;
}

function getHeaderCandidate(header, samples) {
  const normalized = normalizeHeader(header);
  if (!normalized) return getSampleCandidate(samples);

  for (const field of STANDARD_FIELDS) {
    if (normalizeHeader(field) === normalized) return { field, confidence: 100 };
  }
  const alias = ALIAS_LOOKUP.get(normalized);
  if (alias) return { field: alias, confidence: 95 };

  let best = null;
  if (normalized.length >= 4) {
    for (const field of STANDARD_FIELDS) {
      const comparisons = [normalizeHeader(field), ...(FIELD_ALIASES[field] || []).map(normalizeHeader)];
      for (const candidate of comparisons) {
        const maxLength = Math.max(normalized.length, candidate.length);
        if (Math.abs(normalized.length - candidate.length) > Math.max(2, Math.floor(maxLength * 0.25))
          || normalized[0] !== candidate[0]) continue;
        const score = similarity(normalized, candidate);
        if (score >= 0.72 && (!best || score > best.score)) {
          best = { field, score };
        }
      }
    }
  }
  const sampleCandidate = getSampleCandidate(samples);
  if (sampleCandidate && (!best || best.score < 0.72)) return sampleCandidate;
  if (best) return { field: best.field, confidence: Math.round(65 + best.score * 25) };
  return sampleCandidate;
}

function parseSavedArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function getSavedMapping(headers, savedConfigs = []) {
  const normalizedHeaders = headers.map(normalizeHeader);
  let bestConfig = null;
  let bestExactCount = 0;
  for (const config of savedConfigs) {
    const priorHeaders = parseSavedArray(config.source_headers_json);
    const priorMappings = parseSavedArray(config.mappings_json);
    if (priorHeaders.length !== priorMappings.length) continue;
    const exactCount = normalizedHeaders.filter((header) =>
      header && priorHeaders.some((prior) => normalizeHeader(prior) === header)
    ).length;
    if (exactCount > bestExactCount) {
      bestConfig = { priorHeaders, priorMappings };
      bestExactCount = exactCount;
    }
  }
  if (!bestConfig || (bestExactCount < 2 && normalizedHeaders.length > 1)) return null;

  const usedPriorIndexes = new Set();
  return headers.map((header) => {
    const normalized = normalizeHeader(header);
    if (!normalized) return '';
    let bestIndex = -1;
    let bestScore = 0;
    bestConfig.priorHeaders.forEach((prior, index) => {
      if (usedPriorIndexes.has(index)) return;
      const priorNormalized = normalizeHeader(prior);
      const score = normalized === priorNormalized
        ? 1
        : normalized.length >= 4 && priorNormalized.length >= 4
          ? similarity(normalized, priorNormalized)
          : 0;
      if (score >= 0.88 && score > bestScore) {
        bestIndex = index;
        bestScore = score;
      }
    });
    if (bestIndex < 0) return '';
    usedPriorIndexes.add(bestIndex);
    const savedField = bestConfig.priorMappings[bestIndex];
    return FIELD_SET.has(savedField) ? savedField : '';
  });
}

function buildMappingReview(
  headers,
  samplesByColumn = [],
  savedMapping = null,
  reusedSavedMapping = Boolean(savedMapping)
) {
  const candidates = headers.map((header, index) =>
    getHeaderCandidate(header, samplesByColumn[index] || [])
  );
  const suggestedFields = candidates.map((candidate) => candidate ? candidate.field : '');
  const selectedFields = savedMapping
    ? headers.map((_, index) => savedMapping[index] || '')
    : [...suggestedFields];

  const headerCounts = new Map();
  for (const header of headers) {
    const normalized = normalizeHeader(header);
    if (normalized) headerCounts.set(normalized, (headerCounts.get(normalized) || 0) + 1);
  }
  const fieldCounts = new Map();
  for (const field of selectedFields) {
    if (field) fieldCounts.set(field, (fieldCounts.get(field) || 0) + 1);
  }

  const columns = headers.map((header, index) => {
    const candidate = candidates[index];
    const selectedField = selectedFields[index];
    const duplicateHeader = Boolean(normalizeHeader(header)
      && headerCounts.get(normalizeHeader(header)) > 1);
    let status = 'Unmatched';
    if (selectedField && fieldCounts.get(selectedField) > 1) status = 'Duplicate Mapping';
    else if (selectedField && (duplicateHeader || (candidate && candidate.confidence < 90))) status = 'Needs Review';
    else if (selectedField) status = 'Automatically Matched';
    return {
      sourceColumnIndex: index,
      sourceHeader: String(header || '').trim() || `Column ${index + 1}`,
      suggestedField: suggestedFields[index],
      selectedField,
      confidence: candidate ? candidate.confidence : 0,
      status,
      duplicateHeader,
      sampleValues: (samplesByColumn[index] || []).map(sampleText)
    };
  });
  const mappedFields = new Set(selectedFields.filter(Boolean));
  const missingRequiredFields = STANDARD_FIELDS.filter((field) =>
    REQUIRED_FIELDS.has(field) && !mappedFields.has(field)
  );
  const detectedFormat = missingRequiredFields.length === 0
    ? 'Standard Data Format'
    : mappedFields.size > 0
      ? 'Partial Standard Data Format'
      : 'Unknown format';

  return {
    columns,
    missingRequiredFields,
    duplicateHeaders: columns.filter((column) => column.duplicateHeader).map((column) => column.sourceHeader),
    detectedFormat,
    reusedSavedMapping: Boolean(reusedSavedMapping)
  };
}

function parseSubmittedMapping(value, columnCount) {
  if (typeof value !== 'string' || value.length > 500000) {
    throw new Error('The column mapping is missing or too large. Reload the page and try again.');
  }
  let mappings;
  try {
    mappings = JSON.parse(value);
  } catch {
    throw new Error('The column mapping is invalid. Reload the page and try again.');
  }
  if (!Array.isArray(mappings) || mappings.length !== columnCount
    || mappings.some((field) => field !== '' && !FIELD_SET.has(field))) {
    throw new Error('Choose a valid standard field for each mapped workbook column.');
  }
  const assignedFields = mappings.filter(Boolean);
  if (new Set(assignedFields).size !== assignedFields.length) {
    throw new Error('A standard field can only be mapped to one workbook column.');
  }
  if (!assignedFields.length) {
    throw new Error('Map at least one workbook column before saving this configuration.');
  }
  return mappings;
}

function getMissingRequiredFields(mappings) {
  const assignedFields = new Set(mappings.filter(Boolean));
  return STANDARD_FIELDS.filter((field) => REQUIRED_FIELDS.has(field) && !assignedFields.has(field));
}

module.exports = {
  STANDARD_FIELDS,
  REQUIRED_FIELDS,
  normalizeHeader,
  getHeaderSignature,
  getSavedMapping,
  buildMappingReview,
  parseSubmittedMapping,
  getMissingRequiredFields
};
