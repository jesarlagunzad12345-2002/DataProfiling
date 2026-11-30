USE data_profiling_platform;

CREATE TABLE IF NOT EXISTS profiling_anomalies (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  run_id BIGINT UNSIGNED NOT NULL,
  excel_row_number INT UNSIGNED NOT NULL,
  column_index INT UNSIGNED NULL,
  column_name VARCHAR(255) NOT NULL,
  anomaly_type VARCHAR(64) NOT NULL,
  severity ENUM('Critical', 'High', 'Medium', 'Low', 'Informational') NOT NULL,
  original_value JSON NOT NULL,
  reason VARCHAR(500) NOT NULL,
  suggested_correction JSON NULL,
  status ENUM('pending', 'accepted', 'rejected', 'dismissed', 'exception') NOT NULL DEFAULT 'pending',
  reviewed_by BIGINT UNSIGNED NULL,
  reviewed_at TIMESTAMP NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_profile_anomalies_run_severity (run_id, severity, status),
  KEY idx_profile_anomalies_run_row (run_id, excel_row_number),
  KEY idx_profile_anomalies_run_status (run_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS profiling_anomaly_audit (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  anomaly_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  action ENUM('accepted', 'rejected', 'dismissed', 'exception') NOT NULL,
  details_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_anomaly_audit_finding_created (anomaly_id, created_at),
  KEY idx_anomaly_audit_user_created (user_id, created_at)
) ENGINE=InnoDB;
