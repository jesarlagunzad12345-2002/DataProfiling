USE data_profiling_platform;

ALTER TABLE uploads
  ADD COLUMN storage_provider ENUM('local', 'vercel_blob') NOT NULL DEFAULT 'local'
    AFTER file_size,
  ADD COLUMN blob_pathname VARCHAR(512) NULL AFTER storage_provider,
  ADD COLUMN content_type VARCHAR(128) NULL AFTER blob_pathname;

ALTER TABLE manipulation_jobs
  ADD COLUMN storage_provider ENUM('local', 'vercel_blob') NOT NULL DEFAULT 'local'
    AFTER working_name,
  ADD COLUMN blob_pathname VARCHAR(512) NULL AFTER storage_provider,
  ADD COLUMN content_type VARCHAR(128) NULL AFTER blob_pathname,
  ADD COLUMN file_size BIGINT UNSIGNED NULL AFTER content_type;

ALTER TABLE excel_exports
  ADD COLUMN storage_provider ENUM('local', 'vercel_blob') NOT NULL DEFAULT 'local'
    AFTER stored_name,
  ADD COLUMN blob_pathname VARCHAR(512) NULL AFTER storage_provider,
  ADD COLUMN content_type VARCHAR(128) NULL AFTER blob_pathname,
  ADD COLUMN file_size BIGINT UNSIGNED NULL AFTER content_type;
