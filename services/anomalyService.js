const { validatePhone } = require('./phoneService');
const { standardizeCountry, getCountryOptions } = require('./countryService');
const { parseAddress } = require('./addressParser');
const { normalizeCellValue } = require('./excelService');

const placeholderValues = new Set([
  'test', 'testing', 'sample', 'placeholder', 'lorem ipsum', 'unknown',
  'not known', 'not applicable', 'tbd', 'to be determined', 'no data',
  'none provided', 'xxx', 'n/a'
]);
const callingCodes = new Map(getCountryOptions().map((country) => [country.alpha2, country.callingCode]));

function classifyColumn(name, index, options) {
  const mapped = [
    ['email', options.emailColumn],
    ['phone', options.phoneColumn],
    ['country', options.countryColumn],
    ['address', options.addressColumn],
    ['company', options.companyColumn],
    ['name', options.nameColumn]
  ].find(([, columnIndex]) => columnIndex === index);
  if (mapped) return mapped[0];

  const label = String(name || '').trim().toLowerCase();
  if (/\b(e-?mail|email address)\b/.test(label)) return 'email';
  if (/\b(phone|mobile|telephone|tel)\b/.test(label)) return 'phone';
  if (/\b(country|nation)\b/.test(label)) return 'country';
  if (/\b(address|street|location)\b/.test(label)) return 'address';
  if (/\b(company|organisation|organization|business|firm)\b/.test(label)) return 'company';
  if (/\b(contact|customer|person|full|first|last)[\s_-]*name\b/.test(label) || /^name$/.test(label)) return 'name';
  if (/\b(date|year)\b/.test(label)) return 'date';
  if (/\b(amount|quantity|price|total|count|number|score|percent|rate|revenue|salary|balance|age)\b/.test(label)) return 'number';
  return 'text';
}

function addFinding(findings, index, columnName, value, type, severity, reason, suggestedCorrection = null) {
  findings.push({
    columnIndex: index,
    columnName: columnName || `Column ${index + 1}`,
    originalValue: value,
    type,
    severity,
    reason,
    suggestedCorrection
  });
}

function detectAnomalies(values, options = {}) {
  const names = Array.isArray(options.columnNames) ? options.columnNames : [];
  const findings = [];
  const missingIndexes = [];
  let placeholderCount = 0;

  for (let index = 0; index < values.length; index += 1) {
    const raw = values[index];
    const value = normalizeCellValue(raw);
    const trimmed = value.trim();
    const columnName = names[index] || `Column ${index + 1}`;
    const type = classifyColumn(columnName, index, options);
    if (!trimmed || /^(?:na|n\/a|null|undefined|missing)$/i.test(trimmed)) {
      missingIndexes.push(index);
      continue;
    }

    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD]/u.test(value)) {
      addFinding(findings, index, columnName, raw, 'unexpected_characters', 'Critical',
        'Value contains control or replacement characters that may indicate corrupted data.');
    }

    const normalized = trimmed.toLocaleLowerCase('en').replace(/\s+/g, ' ');
    if (placeholderValues.has(normalized)) {
      placeholderCount += 1;
      addFinding(findings, index, columnName, raw, 'placeholder_value', 'Low',
        'Value resembles a placeholder; it may be valid in your context and needs review.');
    }

    if (type === 'email') {
      const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u;
      if (!emailPattern.test(trimmed)) {
        addFinding(findings, index, columnName, raw, 'invalid_email', 'High',
          'Email field does not match a recognizable email address structure.');
      } else if (/(?:\.{2,}|@.*@|^\.|\.$)/u.test(trimmed)) {
        addFinding(findings, index, columnName, raw, 'suspicious_email_pattern', 'Medium',
          'Email contains an unusual punctuation pattern. Valid non-standard addresses should be reviewed, not changed automatically.');
      }
    } else if (type === 'phone') {
      const selectedCountry = options.countryColumn === null || options.countryColumn === undefined
        ? null
        : standardizeCountry(values[options.countryColumn]);
      const phoneCountry = selectedCountry && selectedCountry.recognized
        ? selectedCountry.alpha2
        : options.defaultCountry;
      const phone = validatePhone(trimmed, phoneCountry);
      if (phone.status === 'invalid') {
        addFinding(findings, index, columnName, raw, 'invalid_phone', 'High',
          phone.reason || 'Phone number cannot be validated.');
      } else if (phone.status === 'suspicious') {
        addFinding(findings, index, columnName, raw, 'unusual_phone', 'Medium',
          phone.reason || 'Phone number has an unusual numbering pattern.',
          phone.e164 || null);
      } else if (phone.status === 'valid' && selectedCountry && options.countryColumn !== null && options.countryColumn !== undefined) {
        const callingCode = selectedCountry.recognized ? callingCodes.get(selectedCountry.alpha2) : null;
        if (callingCode && phone.e164 && !phone.e164.startsWith(`+${callingCode}`)) {
          addFinding(findings, index, columnName, raw, 'country_phone_mismatch', 'Medium',
            `Phone country dialing code does not match the selected country (${selectedCountry.name}). Confirm that the country or phone value is correct.`);
        }
      }
    } else if (type === 'country') {
      const country = standardizeCountry(trimmed);
      if (!country.recognized) {
        addFinding(findings, index, columnName, raw, 'unrecognized_country', 'High',
          'Country value is not a recognized country name or ISO code.');
      } else if (country.inconsistent) {
        addFinding(findings, index, columnName, raw, 'noncanonical_country', 'Informational',
          'Country is recognized but uses a non-canonical name or alias.',
          country.name);
      }
    } else if (type === 'company') {
      if (trimmed.length < 2) {
        addFinding(findings, index, columnName, raw, 'short_company_name', 'Low',
          'Company name is unusually short; abbreviations may still be legitimate.');
      } else if (trimmed.length > 120) {
        addFinding(findings, index, columnName, raw, 'long_company_name', 'Medium',
          'Company name is unusually long and may contain combined or unrelated text.');
      }
    } else if (type === 'name' && trimmed.length > 120) {
      addFinding(findings, index, columnName, raw, 'long_contact_name', 'Low',
        'Contact name is unusually long; extended or multi-part names may still be valid.');
    } else if (type === 'address') {
      const parsed = parseAddress(trimmed);
      if (!/[a-z]/i.test(trimmed) || trimmed.length > 300) {
        addFinding(findings, index, columnName, raw, 'unusual_address_structure', 'Medium',
          'Address has an unusual structure or length; international formats may be legitimate.');
      } else if (parsed.status === 'unparsed' && trimmed.length > 160) {
        addFinding(findings, index, columnName, raw, 'unusual_address_structure', 'Low',
          'Address could not be separated into familiar components. Review it in its regional context.');
      }
    } else if (type === 'number' && !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed.replace(/[, ]/g, ''))) {
      addFinding(findings, index, columnName, raw, 'inconsistent_data_type', 'Medium',
        'This field name suggests a numeric value, but the cell contains non-numeric text.');
    } else if (type === 'date' && !Number.isFinite(Date.parse(trimmed)) && !/^\d{4}$/.test(trimmed)) {
      addFinding(findings, index, columnName, raw, 'inconsistent_data_type', 'Medium',
        'This field name suggests a date or year, but the cell is not in a recognizable date format.');
    }
  }

  const highMissingThreshold = Math.max(3, Math.ceil(values.length * 0.7));
  if (values.length >= 4 && missingIndexes.length >= highMissingThreshold) {
    findings.push({
      columnIndex: null,
      columnName: 'Record',
      originalValue: missingIndexes.map((index) => names[index] || `Column ${index + 1}`),
      type: 'unusual_missing_pattern',
      severity: 'Medium',
      reason: `${missingIndexes.length} of ${values.length} fields are missing in this record.`,
      suggestedCorrection: null
    });
  }
  if (placeholderCount >= 2) {
    findings.push({
      columnIndex: null,
      columnName: 'Record',
      originalValue: placeholderCount,
      type: 'repeated_placeholders',
      severity: 'Low',
      reason: `${placeholderCount} fields contain common placeholder values.`,
      suggestedCorrection: null
    });
  }
  return findings;
}

module.exports = { detectAnomalies, classifyColumn };
