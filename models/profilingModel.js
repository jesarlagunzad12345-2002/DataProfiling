const { pool } = require('../config/database');

const DUPLICATE_KEYS = [
  { type: 'exact', hashColumn: 'exact_duplicate_hash', flagColumn: 'duplicate_exact' },
  { type: 'phone', hashColumn: 'phone_duplicate_hash', flagColumn: 'duplicate_phone' },
  { type: 'email', hashColumn: 'email_duplicate_hash', flagColumn: 'duplicate_email' }
];
const PROFILING_TABLES = [
  'profiling_runs',
  'profiling_columns',
  'profiling_records',
  'profiling_duplicate_groups',
  'profiling_duplicate_members',
  'profiling_duplicate_audit',
  'profiling_anomalies',
  'profiling_anomaly_audit'
];

async function insertAnomalyFindings(connection, runId, findings) {
  for (let offset = 0; offset < findings.length; offset += 100) {
    const batch = findings.slice(offset, offset + 100);
    if (!batch.length) continue;
    await connection.execute(
      `INSERT INTO profiling_anomalies
         (run_id, excel_row_number, column_index, column_name, anomaly_type, severity,
          original_value, reason, suggested_correction)
       VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(',')}`,
      batch.flatMap((finding) => [
        runId,
        finding.excelRowNumber,
        finding.columnIndex,
        finding.columnName,
        finding.type,
        finding.severity,
        JSON.stringify(finding.originalValue),
        finding.reason,
        finding.suggestedCorrection === null || finding.suggestedCorrection === undefined
          ? null
          : JSON.stringify(finding.suggestedCorrection)
      ])
    );
  }
}

async function getMissingProfilingTables() {
  const placeholders = PROFILING_TABLES.map(() => '?').join(',');
  const [rows] = await pool.execute(
    `SELECT TABLE_NAME AS table_name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name IN (${placeholders})`,
    PROFILING_TABLES
  );
  const existing = new Set(rows.map((row) => String(row.table_name).toLowerCase()));
  return PROFILING_TABLES.filter((tableName) => !existing.has(tableName));
}

async function listSources(userId) {
  const [rows] = await pool.execute(
    `SELECT u.id AS upload_id, u.original_name, u.uploaded_at,
            w.worksheet_index, w.worksheet_name, w.row_count, w.column_count
     FROM uploads u
     JOIN worksheets w ON w.upload_id = u.id
     WHERE u.user_id = ?
     ORDER BY u.uploaded_at DESC, u.id DESC, w.worksheet_index`,
    [userId]
  );
  return rows;
}

async function listRecentRuns(userId, limit = 10) {
  const [rows] = await pool.execute(
    `SELECT r.id, r.status, r.overall_completeness, r.total_records, r.created_at,
            u.original_name, w.worksheet_name
     FROM profiling_runs r
     JOIN uploads u ON u.id = r.upload_id AND u.user_id = r.user_id
     JOIN worksheets w ON w.upload_id = r.upload_id AND w.worksheet_index = r.worksheet_index
     WHERE r.user_id = ?
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT ?`,
    [userId, limit]
  );
  return rows;
}

async function createRun({ userId, uploadId, worksheetIndex, options }) {
  const [result] = await pool.execute(
    `INSERT INTO profiling_runs (user_id, upload_id, worksheet_index, options_json)
     VALUES (?, ?, ?, ?)`,
    [userId, uploadId, worksheetIndex, JSON.stringify(options)]
  );
  return result.insertId;
}

async function getRunForUser(userId, runId) {
  const [rows] = await pool.execute(
    `SELECT r.*, u.original_name, w.worksheet_name
     FROM profiling_runs r
     JOIN uploads u ON u.id = r.upload_id AND u.user_id = r.user_id
     JOIN worksheets w ON w.upload_id = r.upload_id AND w.worksheet_index = r.worksheet_index
     WHERE r.id = ? AND r.user_id = ?
     LIMIT 1`,
    [runId, userId]
  );
  return rows[0] || null;
}

async function markRunProcessing(runId) {
  await pool.execute(
    `UPDATE profiling_runs
     SET status = 'processing', started_at = CURRENT_TIMESTAMP, error_message = NULL
     WHERE id = ? AND status = 'queued'`,
    [runId]
  );
}

async function insertRecords(connection, runId, records) {
  if (!records.length) return;
  const valuesPerRecord = 17;
  const placeholders = records.map(() => `(${new Array(valuesPerRecord).fill('?').join(',')})`).join(',');
  const values = records.flatMap((record) => [
    runId,
    record.excelRowNumber,
    JSON.stringify(record.originalValues),
    JSON.stringify(record.suggestions),
    JSON.stringify(record.issues),
    record.missingCount,
    record.invalidPhone,
    record.suspiciousPhone,
    record.addressIssue,
    record.countryInconsistent,
    JSON.stringify(record.normalizedValues || {}),
    record.normalizedCompanyHash,
    record.normalizedNameHash,
    record.normalizedAddressHash,
    record.exactDuplicateHash,
    record.phoneDuplicateHash,
    record.emailDuplicateHash
  ]);
  await connection.execute(
    `INSERT INTO profiling_records
       (run_id, excel_row_number, original_values, suggestions, issues, missing_count,
        invalid_phone, suspicious_phone, address_issue, country_inconsistent,
        normalized_values, normalized_company_hash, normalized_name_hash, normalized_address_hash,
        exact_duplicate_hash, phone_duplicate_hash, email_duplicate_hash)
     VALUES ${placeholders}`,
    values
  );
  const anomalies = records.flatMap((record) => (record.anomalies || []).map((finding) => ({
    runId,
    excelRowNumber: record.excelRowNumber,
    ...finding
  })));
  await insertAnomalyFindings(connection, runId, anomalies);
}

async function insertAdditionalAnomalies(runId, findings) {
  if (!findings.length) return;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await insertAnomalyFindings(connection, runId, findings);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function updateProcessedCount(connection, runId, processedRecords) {
  await connection.execute(
    'UPDATE profiling_runs SET processed_records = ? WHERE id = ?',
    [processedRecords, runId]
  );
}

async function saveColumnSummaries(connection, runId, columns, totalRecords) {
  if (!columns.length) return;
  const batchSize = 500;
  for (let offset = 0; offset < columns.length; offset += batchSize) {
    const batch = columns.slice(offset, offset + batchSize);
    const values = batch.flatMap((column, batchIndex) => {
      const columnIndex = offset + batchIndex;
      const valueCount = totalRecords - column.missingCount;
      const percent = totalRecords
        ? Math.round((valueCount / totalRecords) * 10000) / 100
        : 0;
      return [runId, columnIndex, column.name, column.missingCount, valueCount, percent];
    });
    const placeholders = batch.map(() => '(?, ?, ?, ?, ?, ?)').join(',');
    await connection.execute(
      `INSERT INTO profiling_columns
         (run_id, column_index, column_name, missing_count, value_count, completeness_percent)
       VALUES ${placeholders}`,
      values
    );
  }
}

async function buildDuplicateGroups(connection, runId) {
  for (const duplicate of DUPLICATE_KEYS) {
    await connection.execute(
      `INSERT INTO profiling_duplicate_groups (run_id, duplicate_type, fingerprint, member_count)
       SELECT ?, ?, ${duplicate.hashColumn}, COUNT(*)
       FROM profiling_records
       WHERE run_id = ? AND ${duplicate.hashColumn} IS NOT NULL
       GROUP BY ${duplicate.hashColumn}
       HAVING COUNT(*) > 1`,
      [runId, duplicate.type, runId]
    );
    await connection.execute(
      `INSERT INTO profiling_duplicate_members (group_id, record_id)
       SELECT g.id, r.id
       FROM profiling_duplicate_groups g
       JOIN profiling_records r
         ON r.run_id = g.run_id AND r.${duplicate.hashColumn} = g.fingerprint
       WHERE g.run_id = ? AND g.duplicate_type = ?`,
      [runId, duplicate.type]
    );
    await connection.execute(
      `UPDATE profiling_records r
       JOIN profiling_duplicate_members m ON m.record_id = r.id
       JOIN profiling_duplicate_groups g ON g.id = m.group_id
       SET r.${duplicate.flagColumn} = TRUE
       WHERE r.run_id = ? AND g.duplicate_type = ?`,
      [runId, duplicate.type]
    );
  }

  const { compareDuplicateRecords } = require('../services/profilingService');
  const [runRows] = await connection.execute(
    'SELECT options_json FROM profiling_runs WHERE id = ?',
    [runId]
  );
  let runOptions = {};
  try { runOptions = JSON.parse(runRows[0]?.options_json || '{}'); } catch {}
  const thresholds = {
    high: Number(runOptions.highConfidenceThreshold),
    medium: Number(runOptions.mediumConfidenceThreshold),
    low: Number(runOptions.lowConfidenceThreshold)
  };

  let offset = 0;
  const batchSize = 500;
  const records = [];
  while (true) {
    const [batch] = await connection.execute(
      `SELECT id, excel_row_number, normalized_values, normalized_company_hash,
              normalized_name_hash, normalized_address_hash, phone_duplicate_hash,
              email_duplicate_hash, exact_duplicate_hash
       FROM profiling_records WHERE run_id = ? ORDER BY id LIMIT ? OFFSET ?`,
      [runId, batchSize, offset]
    );
    if (!batch.length) break;
    records.push(...batch);
    offset += batch.length;
  }

  const buckets = new Map();
  const addBucket = (key, recordId) => {
    if (!key) return;
    const bucket = buckets.get(key) || new Set();
    bucket.add(recordId);
    buckets.set(key, bucket);
  };
  for (const record of records) {
    addBucket(`company:${record.normalized_company_hash}`, record.id);
    addBucket(`name:${record.normalized_name_hash}`, record.id);
    addBucket(`address:${record.normalized_address_hash}`, record.id);
    addBucket(`phone:${record.phone_duplicate_hash}`, record.id);
    addBucket(`email:${record.email_duplicate_hash}`, record.id);
  }

  const recordById = new Map(records.map((record) => [record.id, record]));

  const candidates = new Set();
  for (const record of records) {
    const keys = [
      `company:${record.normalized_company_hash}`, `name:${record.normalized_name_hash}`,
      `address:${record.normalized_address_hash}`, `phone:${record.phone_duplicate_hash}`,
      `email:${record.email_duplicate_hash}`
    ].filter((key) => !key.endsWith(':null') && !key.endsWith(':'));
    for (const key of keys) {
      for (const candidateId of buckets.get(key) || []) {
        if (candidateId !== record.id) candidates.add([record.id, candidateId].sort((a, b) => a - b).join(':'));
      }
    }
  }

  for (const pairKey of candidates) {
    const [leftId, rightId] = pairKey.split(':').map(Number);
    const left = recordById.get(leftId);
    const right = recordById.get(rightId);
    if (!left || !right) continue;
    let leftNormalized = {};
    let rightNormalized = {};
    try { leftNormalized = typeof left.normalized_values === 'string' ? JSON.parse(left.normalized_values) : (left.normalized_values || {}); } catch {}
    try { rightNormalized = typeof right.normalized_values === 'string' ? JSON.parse(right.normalized_values) : (right.normalized_values || {}); } catch {}
    const comparison = compareDuplicateRecords(
      { normalizedValues: leftNormalized },
      { normalizedValues: rightNormalized },
      thresholds
    );
    if (!comparison) continue;

    let duplicateType = 'near';
    if (comparison.label === 'Exact Match') duplicateType = 'exact';
    else if (comparison.matchingFields.includes('company')) duplicateType = 'company';
    else if (comparison.matchingFields.includes('name')) duplicateType = 'contact';
    else if (comparison.matchingFields.includes('address')) duplicateType = 'address';
    else if (comparison.matchingFields.includes('email')) duplicateType = 'email';
    else if (comparison.matchingFields.includes('phone')) duplicateType = 'phone';

    const fingerprint = pairKey;
    const [insertResult] = await connection.execute(
      `INSERT IGNORE INTO profiling_duplicate_groups
         (run_id, duplicate_type, fingerprint, member_count, confidence_score, confidence_label,
          matching_fields, different_fields, reasons, status)
       VALUES (?, ?, ?, 2, ?, ?, ?, ?, ?, 'pending')`,
      [
        runId,
        duplicateType,
        fingerprint,
        comparison.confidence,
        comparison.label,
        JSON.stringify(comparison.matchingFields),
        JSON.stringify(comparison.differentFields),
        JSON.stringify(comparison.reasons)
      ]
    );
    if (!insertResult.insertId) continue;
    await connection.execute(
      'INSERT IGNORE INTO profiling_duplicate_members (group_id, record_id) VALUES (?, ?), (?, ?)',
      [insertResult.insertId, leftId, insertResult.insertId, rightId]
    );
  }
}

async function completeRun({ runId, columns, totalRecords }) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await saveColumnSummaries(connection, runId, columns, totalRecords);
    await buildDuplicateGroups(connection, runId);
    const [rows] = await connection.execute(
      `SELECT COUNT(*) AS total_records,
              COALESCE(SUM(missing_count = 0), 0) AS complete_records,
              COALESCE(SUM(missing_count > 0), 0) AS incomplete_records,
              COALESCE(SUM(missing_count), 0) AS missing_values,
              COALESCE(SUM(invalid_phone), 0) AS invalid_phone_count,
              COALESCE(SUM(suspicious_phone), 0) AS suspicious_phone_count,
              (SELECT COUNT(DISTINCT m.record_id)
                 FROM profiling_duplicate_members m
                 JOIN profiling_duplicate_groups g ON g.id = m.group_id
                WHERE g.run_id = ?) AS duplicate_record_count,
              COALESCE(SUM(address_issue), 0) AS address_issue_count,
              COALESCE(SUM(country_inconsistent), 0) AS country_inconsistency_count
       FROM profiling_records WHERE run_id = ?`,
      [runId, runId]
    );
    const stats = rows[0];
    const totalCells = Number(stats.total_records) * columns.length;
    const overallCompleteness = totalCells
      ? Math.round(((totalCells - Number(stats.missing_values)) / totalCells) * 10000) / 100
      : 0;
    await connection.execute(
      `UPDATE profiling_runs
       SET status = 'completed', total_records = ?, complete_records = ?, incomplete_records = ?,
           missing_values = ?, invalid_phone_count = ?, suspicious_phone_count = ?,
           duplicate_record_count = ?, address_issue_count = ?, country_inconsistency_count = ?,
           column_count = ?, overall_completeness = ?, processed_records = ?, finished_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        stats.total_records,
        stats.complete_records,
        stats.incomplete_records,
        stats.missing_values,
        stats.invalid_phone_count,
        stats.suspicious_phone_count,
        stats.duplicate_record_count,
        stats.address_issue_count,
        stats.country_inconsistency_count,
        columns.length,
        overallCompleteness,
        totalRecords,
        runId
      ]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function failRun(runId, message) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute('DELETE FROM profiling_anomalies WHERE run_id = ?', [runId]);
    await connection.execute('DELETE FROM profiling_duplicate_groups WHERE run_id = ?', [runId]);
    await connection.execute('DELETE FROM profiling_columns WHERE run_id = ?', [runId]);
    await connection.execute('DELETE FROM profiling_records WHERE run_id = ?', [runId]);
    await connection.execute(
      `UPDATE profiling_runs
       SET status = 'failed', error_message = ?, finished_at = CURRENT_TIMESTAMP,
           total_records = 0, processed_records = 0
       WHERE id = ?`,
      [message.slice(0, 500), runId]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function updateRunProgress(runId, processedRecords) {
  await pool.execute(
    `UPDATE profiling_runs SET processed_records = ?
     WHERE id = ? AND status = 'processing'`,
    [processedRecords, runId]
  );
}

async function listColumnSummaries(runId, { page = 1, pageSize = 25 } = {}) {
  const [countRows] = await pool.execute(
    'SELECT COUNT(*) AS total FROM profiling_columns WHERE run_id = ?',
    [runId]
  );
  const [rows] = await pool.execute(
    `SELECT column_index, column_name, missing_count, value_count, completeness_percent
     FROM profiling_columns WHERE run_id = ? ORDER BY column_index LIMIT ? OFFSET ?`,
    [runId, pageSize, (page - 1) * pageSize]
  );
  return { columns: rows, total: countRows[0].total };
}

const issueConditions = {
  incomplete: 'missing_count > 0',
  phone: '(invalid_phone = TRUE OR suspicious_phone = TRUE)',
  duplicates: `(duplicate_exact = TRUE OR duplicate_phone = TRUE OR duplicate_email = TRUE
    OR EXISTS (
      SELECT 1 FROM profiling_duplicate_members dm
      JOIN profiling_duplicate_groups dg ON dg.id = dm.group_id
      WHERE dm.record_id = profiling_records.id AND dg.run_id = profiling_records.run_id
    ))`,
  address: 'address_issue = TRUE',
  country: 'country_inconsistent = TRUE',
  anomalies: `EXISTS (
    SELECT 1 FROM profiling_anomalies pa
    WHERE pa.run_id = profiling_records.run_id
      AND pa.excel_row_number = profiling_records.excel_row_number
  )`
};

function safeJsonValue(value, fallback) {
  if (Array.isArray(value) || typeof value === 'object') return value || fallback;
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

async function listRecordsPage(runId, { page = 1, pageSize = 25, issue = 'all' } = {}) {
  const condition = issueConditions[issue];
  const where = condition ? `run_id = ? AND ${condition}` : 'run_id = ?';
  const [countRows] = await pool.execute(
    `SELECT COUNT(*) AS total FROM profiling_records WHERE ${where}`,
    [runId]
  );
  const [records] = await pool.execute(
    `SELECT id, excel_row_number, original_values, suggestions, issues, missing_count,
            invalid_phone, suspicious_phone, address_issue, country_inconsistent,
            duplicate_exact, duplicate_phone, duplicate_email
     FROM profiling_records WHERE ${where}
     ORDER BY excel_row_number LIMIT ? OFFSET ?`,
    [runId, pageSize, (page - 1) * pageSize]
  );
  return { records, total: countRows[0].total };
}

async function getDuplicateDetails(recordIds) {
  if (!recordIds.length) return {};
  const placeholders = recordIds.map(() => '?').join(',');
  const [memberships] = await pool.execute(
    `SELECT m.record_id, g.id AS group_id, g.duplicate_type, g.member_count,
            g.confidence_score, g.confidence_label, g.matching_fields,
            g.different_fields, g.reasons, g.status, g.preferred_record_id
     FROM profiling_duplicate_members m
     JOIN profiling_duplicate_groups g ON g.id = m.group_id
     WHERE m.record_id IN (${placeholders})`,
    recordIds
  );
  if (!memberships.length) return {};
  const groupIds = [...new Set(memberships.map((item) => item.group_id))];
  const groupPlaceholders = groupIds.map(() => '?').join(',');
  const [rowNumbers] = await pool.execute(
    `SELECT group_id, record_id, excel_row_number, original_values FROM (
       SELECT m.group_id, r.id AS record_id, r.excel_row_number, r.original_values,
              ROW_NUMBER() OVER (PARTITION BY m.group_id ORDER BY r.excel_row_number) AS position
       FROM profiling_duplicate_members m
       JOIN profiling_records r ON r.id = m.record_id
       WHERE m.group_id IN (${groupPlaceholders})
     ) grouped_rows
     WHERE position <= 10
     ORDER BY group_id, excel_row_number`,
    groupIds
  );
  const rowsByGroup = new Map();
  for (const row of rowNumbers) {
    const groupRows = rowsByGroup.get(row.group_id) || [];
    groupRows.push({
      recordId: row.record_id,
      excelRowNumber: row.excel_row_number,
      originalValues: safeJsonValue(row.original_values, [])
    });
    rowsByGroup.set(row.group_id, groupRows);
  }

  const details = {};
  for (const membership of memberships) {
    const groups = details[membership.record_id] || [];
    groups.push({
      id: membership.group_id,
      type: membership.duplicate_type,
      memberCount: membership.member_count,
      rowNumbers: rowsByGroup.get(membership.group_id) || [],
      confidence: Number(membership.confidence_score || 0),
      confidenceLabel: membership.confidence_label || 'Low Confidence',
      matchingFields: safeJsonValue(membership.matching_fields, []),
      differentFields: safeJsonValue(membership.different_fields, []),
      reasons: safeJsonValue(membership.reasons, []),
      status: membership.status || 'pending',
      preferredRecordId: membership.preferred_record_id
    });
    details[membership.record_id] = groups;
  }
  return details;
}

async function getAnomalyDetails(runId, rowNumbers) {
  if (!rowNumbers.length) return {};
  const placeholders = rowNumbers.map(() => '?').join(',');
  const [rows] = await pool.execute(
    `SELECT id, excel_row_number, column_index, column_name, anomaly_type, severity,
            original_value, reason, suggested_correction, status
     FROM profiling_anomalies
     WHERE run_id = ? AND excel_row_number IN (${placeholders})
     ORDER BY excel_row_number, FIELD(severity, 'Critical', 'High', 'Medium', 'Low', 'Informational'), id`,
    [runId, ...rowNumbers]
  );
  const details = {};
  for (const row of rows) {
    const findings = details[row.excel_row_number] || [];
    findings.push({
      ...row,
      originalValue: safeJsonValue(row.original_value, null),
      suggestedCorrection: safeJsonValue(row.suggested_correction, null)
    });
    details[row.excel_row_number] = findings;
  }
  return details;
}

async function getAnomalySummary(runId) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(severity = 'Critical'), 0) AS critical,
            COALESCE(SUM(severity = 'High'), 0) AS high,
            COALESCE(SUM(severity = 'Medium'), 0) AS medium,
            COALESCE(SUM(severity = 'Low'), 0) AS low,
            COALESCE(SUM(severity = 'Informational'), 0) AS informational,
            COALESCE(SUM(status = 'pending'), 0) AS pending,
            COALESCE(SUM(status = 'exception'), 0) AS exceptions
     FROM profiling_anomalies WHERE run_id = ?`,
    [runId]
  );
  return Object.fromEntries(Object.entries(rows[0]).map(([key, value]) => [key, Number(value || 0)]));
}

async function reviewAnomaly({ userId, runId, anomalyId, action }) {
  const allowed = new Set(['accepted', 'rejected', 'dismissed', 'exception']);
  if (!allowed.has(action)) throw new Error('Choose a valid anomaly review action.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT a.id FROM profiling_anomalies a
       JOIN profiling_runs r ON r.id = a.run_id
       WHERE a.id = ? AND a.run_id = ? AND r.user_id = ?
       LIMIT 1 FOR UPDATE`,
      [anomalyId, runId, userId]
    );
    if (!rows.length) throw Object.assign(new Error('The anomaly is not available in your account.'), { status: 404 });
    await connection.execute(
      `UPDATE profiling_anomalies
       SET status = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
       WHERE id = ? AND run_id = ?`,
      [action, userId, anomalyId, runId]
    );
    await connection.execute(
      `INSERT INTO profiling_anomaly_audit (anomaly_id, user_id, action, details_json)
       VALUES (?, ?, ?, ?)`,
      [anomalyId, userId, action, JSON.stringify({ runId })]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function markInterruptedRuns() {
  await pool.execute(
    `UPDATE profiling_runs
     SET status = 'failed', error_message = 'Profiling was interrupted by a server restart. Run it again.',
         finished_at = CURRENT_TIMESTAMP
     WHERE status IN ('queued', 'processing')`
  );
}

async function reviewDuplicateGroup({ userId, runId, groupId, action, preferredRecordId = null }) {
  const allowed = new Set(['confirmed', 'not_duplicate', 'keep_both', 'preferred_master']);
  if (!allowed.has(action)) throw new Error('Choose a valid duplicate review action.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [groups] = await connection.execute(
      'SELECT id, preferred_record_id FROM profiling_duplicate_groups WHERE id = ? AND run_id = ? LIMIT 1',
      [groupId, runId]
    );
    if (!groups.length) throw Object.assign(new Error('The duplicate group is not available.'), { status: 404 });

    if (preferredRecordId !== null) {
      const [members] = await connection.execute(
        'SELECT record_id FROM profiling_duplicate_members WHERE group_id = ? AND record_id = ? LIMIT 1',
        [groupId, preferredRecordId]
      );
      if (!members.length) throw Object.assign(new Error('Choose one of the records in this duplicate group.'), { status: 400 });
    }

    const status = action === 'preferred_master' ? 'confirmed' : action;
    await connection.execute(
      `UPDATE profiling_duplicate_groups
       SET status = ?, preferred_record_id = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
       WHERE id = ? AND run_id = ?`,
      [status, preferredRecordId, userId, groupId, runId]
    );
    await connection.execute(
      `INSERT INTO profiling_duplicate_audit
         (group_id, user_id, action, preferred_record_id, details_json)
       VALUES (?, ?, ?, ?, ?)`,
      [groupId, userId, action, preferredRecordId, JSON.stringify({ runId })]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  getMissingProfilingTables,
  listSources,
  listRecentRuns,
  createRun,
  getRunForUser,
  markRunProcessing,
  insertRecords,
  insertAdditionalAnomalies,
  updateProcessedCount,
  updateRunProgress,
  completeRun,
  failRun,
  listColumnSummaries,
  listRecordsPage,
  getDuplicateDetails,
  getAnomalyDetails,
  getAnomalySummary,
  reviewAnomaly,
  reviewDuplicateGroup,
  markInterruptedRuns
};
