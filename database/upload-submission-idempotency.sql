USE data_profiling_platform;

ALTER TABLE uploads
  ADD COLUMN submission_token CHAR(36) NULL AFTER file_size,
  ADD UNIQUE KEY uq_uploads_user_submission_token (user_id, submission_token);
