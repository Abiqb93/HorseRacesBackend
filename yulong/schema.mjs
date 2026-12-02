/**
 * Yulong Racing Analytics tables. Every table is prefixed yl_ and is read and written only through
 * yulong/router.mjs, behind a session token. Nothing else on the server touches them.
 */
export const TABLES = [
  `CREATE TABLE IF NOT EXISTS yl_sessions (
    token_hash CHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL,
    expires_at DATETIME NOT NULL,
    KEY idx_yl_sess_user (user_id),
    KEY idx_yl_sess_exp (expires_at)
  )`,
  `CREATE TABLE IF NOT EXISTS yl_members (
    user_id VARCHAR(64) PRIMARY KEY,
    role VARCHAR(10) NOT NULL DEFAULT 'member',
    added_at DATETIME NOT NULL,
    added_by VARCHAR(64) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS yl_horses (
    horse_code VARCHAR(20) PRIMARY KEY,
    horse_name VARCHAR(120) NOT NULL,
    stage VARCHAR(20),
    updated_at DATETIME NOT NULL,
    updated_by VARCHAR(64) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS yl_care_log (
    id INT AUTO_INCREMENT PRIMARY KEY,
    horse_code VARCHAR(20) NOT NULL,
    at DATE NOT NULL,
    kind VARCHAR(12) NOT NULL,
    text TEXT NOT NULL,
    created_at DATETIME NOT NULL,
    created_by VARCHAR(64) NOT NULL,
    KEY idx_yl_log_horse (horse_code, at)
  )`,
];
