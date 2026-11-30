const { pool } = require('../config/database');

const REQUIRED_TABLES = {
  column_mapping_configs: [
    'user_id',
    'header_signature',
    'source_headers_json',
    'mappings_json',
    'created_at',
    'updated_at'
  ],
  column_mapping_audit: [
    'user_id',
    'header_signature',
    'source_headers_json',
    'mappings_json',
    'action',
    'created_at'
  ]
};

async function getMappingSchemaIssues() {
  const [tables] = await pool.execute(
    `SELECT TABLE_NAME AS table_name
     FROM information_schema.tables
     WHERE table_schema = DATABASE()
       AND table_name IN ('column_mapping_configs', 'column_mapping_audit')`
  );
  const existingTables = new Set(tables.map((row) => String(row.table_name).toLowerCase()));
  const issues = [];
  for (const [tableName, requiredColumns] of Object.entries(REQUIRED_TABLES)) {
    if (!existingTables.has(tableName)) {
      issues.push(tableName);
      continue;
    }
    const [columns] = await pool.execute(
      `SELECT COLUMN_NAME AS column_name
       FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ?`,
      [tableName]
    );
    const existingColumns = new Set(columns.map((row) => String(row.column_name).toLowerCase()));
    issues.push(...requiredColumns
      .filter((column) => !existingColumns.has(column))
      .map((column) => `${tableName}.${column}`));
  }
  return issues;
}

async function listRecentMappingsForUser(userId, limit = 50) {
  const [rows] = await pool.execute(
    `SELECT header_signature, source_headers_json, mappings_json, updated_at
     FROM column_mapping_configs
     WHERE user_id = ?
     ORDER BY updated_at DESC, id DESC
     LIMIT ?`,
    [userId, limit]
  );
  return rows;
}

async function saveApprovedMapping({ userId, headerSignature, sourceHeaders, mappings }) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const headersJson = JSON.stringify(sourceHeaders);
    const mappingsJson = JSON.stringify(mappings);
    const [result] = await connection.execute(
      `INSERT INTO column_mapping_configs
         (user_id, header_signature, source_headers_json, mappings_json)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         source_headers_json = VALUES(source_headers_json),
         mappings_json = VALUES(mappings_json),
         updated_at = CURRENT_TIMESTAMP`,
      [userId, headerSignature, headersJson, mappingsJson]
    );
    await connection.execute(
      `INSERT INTO column_mapping_audit
         (user_id, header_signature, source_headers_json, mappings_json, action)
       VALUES (?, ?, ?, ?, 'approved')`,
      [userId, headerSignature, headersJson, mappingsJson]
    );
    await connection.commit();
    return result.insertId;
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error('Column mapping transaction rollback failed:', rollbackError.code || rollbackError.message);
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function getApprovedMappingForUser(userId, headerSignature) {
  const [rows] = await pool.execute(
    `SELECT source_headers_json, mappings_json, updated_at
     FROM column_mapping_configs
     WHERE user_id = ? AND header_signature = ?
     LIMIT 1`,
    [userId, headerSignature]
  );
  return rows[0] || null;
}

module.exports = {
  getMappingSchemaIssues,
  listRecentMappingsForUser,
  saveApprovedMapping,
  getApprovedMappingForUser
};
