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
    last_contact DATE, is_example TINYINT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL,
    KEY idx_mr_cl_stage (stage), KEY idx_mr_cl_name (name)
  )`,
  `CREATE TABLE IF NOT EXISTS mr_interactions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    at DATE NOT NULL, kind VARCHAR(20) NOT NULL, direction VARCHAR(8),
    summary TEXT NOT NULL, stallion_id VARCHAR(20), content_id INT, campaign_id INT,
    is_example TINYINT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    KEY idx_mr_int_client (client_id), KEY idx_mr_int_at (at)
  )`,
  `CREATE TABLE IF NOT EXISTS mr_deals (
    id INT AUTO_INCREMENT PRIMARY KEY,
    title VARCHAR(200), type VARCHAR(20) NOT NULL DEFAULT 'season',
    client_id INT NOT NULL, stallion_id VARCHAR(20), mare_id INT,
    mare_name VARCHAR(120), mare_ref VARCHAR(200), season SMALLINT,
    stage VARCHAR(20) NOT NULL DEFAULT 'lead', value INT, probability TINYINT,
    expected_close DATE, closed_at DATE, owner_user VARCHAR(64), notes TEXT,
    is_example TINYINT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL,
    KEY idx_mr_deal_client (client_id), KEY idx_mr_deal_stallion (stallion_id), KEY idx_mr_deal_stage (stage)
  )`,
  `CREATE TABLE IF NOT EXISTS mr_campaigns (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(200) NOT NULL, channel VARCHAR(20), stallion_id VARCHAR(20),
    status VARCHAR(20) NOT NULL DEFAULT 'planned', starts DATE, ends DATE, goal VARCHAR(300), notes TEXT,
    is_example TINYINT NOT NULL DEFAULT 0,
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
    is_example TINYINT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mr_mares (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(120) NOT NULL, yob SMALLINT, colour VARCHAR(20), sire VARCHAR(120), dam VARCHAR(120), damsire VARCHAR(120),
    client_id INT, status VARCHAR(20) NOT NULL DEFAULT 'open',
    covered_by VARCHAR(20), covered_by_name VARCHAR(120), cover_date DATE, due_date DATE,
    location VARCHAR(80), boarding_rate INT, notes TEXT,
    is_example TINYINT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL,
    KEY idx_mr_mare_client (client_id), KEY idx_mr_mare_status (status)
  )`,
  `CREATE TABLE IF NOT EXISTS mr_tasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    title VARCHAR(200) NOT NULL, client_id INT, deal_id INT, due_at DATE, done TINYINT NOT NULL DEFAULT 0, done_at DATETIME,
    owner_user VARCHAR(64), notes TEXT,
    is_example TINYINT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL, created_by VARCHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL,
    KEY idx_mr_task_due (due_at)
  )`,
  // One row: whether the example records have been put in. Once in, never again, so an example the
  // team deletes stays deleted.
  `CREATE TABLE IF NOT EXISTS mr_meta (k VARCHAR(40) PRIMARY KEY, v VARCHAR(200))`,
  // Our Breeders: each horse by our stallions held against the breeder (a client) who bred it, from the US results.
  `CREATE TABLE IF NOT EXISTS mr_breeder_horses (
    client_id INT NOT NULL, horse VARCHAR(120) NOT NULL, stallion VARCHAR(120), dam VARCHAR(120), yob SMALLINT, sex VARCHAR(2),
    race_date DATE NOT NULL, track VARCHAR(60), track_name VARCHAR(80), race_number SMALLINT NOT NULL, race_type VARCHAR(160),
    finish SMALLINT, field_size SMALLINT, speed_figure SMALLINT, source VARCHAR(60), created_at DATETIME NOT NULL,
    PRIMARY KEY (client_id, horse, race_date, race_number), KEY idx_mr_bh_horse (horse)
  )`,
  // Our Owners: the horses by our stallions kept against their owner (a client on the Our Owners list).
  `CREATE TABLE IF NOT EXISTS mr_owner_horses (
    client_id INT NOT NULL, horse VARCHAR(120) NOT NULL, stallion VARCHAR(120), dam VARCHAR(120), yob SMALLINT, sex VARCHAR(2),
    race_date DATE NOT NULL, track VARCHAR(60), track_name VARCHAR(80), race_number SMALLINT NOT NULL, race_type VARCHAR(160),
    finish SMALLINT, field_size SMALLINT, speed_figure SMALLINT, source VARCHAR(60), created_at DATETIME NOT NULL,
    PRIMARY KEY (client_id, horse, race_date, race_number), KEY idx_mr_oh_horse (horse)
  )`,
  // The team's own word on a horse or a mare (10 Dec 2026, Winchell: "add a section to maintain a part on the horse profile of %
  // ownership and partners"; "a "Historic Mares" or Archive section"): its status now (a horse owned, sold, retired; a mare in
  // the band, retired, moved on), the farm's share, the partners with theirs, notes. Keyed by the site's id for it.
  `CREATE TABLE IF NOT EXISTS mr_horse_records (
    kind VARCHAR(10) NOT NULL, horse_key VARCHAR(120) NOT NULL, name VARCHAR(120),
    status VARCHAR(20), own_share DECIMAL(6,3), partners TEXT, notes TEXT,
    updated_at DATETIME NOT NULL, updated_by VARCHAR(64) NOT NULL,
    PRIMARY KEY (kind, horse_key)
  )`,
  // The Mill Ridge team: who may sign in, and who may manage the team and delete clients.
  `CREATE TABLE IF NOT EXISTS mr_members (
    user_id VARCHAR(64) PRIMARY KEY, role VARCHAR(10) NOT NULL DEFAULT 'member',
    added_at DATETIME NOT NULL, added_by VARCHAR(64) NOT NULL
  )`,
];

/** Columns added after the first release: [table, column, definition]. Added on start when missing. */
export const ADDED_COLUMNS = [
  ["mr_tasks", "source_key", "VARCHAR(160) NULL UNIQUE"],
  ["mr_mares", "pedigree_ref", "VARCHAR(40) NULL"],
];
