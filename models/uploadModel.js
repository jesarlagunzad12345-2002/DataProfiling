const { pool } = require('../config/database');

const FILE_STORAGE_COLUMNS = [
  ['uploads', 'storage_provider'],
  ['uploads', 'blob_pathname'],
  ['uploads', 'content_type'],
  ['manipulation_jobs', 'storage_provider'],
  ['manipulation_jobs', 'blob_pathname'],
  ['manipulation_jobs', 'content_type'],
  ['manipulation_jobs', 'file_size'],
  ['excel_exports', 'storage_provider'],
  ['excel_exports', 'blob_pathname'],
  ['excel_exports', 'content_type'],
  ['excel_exports', 'file_size']
];

function escapeLike(value) {
  return value.replace(/[!%_]/g, '!$&');
}

async function createUpload(connection, {
  userId,
  originalName,
  storedName,
  extension,
  size,
  storageProvider = 'local',
  blobPathname = null,
  contentType = null,
  worksheets,
  submissionToken
}) {
  const [uploadResult] = await connection.execute(
    `INSERT INTO uploads
       (user_id, original_name, stored_name, file_extension, file_size,
        storage_provider, blob_pathname, content_type, submission_token)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      originalName,
      storedName,
      extension,
      size,
      storageProvider,
      blobPathname,
      contentType,
      submissionToken
    ]
  );
  const uploadId = uploadResult.insertId;
  for (const [worksheetIndex, worksheet] of worksheets.entries()) {
    await connection.execute(
      `INSERT INTO worksheets (upload_id, worksheet_index, worksheet_name, row_count, column_count)
       VALUES (?, ?, ?, ?, ?)`,
      [uploadId, worksheetIndex, worksheet.name, worksheet.rowCount, worksheet.columnCount]
    );
  }
  return uploadId;
}

async function getUploadIdBySubmissionToken(userId, submissionToken) {
  const [uploads] = await pool.execute(
    'SELECT id FROM uploads WHERE user_id = ? AND submission_token = ? LIMIT 1',
    [userId, submissionToken]
  );
  return uploads[0] ? uploads[0].id : null;
}

async function getUploadIdempotencySchemaIssues() {
  const [columns, indexes] = await Promise.all([
    pool.execute(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'uploads'
         AND COLUMN_NAME = 'submission_token'`
    ),
    pool.execute(
      `SELECT INDEX_NAME FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'uploads'
         AND INDEX_NAME = 'uq_uploads_user_submission_token' AND NON_UNIQUE = 0
       GROUP BY INDEX_NAME`
    )
  ]);
  const issues = [];
  if (!columns[0].length) issues.push('uploads.submission_token');
  if (!indexes[0].length) issues.push('uq_uploads_user_submission_token');
  return issues;
}

async function listUploadsForUser(userId, { page = 1, pageSize = 10, search = '' } = {}) {
  const offset = (page - 1) * pageSize;
  const like = `%${escapeLike(search)}%`;
  const [uploads] = await pool.execute(
    `SELECT u.id, u.original_name, u.file_extension, u.file_size, u.uploaded_at,
            COUNT(w.id) AS worksheet_count,
            COALESCE(SUM(w.row_count), 0) AS total_rows
     FROM uploads u
     LEFT JOIN worksheets w ON w.upload_id = u.id
     WHERE u.user_id = ? AND u.original_name LIKE ? ESCAPE '!'
     GROUP BY u.id
     ORDER BY u.uploaded_at DESC, u.id DESC
     LIMIT ? OFFSET ?`,
    [userId, like, pageSize, offset]
  );
  const [countRows] = await pool.execute(
    "SELECT COUNT(*) AS total FROM uploads WHERE user_id = ? AND original_name LIKE ? ESCAPE '!'",
    [userId, like]
  );
  return { uploads, total: countRows[0].total };
}

async function getUploadForUser(userId, uploadId) {
  const [uploads] = await pool.execute(
    `SELECT id, user_id, original_name, stored_name, file_extension, file_size,
            storage_provider, blob_pathname, content_type, uploaded_at
     FROM uploads WHERE id = ? AND user_id = ? LIMIT 1`,
    [uploadId, userId]
  );
  if (!uploads[0]) return null;
  const [worksheets] = await pool.execute(
    `SELECT worksheet_index, worksheet_name AS name, row_count AS rowCount,
            column_count AS columnCount
     FROM worksheets WHERE upload_id = ? ORDER BY worksheet_index`,
    [uploadId]
  );
  return { ...uploads[0], worksheets };
}

async function getFileStorageSchemaIssues() {
  const [rows] = await pool.execute(
    `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name
     FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND (TABLE_NAME, COLUMN_NAME) IN (${FILE_STORAGE_COLUMNS.map(() => '(?, ?)').join(', ')})`,
    FILE_STORAGE_COLUMNS.flat()
  );
  const present = new Set(rows.map((row) =>
    `${String(row.table_name).toLowerCase()}.${String(row.column_name).toLowerCase()}`
  ));
  return FILE_STORAGE_COLUMNS
    .map(([table, column]) => `${table}.${column}`)
    .filter((name) => !present.has(name));
}

async function getDashboardSummary(userId) {
  const [rows] = await pool.execute(
    `SELECT COUNT(DISTINCT u.id) AS upload_count,
            COALESCE(SUM(w.row_count), 0) AS row_count,
            COALESCE(SUM(w.column_count), 0) AS column_count
     FROM uploads u
     LEFT JOIN worksheets w ON w.upload_id = u.id
     WHERE u.user_id = ?`,
    [userId]
  );
  return rows[0];
}

module.exports = {
  createUpload,
  getUploadIdBySubmissionToken,
  getUploadIdempotencySchemaIssues,
  listUploadsForUser,
  getUploadForUser,
  getFileStorageSchemaIssues,
  getDashboardSummary
};