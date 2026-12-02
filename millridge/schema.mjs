/**
 * Mill Ridge CRM tables (2 December 2026: "build the clients CRM next"; "Manage Clients - pipeline,
 * engagement, content, campaigns, customer profile, buying preferences, demographic data, linkedin, insta").
 *
 * Every table is prefixed mr_ and is read and written only through millridge/router.mjs, behind a
 * session token. Nothing else on the server touches them.
 */
export const TABLES = [
  `CREATE TABLE IF NOT EXISTS mr_sessions (
    token_hash CHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL,
    expires_at DATETIME NOT NULL,
    KEY idx_mr_sess_user (user_id),
    KEY idx_mr_sess_exp (expires_at)
  )`,
  `CREATE TABLE IF NOT EXISTS mr_clients (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(200) NOT NULL,
    company VARCHAR(200), title VARCHAR(120), email VARCHAR(254), phone VARCHAR(40),
    country VARCHAR(80), region VARCHAR(80), city VARCHAR(80),
    segment VARCHAR(20), stage VARCHAR(20) NOT NULL DEFAULT 'lead', owner_user VARCHAR(64), source VARCHAR(120),
    linkedin_url VARCHAR(300), instagram VARCHAR(60), website VARCHAR(300),
    tags TEXT, prefs TEXT, demographics TEXT, notes TEXT,
    last_contact DATE,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL,
    KEY idx_mr_cl_stage (stage), KEY idx_mr_cl_name (name)
  )`,
  `CREATE TABLE IF NOT EXISTS mr_interactions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    at DATE NOT NULL, kind VARCHAR(20) NOT NULL, direction VARCHAR(8),
    summary TEXT NOT NULL, stallion_id VARCHAR(20), content_id INT, campaign_id INT,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    KEY idx_mr_int_client (client_id), KEY idx_mr_int_at (at)
  )`,
  `CREATE TABLE IF NOT EXISTS mr_deals (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL, stallion_id VARCHAR(20) NOT NULL,
    mare_name VARCHAR(120), mare_ref VARCHAR(200), season SMALLINT,
    stage VARCHAR(20) NOT NULL DEFAULT 'prospect', fee INT, notes TEXT,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL,
    KEY idx_mr_deal_client (client_id), KEY idx_mr_deal_stallion (stallion_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mr_campaigns (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(200) NOT NULL, channel VARCHAR(20), stallion_id VARCHAR(20),
    status VARCHAR(20) NOT NULL DEFAULT 'planned', starts DATE, ends DATE, goal VARCHAR(300), notes TEXT,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mr_campaign_clients (
    campaign_id INT NOT NULL, client_id INT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'targeted',
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL,
    PRIMARY KEY (campaign_id, client_id), KEY idx_mr_cc_client (client_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mr_content (
    id INT AUTO_INCREMENT PRIMARY KEY,
    title VARCHAR(200) NOT NULL, kind VARCHAR(20), channel VARCHAR(20), url VARCHAR(500),
    stallion_id VARCHAR(20), campaign_id INT, published_at DATE, reach INT, engagement INT, notes TEXT,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL
  )`,
];
