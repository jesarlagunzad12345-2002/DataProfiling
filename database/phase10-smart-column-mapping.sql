USE data_profiling_platform;

CREATE TABLE IF NOT EXISTS column_mapping_configs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  header_signature CHAR(64) NOT NULL,
  source_headers_json JSON NOT NULL,
  mappings_json JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_column_mapping_user_signature (user_id, header_signature),
  KEY idx_column_mapping_user_updated (user_id, updated_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS column_mapping_audit (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  header_signature CHAR(64) NOT NULL,
  source_headers_json JSON NOT NULL,
  mappings_json JSON NOT NULL,
  action ENUM('approved') NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_column_mapping_audit_history (user_id, header_signature, created_at)
) ENGINE=InnoDB;

ALTER TABLE excel_exports
  MODIFY COLUMN export_type ENUM('complete', 'incomplete', 'cleaned', 'original', 'standard') NOT NULL;
