const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const { CURATED_BOOKS, TECH_BOOK_COVERS } = require('./curatedBooks');
const { SCHOOL_K12_BOOKS } = require('./schoolBooks');
require('dotenv').config({ path: path.join(__dirname, '.env') });

let mysqlPool = null;
let sqliteDb = null;
let activeDbType = null;
let dbStatusMessage = '';

// Support individual env vars or single-connection DATABASE_URL / MYSQL_URL
let DB_HOST = process.env.DB_HOST || 'localhost';
let DB_PORT = parseInt(process.env.DB_PORT || '3306', 10);
let DB_USER = process.env.DB_USER || 'root';
let DB_PASSWORD = process.env.DB_PASSWORD || '';
let DB_NAME = process.env.DB_NAME || 'hs_library';

const rawDbUrl = process.env.DATABASE_URL || process.env.MYSQL_URL || process.env.CLEARDB_DATABASE_URL;
if (rawDbUrl && typeof rawDbUrl === 'string' && (rawDbUrl.startsWith('mysql://') || rawDbUrl.startsWith('mysql:'))) {
    try {
        const parsed = new URL(rawDbUrl);
        DB_HOST = parsed.hostname;
        DB_PORT = parsed.port ? parseInt(parsed.port, 10) : 3306;
        DB_USER = decodeURIComponent(parsed.username || 'root');
        DB_PASSWORD = decodeURIComponent(parsed.password || '');
        if (parsed.pathname && parsed.pathname.length > 1) {
            DB_NAME = parsed.pathname.substring(1).split('?')[0];
        }
    } catch (e) {
        console.warn('[HS Library DB] Failed to parse DATABASE_URL as URL:', e.message);
    }
}

/**
 * Resolve SQLite persistent file path across platforms
 */
function resolveSqlitePath() {
    if (process.env.SQLITE_PATH && process.env.SQLITE_PATH.trim()) {
        return process.env.SQLITE_PATH.trim();
    }
    if (process.env.DATA_DIR && process.env.DATA_DIR.trim()) {
        const dir = process.env.DATA_DIR.trim();
        try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
        return path.join(dir, `${DB_NAME}.db`);
    }
    if (fs.existsSync('/var/data')) {
        // Standard Render Persistent Disk mount path
        return path.join('/var/data', `${DB_NAME}.db`);
    }
    if (fs.existsSync('/data')) {
        return path.join('/data', `${DB_NAME}.db`);
    }
    if (process.env.VERCEL) {
        return path.join('/tmp', `${DB_NAME}.db`);
    }
    return path.join(__dirname, `${DB_NAME}.db`);
}

const BASELINE_FMEA_SEED = [
    ['Account loss on Render free-tier restart', 'Existing users cannot log in repeatedly', 'Ephemeral filesystem resets local SQLite file', 'Authentication', 'POST /api/auth/login', 9, 8, 6, 432, 'Configured cloud MySQL DATABASE_URL + /var/data disk detection', 9, 1, 2, 18, 'Mitigated'],
    ['SQLite crash on undefined parameters', 'API returns 500 error on optional inputs', 'node:sqlite rejects JS undefined in prepare().run()', 'Database', 'db.query & db.transaction', 8, 7, 5, 280, 'Sanitized all undefined params to NULL in db.js', 8, 1, 1, 8, 'Mitigated'],
    ['Bug filter case/underscore mismatch', 'Status filter returns 0 bugs when records exist', 'UI sent in_progress while DB stored In Progress', 'Bug Tracker', 'GET /api/bugs', 6, 8, 6, 288, 'Normalized query filters using LOWER() and underscore mapping', 6, 1, 1, 6, 'Mitigated'],
    ['Double issue or partial stock update', 'Two patrons hold same copy; stock out of sync', 'Sequential non-atomic queries without rollback', 'Circulation', 'POST /api/issues', 9, 5, 6, 270, 'Atomic db.transaction() with available_copies lock check', 9, 1, 1, 9, 'Mitigated'],
    ['Invalid ISBN or publication year saved', 'Catalog sorting and bibliographic lookups fail', 'Unchecked user text input submitted directly', 'Books Catalog', 'POST /api/books', 6, 7, 6, 252, 'Poka-Yoke ISBN-10/13 checksum & boundary validation', 6, 1, 2, 12, 'Mitigated'],
    ['Missing audit trail of mutations', 'Unable to trace record edits or deletions', 'No audit_logs table or action hooks existed', 'Audit Logs', 'GET /api/audit-logs', 7, 8, 7, 392, 'Added indexed audit_logs table and logAudit() middleware hooks', 7, 1, 2, 14, 'Mitigated']
];

/**
 * Initialize database connection and run safe multi-library migrations
 */
async function initDatabase() {
    // 1. Attempt MySQL connection (unless FORCE_SQLITE is set for isolated testing)
    if (process.env.FORCE_SQLITE !== 'true') {
        try {
            const mysql = require('mysql2/promise');
            const testConn = await mysql.createConnection({
                host: DB_HOST,
                port: DB_PORT,
                user: DB_USER,
                password: DB_PASSWORD,
                connectTimeout: 2500
            });

            await testConn.query(`CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
            await testConn.end();

            mysqlPool = mysql.createPool({
                host: DB_HOST,
                port: DB_PORT,
                user: DB_USER,
                password: DB_PASSWORD,
                database: DB_NAME,
                waitForConnections: true,
                connectionLimit: 10,
                queueLimit: 0
            });

            activeDbType = 'mysql';
            dbStatusMessage = `Connected to MySQL database [${DB_NAME}] on ${DB_HOST}:${DB_PORT}`;
            console.log(`[HS Library DB] ${dbStatusMessage}`);

            // Ensure multi-tenant MySQL tables and migrations exist
            await runMySQLMigrations();
            return;
        } catch (mysqlErr) {
            console.warn(`[HS Library DB] MySQL not reachable on ${DB_HOST}:${DB_PORT} (${mysqlErr.code || mysqlErr.message}).`);
            console.log(`[HS Library DB] Activating persistent zero-config Relational SQLite engine for zero-downtime operation.`);
        }
    }

    // 2. Fallback to Node.js built-in SQLite engine
    try {
        const { DatabaseSync } = require('node:sqlite');
        const dbPath = resolveSqlitePath();
        const dbDir = path.dirname(dbPath);
        if (!fs.existsSync(dbDir)) {
            try { fs.mkdirSync(dbDir, { recursive: true }); } catch (e) {}
        }

        sqliteDb = new DatabaseSync(dbPath);
        sqliteDb.exec('PRAGMA foreign_keys = ON;');
        sqliteDb.exec('PRAGMA journal_mode = WAL;');
        sqliteDb.exec('PRAGMA synchronous = NORMAL;');

        activeDbType = 'sqlite';
        dbStatusMessage = `Operating in persistent SQLite mode [${dbPath}]. Fully persistent and transactional.`;
        console.log(`[HS Library DB] ${dbStatusMessage}`);

        // Ensure multi-tenant SQLite tables and migrations exist
        runSQLiteMigrations();
    } catch (sqliteErr) {
        console.error('[HS Library DB] Fatal: Unable to initialize any database engine:', sqliteErr);
        throw sqliteErr;
    }
}

/**
 * Run safe multi-tenant migrations in MySQL
 */
async function runMySQLMigrations() {
    // 1. Libraries table
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS libraries (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(255) NOT NULL UNIQUE,
            status VARCHAR(30) NOT NULL DEFAULT 'active',
            address TEXT DEFAULT NULL,
            contact_email VARCHAR(255) DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_libraries_name (name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    const [libTableCols] = await mysqlPool.query(`
        SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'libraries'
    `, [DB_NAME]);
    const libTableColNames = libTableCols.map(c => c.COLUMN_NAME);
    if (!libTableColNames.includes('status')) {
        await mysqlPool.query(`ALTER TABLE libraries ADD COLUMN status VARCHAR(30) NOT NULL DEFAULT 'active' AFTER name`);
    }
    if (!libTableColNames.includes('address')) {
        await mysqlPool.query(`ALTER TABLE libraries ADD COLUMN address TEXT DEFAULT NULL AFTER status`);
    }
    if (!libTableColNames.includes('contact_email')) {
        await mysqlPool.query(`ALTER TABLE libraries ADD COLUMN contact_email VARCHAR(255) DEFAULT NULL AFTER address`);
    }

    // 2. Librarians / Users table (multi-role: super_admin, library_owner, librarian, student)
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS librarians (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL,
            name VARCHAR(255) NOT NULL,
            email VARCHAR(255) NOT NULL UNIQUE,
            password_hash VARCHAR(255) NOT NULL,
            phone VARCHAR(50) DEFAULT NULL,
            role VARCHAR(50) NOT NULL DEFAULT 'librarian',
            student_ref_id INT DEFAULT NULL,
            is_active TINYINT(1) NOT NULL DEFAULT 1,
            last_login_at DATETIME DEFAULT NULL,
            reset_token_hash VARCHAR(255) DEFAULT NULL,
            reset_token_expires DATETIME DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT fk_librarians_library FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE,
            INDEX idx_librarians_email (email),
            INDEX idx_librarians_library (library_id),
            INDEX idx_librarians_reset_token (reset_token_hash)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    const [libCols] = await mysqlPool.query(`
        SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS 
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'librarians'
    `, [DB_NAME]);
    const libColNames = libCols.map(c => c.COLUMN_NAME);
    if (!libColNames.includes('student_ref_id')) {
        await mysqlPool.query(`ALTER TABLE librarians ADD COLUMN student_ref_id INT DEFAULT NULL AFTER role`);
    }
    if (!libColNames.includes('is_active')) {
        await mysqlPool.query(`ALTER TABLE librarians ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1 AFTER student_ref_id`);
    }
    if (!libColNames.includes('last_login_at')) {
        await mysqlPool.query(`ALTER TABLE librarians ADD COLUMN last_login_at DATETIME DEFAULT NULL AFTER is_active`);
    }
    if (!libColNames.includes('reset_token_hash')) {
        await mysqlPool.query(`ALTER TABLE librarians ADD COLUMN reset_token_hash VARCHAR(255) DEFAULT NULL AFTER role`);
    }
    if (!libColNames.includes('reset_token_expires')) {
        await mysqlPool.query(`ALTER TABLE librarians ADD COLUMN reset_token_expires DATETIME DEFAULT NULL AFTER reset_token_hash`);
    }

    // 3. Books table
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS books (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL DEFAULT 1,
            title VARCHAR(255) NOT NULL,
            author VARCHAR(255) NOT NULL,
            category VARCHAR(100) NOT NULL,
            language VARCHAR(50) NOT NULL DEFAULT 'English',
            isbn VARCHAR(50) DEFAULT NULL,
            shelf VARCHAR(50) DEFAULT 'Main Stack A-1',
            publication_year INT DEFAULT 2023,
            cover_image TEXT DEFAULT NULL,
            description TEXT DEFAULT NULL,
            status ENUM('available', 'issued') NOT NULL DEFAULT 'available',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_books_library (library_id),
            INDEX idx_books_status (library_id, status),
            INDEX idx_books_language (library_id, language)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Check if books has library_id, language, cover_image, description columns
    const [bookCols] = await mysqlPool.query(`
        SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS 
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'books'
    `, [DB_NAME]);
    const colNames = bookCols.map(c => c.COLUMN_NAME);

    if (!colNames.includes('library_id')) {
        await mysqlPool.query(`ALTER TABLE books ADD COLUMN library_id INT NOT NULL DEFAULT 1 AFTER id`);
        await mysqlPool.query(`CREATE INDEX idx_books_library ON books(library_id)`);
    }
    if (!colNames.includes('language')) {
        await mysqlPool.query(`ALTER TABLE books ADD COLUMN language VARCHAR(50) NOT NULL DEFAULT 'English' AFTER category`);
        await mysqlPool.query(`CREATE INDEX idx_books_language ON books(library_id, language)`);
    }
    if (!colNames.includes('cover_image')) {
        await mysqlPool.query(`ALTER TABLE books ADD COLUMN cover_image TEXT DEFAULT NULL AFTER publication_year`);
    }
    if (!colNames.includes('description')) {
        await mysqlPool.query(`ALTER TABLE books ADD COLUMN description TEXT DEFAULT NULL AFTER cover_image`);
    }
    if (!colNames.includes('publisher')) {
        await mysqlPool.query(`ALTER TABLE books ADD COLUMN publisher VARCHAR(255) DEFAULT 'Academic Press' AFTER author`);
    }
    if (!colNames.includes('rack')) {
        await mysqlPool.query(`ALTER TABLE books ADD COLUMN rack VARCHAR(100) DEFAULT 'Rack A1' AFTER shelf`);
    }
    if (!colNames.includes('total_copies')) {
        await mysqlPool.query(`ALTER TABLE books ADD COLUMN total_copies INT NOT NULL DEFAULT 1 AFTER rack`);
    }
    if (!colNames.includes('available_copies')) {
        await mysqlPool.query(`ALTER TABLE books ADD COLUMN available_copies INT NOT NULL DEFAULT 1 AFTER total_copies`);
        await mysqlPool.query(`UPDATE books SET available_copies = CASE WHEN status = 'issued' THEN 0 ELSE 1 END`);
    }
    if (!colNames.includes('barcode_code')) {
        await mysqlPool.query(`ALTER TABLE books ADD COLUMN barcode_code VARCHAR(100) DEFAULT NULL AFTER isbn`);
        await mysqlPool.query(`UPDATE books SET barcode_code = CONCAT('HSL-', library_id, '-', id) WHERE barcode_code IS NULL`);
    }

    // 4. Students table
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS students (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL DEFAULT 1,
            student_id VARCHAR(50) NOT NULL,
            name VARCHAR(255) NOT NULL,
            email VARCHAR(255) DEFAULT NULL,
            department VARCHAR(100) DEFAULT 'Computer Science',
            phone VARCHAR(50) DEFAULT NULL,
            membership_status VARCHAR(30) NOT NULL DEFAULT 'active',
            reading_goal_books INT NOT NULL DEFAULT 5,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_students_library (library_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    const [studentCols] = await mysqlPool.query(`
        SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS 
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'students'
    `, [DB_NAME]);
    const studentColNames = studentCols.map(c => c.COLUMN_NAME);
    if (!studentColNames.includes('library_id')) {
        await mysqlPool.query(`ALTER TABLE students ADD COLUMN library_id INT NOT NULL DEFAULT 1 AFTER id`);
        await mysqlPool.query(`CREATE INDEX idx_students_library ON students(library_id)`);
    }
    if (!studentColNames.includes('membership_status')) {
        await mysqlPool.query(`ALTER TABLE students ADD COLUMN membership_status VARCHAR(30) NOT NULL DEFAULT 'active' AFTER phone`);
    }
    if (!studentColNames.includes('reading_goal_books')) {
        await mysqlPool.query(`ALTER TABLE students ADD COLUMN reading_goal_books INT NOT NULL DEFAULT 5 AFTER membership_status`);
    }

    // 5. Issues table
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS issues (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL DEFAULT 1,
            book_id INT NOT NULL,
            student_id INT NOT NULL,
            issue_date DATE NOT NULL,
            due_date DATE NOT NULL,
            return_date DATE DEFAULT NULL,
            status ENUM('issued', 'returned', 'overdue') NOT NULL DEFAULT 'issued',
            renew_count INT NOT NULL DEFAULT 0,
            fine_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
            fine_paid TINYINT(1) NOT NULL DEFAULT 0,
            fine_paid_at DATETIME DEFAULT NULL,
            remarks TEXT DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_issues_library (library_id),
            INDEX idx_issues_status (library_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    const [issueCols] = await mysqlPool.query(`
        SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS 
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'issues'
    `, [DB_NAME]);
    const issueColNames = issueCols.map(c => c.COLUMN_NAME);
    if (!issueColNames.includes('library_id')) {
        await mysqlPool.query(`ALTER TABLE issues ADD COLUMN library_id INT NOT NULL DEFAULT 1 AFTER id`);
        await mysqlPool.query(`CREATE INDEX idx_issues_library ON issues(library_id)`);
    }
    if (!issueColNames.includes('renew_count')) {
        await mysqlPool.query(`ALTER TABLE issues ADD COLUMN renew_count INT NOT NULL DEFAULT 0 AFTER status`);
    }
    if (!issueColNames.includes('fine_amount')) {
        await mysqlPool.query(`ALTER TABLE issues ADD COLUMN fine_amount DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER renew_count`);
    }
    if (!issueColNames.includes('fine_paid')) {
        await mysqlPool.query(`ALTER TABLE issues ADD COLUMN fine_paid TINYINT(1) NOT NULL DEFAULT 0 AFTER fine_amount`);
    }
    if (!issueColNames.includes('fine_paid_at')) {
        await mysqlPool.query(`ALTER TABLE issues ADD COLUMN fine_paid_at DATETIME DEFAULT NULL AFTER fine_paid`);
    }

    // 6. Bug Tracker Table (TQM Q09)
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS bugs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL,
            title VARCHAR(255) NOT NULL,
            description TEXT NOT NULL,
            module VARCHAR(100) NOT NULL,
            steps_to_reproduce TEXT DEFAULT NULL,
            expected_result TEXT DEFAULT NULL,
            actual_result TEXT DEFAULT NULL,
            severity VARCHAR(20) NOT NULL DEFAULT 'Medium',
            status VARCHAR(20) NOT NULL DEFAULT 'Open',
            reported_by VARCHAR(255) DEFAULT 'Librarian',
            assigned_to VARCHAR(255) DEFAULT NULL,
            fix_details TEXT DEFAULT NULL,
            reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            resolved_at DATETIME DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_bugs_library (library_id),
            INDEX idx_bugs_status (library_id, status),
            INDEX idx_bugs_severity (library_id, severity),
            INDEX idx_bugs_module (library_id, module)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 7. Test Runs Table (TQM Q09)
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS test_runs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            run_date DATETIME DEFAULT CURRENT_TIMESTAMP,
            total_tests INT NOT NULL DEFAULT 0,
            passed_tests INT NOT NULL DEFAULT 0,
            failed_tests INT NOT NULL DEFAULT 0,
            duration_ms INT NOT NULL DEFAULT 0,
            summary_json TEXT DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_test_runs_date (run_date)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 8. Audit Logs Table (TQM Q09 & Security Governance)
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS audit_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL,
            user_id INT DEFAULT NULL,
            user_name VARCHAR(255) DEFAULT NULL,
            user_role VARCHAR(50) DEFAULT 'librarian',
            action VARCHAR(100) NOT NULL,
            entity_type VARCHAR(50) DEFAULT NULL,
            entity_id VARCHAR(100) DEFAULT NULL,
            details TEXT DEFAULT NULL,
            ip_address VARCHAR(100) DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_audit_library (library_id),
            INDEX idx_audit_action (library_id, action),
            INDEX idx_audit_entity (library_id, entity_type),
            INDEX idx_audit_created (library_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 9. Reservations Table
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS reservations (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL,
            book_id INT NOT NULL,
            student_id INT NOT NULL,
            status ENUM('pending', 'notified', 'fulfilled', 'cancelled') NOT NULL DEFAULT 'pending',
            notes VARCHAR(255) DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            fulfilled_at DATETIME DEFAULT NULL,
            INDEX idx_res_library (library_id),
            INDEX idx_res_book (library_id, book_id, status),
            INDEX idx_res_student (library_id, student_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 10. Fines Table
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS fines (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL,
            issue_id INT NOT NULL,
            student_id INT NOT NULL,
            amount DECIMAL(10,2) NOT NULL DEFAULT 0,
            reason VARCHAR(255) DEFAULT 'Overdue Return Fine',
            status ENUM('pending', 'paid', 'waived') NOT NULL DEFAULT 'pending',
            paid_at DATETIME DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_fines_library (library_id),
            INDEX idx_fines_status (library_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 11. FMEA (Failure Mode & Effects Analysis) Table (TQM Q09)
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS fmea_items (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL,
            failure_mode VARCHAR(255) NOT NULL,
            effect VARCHAR(255) NOT NULL,
            cause VARCHAR(255) NOT NULL,
            affected_module VARCHAR(100) NOT NULL,
            process_name VARCHAR(150) DEFAULT 'Core Operation',
            severity INT NOT NULL DEFAULT 5,
            occurrence INT NOT NULL DEFAULT 5,
            detection INT NOT NULL DEFAULT 5,
            rpn INT NOT NULL DEFAULT 125,
            mitigation TEXT DEFAULT NULL,
            new_severity INT DEFAULT NULL,
            new_occurrence INT DEFAULT NULL,
            new_detection INT DEFAULT NULL,
            revised_rpn INT DEFAULT NULL,
            status VARCHAR(40) NOT NULL DEFAULT 'Mitigated',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_fmea_library (library_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 12. Book Reviews Table
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS book_reviews (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL,
            book_id INT NOT NULL,
            reviewer_name VARCHAR(255) NOT NULL,
            reviewer_role VARCHAR(50) DEFAULT 'student',
            rating INT NOT NULL,
            review_text TEXT DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_reviews_book (library_id, book_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 13. Notifications Table
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS notifications (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL,
            student_id INT DEFAULT NULL,
            title VARCHAR(255) NOT NULL,
            message TEXT NOT NULL,
            type VARCHAR(40) DEFAULT 'info',
            is_read TINYINT(1) NOT NULL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_notif_library (library_id, is_read)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 14. Library Settings Table
    await mysqlPool.query(`
        CREATE TABLE IF NOT EXISTS library_settings (
            id INT AUTO_INCREMENT PRIMARY KEY,
            library_id INT NOT NULL UNIQUE,
            default_loan_days INT NOT NULL DEFAULT 14,
            daily_fine_rate DECIMAL(10,2) NOT NULL DEFAULT 5.00,
            grace_period_days INT NOT NULL DEFAULT 0,
            max_books_per_student INT NOT NULL DEFAULT 3,
            max_renewals INT NOT NULL DEFAULT 2,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Seed default library 1 and librarian if empty
    const [libCount] = await mysqlPool.query('SELECT COUNT(*) as count FROM libraries');
    if (libCount[0].count === 0) {
        await mysqlPool.query("INSERT INTO libraries (id, name, status) VALUES (1, 'HS Central Library', 'active')");
        const defaultHash = bcrypt.hashSync(process.env.DEFAULT_ADMIN_PASSWORD || 'Admin@123', 10);
        await mysqlPool.query(`
            INSERT INTO librarians (id, library_id, name, email, password_hash, phone, role)
            VALUES (1, 1, 'Head Librarian', 'librarian@hslibrary.edu', ?, '+91 98765 00000', 'library_owner')
        `, [defaultHash]);
    }

    // Seed baseline FMEA items for Library 1 if empty
    const [fmeaCount] = await mysqlPool.query('SELECT COUNT(*) as count FROM fmea_items');
    if (fmeaCount[0].count === 0) {
        for (const item of BASELINE_FMEA_SEED) {
            await mysqlPool.query(`
                INSERT INTO fmea_items (library_id, failure_mode, effect, cause, affected_module, process_name, severity, occurrence, detection, rpn, mitigation, new_severity, new_occurrence, new_detection, revised_rpn, status)
                VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, item);
        }
    }

    // Check if initial books exist; seed only if completely empty
    const [bookCount] = await mysqlPool.query('SELECT COUNT(*) as count FROM books');
    if (bookCount[0].count === 0) {
        console.log('[HS Library DB] Seeding initial books for Library 1 into MySQL...');
        await seedInitialDataMySQL();
    }
    // Seed and sync curated collection (idempotent, safe)
    await seedCuratedBooksMySQL(1);
}

/**
 * Run safe multi-tenant migrations in SQLite
 */
function runSQLiteMigrations() {
    // 1. Libraries table
    sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS libraries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL DEFAULT 'active',
            address TEXT DEFAULT NULL,
            contact_email TEXT DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_libraries_name ON libraries(name);

        CREATE TABLE IF NOT EXISTS librarians (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            phone TEXT DEFAULT NULL,
            role TEXT DEFAULT 'librarian',
            student_ref_id INTEGER DEFAULT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            last_login_at DATETIME DEFAULT NULL,
            reset_token_hash TEXT DEFAULT NULL,
            reset_token_expires DATETIME DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_librarians_email ON librarians(email);
        CREATE INDEX IF NOT EXISTS idx_librarians_library ON librarians(library_id);
    `);

    const libTableCols = sqliteDb.prepare("PRAGMA table_info(libraries)").all().map(c => c.name);
    if (!libTableCols.includes('status')) {
        sqliteDb.exec("ALTER TABLE libraries ADD COLUMN status TEXT NOT NULL DEFAULT 'active';");
    }
    if (!libTableCols.includes('address')) {
        sqliteDb.exec("ALTER TABLE libraries ADD COLUMN address TEXT DEFAULT NULL;");
    }
    if (!libTableCols.includes('contact_email')) {
        sqliteDb.exec("ALTER TABLE libraries ADD COLUMN contact_email TEXT DEFAULT NULL;");
    }

    // Check if librarians table in SQLite has new columns
    const librarianInfo = sqliteDb.prepare("PRAGMA table_info(librarians)").all();
    const libCols = librarianInfo.map(c => c.name);
    if (!libCols.includes('student_ref_id')) {
        sqliteDb.exec("ALTER TABLE librarians ADD COLUMN student_ref_id INTEGER DEFAULT NULL;");
    }
    if (!libCols.includes('is_active')) {
        sqliteDb.exec("ALTER TABLE librarians ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;");
    }
    if (!libCols.includes('last_login_at')) {
        sqliteDb.exec("ALTER TABLE librarians ADD COLUMN last_login_at DATETIME DEFAULT NULL;");
    }
    if (!libCols.includes('reset_token_hash')) {
        sqliteDb.exec("ALTER TABLE librarians ADD COLUMN reset_token_hash TEXT DEFAULT NULL;");
    }
    if (!libCols.includes('reset_token_expires')) {
        sqliteDb.exec("ALTER TABLE librarians ADD COLUMN reset_token_expires DATETIME DEFAULT NULL;");
    }

    sqliteDb.exec(`
        CREATE INDEX IF NOT EXISTS idx_librarians_reset_token ON librarians(reset_token_hash);
    `);

    // 2. Books table
    sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS books (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL DEFAULT 1,
            title TEXT NOT NULL,
            author TEXT NOT NULL,
            publisher TEXT DEFAULT 'Academic Press',
            category TEXT NOT NULL,
            language TEXT NOT NULL DEFAULT 'English',
            isbn TEXT DEFAULT NULL,
            barcode_code TEXT DEFAULT NULL,
            shelf TEXT DEFAULT 'Main Stack A-1',
            rack TEXT DEFAULT 'Rack A1',
            total_copies INTEGER NOT NULL DEFAULT 1,
            available_copies INTEGER NOT NULL DEFAULT 1,
            publication_year INTEGER DEFAULT 2023,
            cover_image TEXT DEFAULT NULL,
            description TEXT DEFAULT NULL,
            status TEXT CHECK(status IN ('available', 'issued')) NOT NULL DEFAULT 'available',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
        );
    `);

    // Check if books table has all columns
    const bookInfo = sqliteDb.prepare("PRAGMA table_info(books)").all();
    const bookColNames = bookInfo.map(col => col.name);
    if (!bookColNames.includes('library_id')) {
        sqliteDb.exec("ALTER TABLE books ADD COLUMN library_id INTEGER NOT NULL DEFAULT 1;");
    }
    if (!bookColNames.includes('language')) {
        sqliteDb.exec("ALTER TABLE books ADD COLUMN language TEXT NOT NULL DEFAULT 'English';");
    }
    if (!bookColNames.includes('cover_image')) {
        sqliteDb.exec("ALTER TABLE books ADD COLUMN cover_image TEXT DEFAULT NULL;");
    }
    if (!bookColNames.includes('description')) {
        sqliteDb.exec("ALTER TABLE books ADD COLUMN description TEXT DEFAULT NULL;");
    }
    if (!bookColNames.includes('publisher')) {
        sqliteDb.exec("ALTER TABLE books ADD COLUMN publisher TEXT DEFAULT 'Academic Press';");
    }
    if (!bookColNames.includes('rack')) {
        sqliteDb.exec("ALTER TABLE books ADD COLUMN rack TEXT DEFAULT 'Rack A1';");
    }
    if (!bookColNames.includes('total_copies')) {
        sqliteDb.exec("ALTER TABLE books ADD COLUMN total_copies INTEGER NOT NULL DEFAULT 1;");
    }
    if (!bookColNames.includes('available_copies')) {
        sqliteDb.exec("ALTER TABLE books ADD COLUMN available_copies INTEGER NOT NULL DEFAULT 1;");
        sqliteDb.exec("UPDATE books SET available_copies = CASE WHEN status = 'issued' THEN 0 ELSE 1 END;");
    }
    if (!bookColNames.includes('barcode_code')) {
        sqliteDb.exec("ALTER TABLE books ADD COLUMN barcode_code TEXT DEFAULT NULL;");
        sqliteDb.exec("UPDATE books SET barcode_code = 'HSL-' || library_id || '-' || id WHERE barcode_code IS NULL;");
    }

    // 3. Students table
    sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS students (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL DEFAULT 1,
            student_id TEXT NOT NULL,
            name TEXT NOT NULL,
            email TEXT DEFAULT NULL,
            department TEXT DEFAULT 'Computer Science',
            phone TEXT DEFAULT NULL,
            membership_status TEXT NOT NULL DEFAULT 'active',
            reading_goal_books INTEGER NOT NULL DEFAULT 5,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
        );
    `);

    const studentInfo = sqliteDb.prepare("PRAGMA table_info(students)").all();
    const studentColNames = studentInfo.map(col => col.name);
    if (!studentColNames.includes('library_id')) {
        sqliteDb.exec("ALTER TABLE students ADD COLUMN library_id INTEGER NOT NULL DEFAULT 1;");
    }
    if (!studentColNames.includes('membership_status')) {
        sqliteDb.exec("ALTER TABLE students ADD COLUMN membership_status TEXT NOT NULL DEFAULT 'active';");
    }
    if (!studentColNames.includes('reading_goal_books')) {
        sqliteDb.exec("ALTER TABLE students ADD COLUMN reading_goal_books INTEGER NOT NULL DEFAULT 5;");
    }

    // 4. Issues table
    sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS issues (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL DEFAULT 1,
            book_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            issue_date TEXT NOT NULL,
            due_date TEXT NOT NULL,
            return_date TEXT DEFAULT NULL,
            status TEXT CHECK(status IN ('issued', 'returned', 'overdue')) NOT NULL DEFAULT 'issued',
            renew_count INTEGER NOT NULL DEFAULT 0,
            fine_amount REAL NOT NULL DEFAULT 0,
            fine_paid INTEGER NOT NULL DEFAULT 0,
            fine_paid_at DATETIME DEFAULT NULL,
            remarks TEXT DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE,
            FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE RESTRICT,
            FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE RESTRICT
        );
    `);

    const issueInfo = sqliteDb.prepare("PRAGMA table_info(issues)").all();
    const issueColNames = issueInfo.map(col => col.name);
    if (!issueColNames.includes('library_id')) {
        sqliteDb.exec("ALTER TABLE issues ADD COLUMN library_id INTEGER NOT NULL DEFAULT 1;");
    }
    if (!issueColNames.includes('renew_count')) {
        sqliteDb.exec("ALTER TABLE issues ADD COLUMN renew_count INTEGER NOT NULL DEFAULT 0;");
    }
    if (!issueColNames.includes('fine_amount')) {
        sqliteDb.exec("ALTER TABLE issues ADD COLUMN fine_amount REAL NOT NULL DEFAULT 0;");
    }
    if (!issueColNames.includes('fine_paid')) {
        sqliteDb.exec("ALTER TABLE issues ADD COLUMN fine_paid INTEGER NOT NULL DEFAULT 0;");
    }
    if (!issueColNames.includes('fine_paid_at')) {
        sqliteDb.exec("ALTER TABLE issues ADD COLUMN fine_paid_at DATETIME DEFAULT NULL;");
    }

    // 5. Bug Tracker Table (TQM Q09)
    sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS bugs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL,
            module TEXT NOT NULL,
            steps_to_reproduce TEXT DEFAULT NULL,
            expected_result TEXT DEFAULT NULL,
            actual_result TEXT DEFAULT NULL,
            severity TEXT NOT NULL DEFAULT 'Medium',
            status TEXT NOT NULL DEFAULT 'Open',
            reported_by TEXT DEFAULT 'Librarian',
            assigned_to TEXT DEFAULT NULL,
            fix_details TEXT DEFAULT NULL,
            reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            resolved_at DATETIME DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_bugs_library ON bugs(library_id);
        CREATE INDEX IF NOT EXISTS idx_bugs_status ON bugs(library_id, status);
        CREATE INDEX IF NOT EXISTS idx_bugs_severity ON bugs(library_id, severity);
        CREATE INDEX IF NOT EXISTS idx_bugs_module ON bugs(library_id, module);
    `);

    // 6. Test Runs Table (TQM Q09)
    sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS test_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_date DATETIME DEFAULT CURRENT_TIMESTAMP,
            total_tests INTEGER NOT NULL DEFAULT 0,
            passed_tests INTEGER NOT NULL DEFAULT 0,
            failed_tests INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            summary_json TEXT DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_test_runs_date ON test_runs(run_date);

        -- 7. Audit Logs Table (TQM Q09 & Security Governance)
        CREATE TABLE IF NOT EXISTS audit_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL,
            user_id INTEGER DEFAULT NULL,
            user_name TEXT DEFAULT NULL,
            user_role TEXT DEFAULT 'librarian',
            action TEXT NOT NULL,
            entity_type TEXT DEFAULT NULL,
            entity_id TEXT DEFAULT NULL,
            details TEXT DEFAULT NULL,
            ip_address TEXT DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_audit_library ON audit_logs(library_id);
        CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(library_id, action);
        CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_logs(library_id, entity_type);
        CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(library_id, created_at);

        -- 8. Reservations Table
        CREATE TABLE IF NOT EXISTS reservations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL,
            book_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            status TEXT CHECK(status IN ('pending', 'notified', 'fulfilled', 'cancelled')) NOT NULL DEFAULT 'pending',
            notes TEXT DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            fulfilled_at DATETIME DEFAULT NULL,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE,
            FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
            FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_res_library ON reservations(library_id);
        CREATE INDEX IF NOT EXISTS idx_res_book ON reservations(library_id, book_id, status);
        CREATE INDEX IF NOT EXISTS idx_res_student ON reservations(library_id, student_id);

        -- 9. Fines Table
        CREATE TABLE IF NOT EXISTS fines (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL,
            issue_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            amount REAL NOT NULL DEFAULT 0,
            reason TEXT DEFAULT 'Overdue Return Fine',
            status TEXT CHECK(status IN ('pending', 'paid', 'waived')) NOT NULL DEFAULT 'pending',
            paid_at DATETIME DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE,
            FOREIGN KEY (issue_id) REFERENCES issues(id) ON DELETE CASCADE,
            FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_fines_library ON fines(library_id);
        CREATE INDEX IF NOT EXISTS idx_fines_status ON fines(library_id, status);

        -- 10. FMEA Items Table (TQM Q09)
        CREATE TABLE IF NOT EXISTS fmea_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL,
            failure_mode TEXT NOT NULL,
            effect TEXT NOT NULL,
            cause TEXT NOT NULL,
            affected_module TEXT NOT NULL,
            process_name TEXT DEFAULT 'Core Operation',
            severity INTEGER NOT NULL DEFAULT 5,
            occurrence INTEGER NOT NULL DEFAULT 5,
            detection INTEGER NOT NULL DEFAULT 5,
            rpn INTEGER NOT NULL DEFAULT 125,
            mitigation TEXT DEFAULT NULL,
            new_severity INTEGER DEFAULT NULL,
            new_occurrence INTEGER DEFAULT NULL,
            new_detection INTEGER DEFAULT NULL,
            revised_rpn INTEGER DEFAULT NULL,
            status TEXT NOT NULL DEFAULT 'Mitigated',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_fmea_library ON fmea_items(library_id);

        -- 11. Book Reviews Table
        CREATE TABLE IF NOT EXISTS book_reviews (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL,
            book_id INTEGER NOT NULL,
            reviewer_name TEXT NOT NULL,
            reviewer_role TEXT DEFAULT 'student',
            rating INTEGER NOT NULL,
            review_text TEXT DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE,
            FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_reviews_book ON book_reviews(library_id, book_id);

        -- 12. Notifications Table
        CREATE TABLE IF NOT EXISTS notifications (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL,
            student_id INTEGER DEFAULT NULL,
            title TEXT NOT NULL,
            message TEXT NOT NULL,
            type TEXT DEFAULT 'info',
            is_read INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_notif_library ON notifications(library_id, is_read);

        -- 13. Library Settings Table
        CREATE TABLE IF NOT EXISTS library_settings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            library_id INTEGER NOT NULL UNIQUE,
            default_loan_days INTEGER NOT NULL DEFAULT 14,
            daily_fine_rate REAL NOT NULL DEFAULT 5.0,
            grace_period_days INTEGER NOT NULL DEFAULT 0,
            max_books_per_student INTEGER NOT NULL DEFAULT 3,
            max_renewals INTEGER NOT NULL DEFAULT 2,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
        );
    `);

    // Seed default library and librarian if not present FIRST (to satisfy foreign keys)
    const libCheck = sqliteDb.prepare('SELECT COUNT(*) as count FROM libraries').get();
    if (libCheck.count === 0) {
        sqliteDb.prepare("INSERT INTO libraries (id, name, status) VALUES (1, 'HS Central Library', 'active')").run();
        const defaultHash = bcrypt.hashSync(process.env.DEFAULT_ADMIN_PASSWORD || 'Admin@123', 10);
        sqliteDb.prepare(`
            INSERT INTO librarians (id, library_id, name, email, password_hash, phone, role)
            VALUES (1, 1, 'Head Librarian', 'librarian@hslibrary.edu', ?, '+91 98765 00000', 'admin')
        `).run(defaultHash);
    }

    // Seed Super Admin if env configured or no super_admin exists (non-destructive)
    const superCheck = sqliteDb.prepare("SELECT id FROM librarians WHERE role = 'super_admin'").get();
    if (!superCheck) {
        const saEmail = (process.env.SUPER_ADMIN_EMAIL || 'superadmin@hslibrary.edu').trim().toLowerCase();
        const existingEmail = sqliteDb.prepare("SELECT id FROM librarians WHERE LOWER(email) = ?").get(saEmail);
        if (!existingEmail) {
            const saHash = bcrypt.hashSync(process.env.SUPER_ADMIN_PASSWORD || 'SuperAdmin@123', 10);
            sqliteDb.prepare(`
                INSERT INTO librarians (library_id, name, email, password_hash, phone, role)
                VALUES (1, 'Platform Super Admin', ?, ?, '+91 98765 00001', 'super_admin')
            `).run(saEmail, saHash);
        }
    }

    // Seed baseline FMEA items for Library 1 if empty (AFTER Library 1 exists)
    const fmeaCheck = sqliteDb.prepare('SELECT COUNT(*) as count FROM fmea_items').get();
    if (fmeaCheck.count === 0) {
        const insertFmea = sqliteDb.prepare(`
            INSERT INTO fmea_items (library_id, failure_mode, effect, cause, affected_module, process_name, severity, occurrence, detection, rpn, mitigation, new_severity, new_occurrence, new_detection, revised_rpn, status)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const item of BASELINE_FMEA_SEED) {
            insertFmea.run(...item);
        }
    }

    // Seed initial sample bugs for Library 1 if empty (AFTER Library 1 exists)
    const bugCheck = sqliteDb.prepare('SELECT COUNT(*) as count FROM bugs').get();
    if (bugCheck.count === 0) {
        const seedBugs = [
            [1, 'Unchecked duplicate book title on insertion', 'Adding books with the exact same title and author without differentiating edition or ISBN leads to catalog ambiguity.', 'Books', '1. Go to Add Book\n2. Enter identical title and author\n3. Click Save', 'Validation error indicating duplicate catalog record', 'Duplicate book was created', 'Medium', 'Resolved', 'Quality Assurance', 'Dev Team', 'Implemented duplicate book validation in validator.js and server.js with distinct edition support.', '2026-10-18 10:00:00', '2026-10-19 09:30:00'],
            [1, 'Unchecked student ID format in registration', 'Student roll number / ID accepted empty strings or special characters.', 'Students', '1. Go to Students\n2. Add student with empty ID or spaces\n3. Submit', 'Reject with HTTP 400 Bad Request', 'Student was saved with blank or malformed identifier', 'High', 'Resolved', 'QA Lead', 'Dev Team', 'Added strict student_id alphanumeric validation with regex in backend/validator.js.', '2026-10-18 11:30:00', '2026-10-19 10:15:00'],
            [1, 'Circulation transaction rollback safety on double return', 'Attempting to return a book that is already marked as returned could cause unhandled database race.', 'Circulation', '1. Issue a book\n2. Trigger double-click return', 'Second return gracefully rejected with Conflict 409', 'Unhandled query failure before transaction safeguard', 'Critical', 'Resolved', 'Security Team', 'Senior Engineer', 'Added transaction wrapping and status checks with AppError ConflictError.', '2026-10-18 14:00:00', '2026-10-19 11:00:00'],
            [1, 'Log file growth without rotation policy', 'Server error logs could grow unbounded without size limits or rotation.', 'Logging', 'Generate high volume of simulated errors', 'Log file rotates at 5MB limit keeping up to 3 archives', 'Single error.log grew indefinitely', 'Low', 'Resolved', 'DevOps', 'QA Architect', 'Built rotating file stream in backend/logger.js with 5MB cap and 3 rotation backups.', '2026-10-19 08:00:00', '2026-10-19 11:45:00']
        ];
        const insertBug = sqliteDb.prepare(`
            INSERT INTO bugs (library_id, title, description, module, steps_to_reproduce, expected_result, actual_result, severity, status, reported_by, assigned_to, fix_details, reported_at, resolved_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const b of seedBugs) {
            insertBug.run(...b);
        }
    }

    // Seed initial books, students, and issues if empty
    const bookCheck = sqliteDb.prepare('SELECT COUNT(*) as count FROM books').get();
    if (bookCheck.count === 0) {
        console.log('[HS Library DB] Seeding initial books for Library 1 into SQLite...');
        seedInitialDataSQLite();
    }
    // Seed and sync curated collection (idempotent, safe)
    seedCuratedBooksSQLite(1);
    seedSchoolBooksForAllLibrariesSQLite();
}

async function seedInitialDataMySQL() {
    const books = [
        [1, 'Clean Architecture: A Craftsman\'s Guide', 'Robert C. Martin', 'Computer Science', '978-0134494166', 'CS-101', 2017, 'issued'],
        [1, 'Design Patterns: Elements of Reusable Object-Oriented Software', 'Erich Gamma, Richard Helm', 'Computer Science', '978-0201633610', 'CS-102', 1994, 'available'],
        [1, 'Introduction to Algorithms (CLRS)', 'Thomas H. Cormen', 'Algorithms', '978-0262033848', 'AL-201', 2009, 'available'],
        [1, 'The Pragmatic Programmer', 'David Thomas, Andrew Hunt', 'Software Engineering', '978-0135957059', 'SE-301', 2019, 'available'],
        [1, 'Artificial Intelligence: A Modern Approach', 'Stuart Russell, Peter Norvig', 'Artificial Intelligence', '978-0136042594', 'AI-401', 2020, 'issued'],
        [1, 'Database System Concepts', 'Abraham Silberschatz', 'Databases', '978-0078022159', 'DB-105', 2019, 'available'],
        [1, 'Designing Data-Intensive Applications', 'Martin Kleppmann', 'Distributed Systems', '978-1449373320', 'DS-501', 2017, 'available'],
        [1, 'Computer Networking: A Top-Down Approach', 'James F. Kurose, Keith W. Ross', 'Networking', '978-0133594140', 'NET-202', 2021, 'available']
    ];

    for (const b of books) {
        await mysqlPool.query('INSERT INTO books (library_id, title, author, category, isbn, shelf, publication_year, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', b);
    }

    const students = [
        [1, 'HS-2024-001', 'Aditya Verma', 'aditya.verma@hslibrary.edu', 'Computer Science', '+91 98765 43210'],
        [1, 'HS-2024-002', 'Rohan Sharma', 'rohan.sharma@hslibrary.edu', 'Information Technology', '+91 98111 22334'],
        [1, 'HS-2024-003', 'Priya Patel', 'priya.patel@hslibrary.edu', 'Data Science', '+91 98222 33445'],
        [1, 'HS-2024-004', 'Aarav Mehta', 'aarav.mehta@hslibrary.edu', 'Artificial Intelligence', '+91 98333 44556'],
        [1, 'HS-2024-005', 'Sneha Iyer', 'sneha.iyer@hslibrary.edu', 'Cybersecurity', '+91 98444 55667']
    ];

    for (const s of students) {
        await mysqlPool.query('INSERT INTO students (library_id, student_id, name, email, department, phone) VALUES (?, ?, ?, ?, ?, ?)', s);
    }

    await mysqlPool.query(`
        INSERT INTO issues (library_id, book_id, student_id, issue_date, due_date, return_date, status, remarks)
        VALUES 
        (1, 1, 1, DATE_SUB(CURDATE(), INTERVAL 18 DAY), DATE_SUB(CURDATE(), INTERVAL 4 DAY), NULL, 'overdue', 'First renewal requested'),
        (1, 5, 2, DATE_SUB(CURDATE(), INTERVAL 5 DAY), DATE_ADD(CURDATE(), INTERVAL 9 DAY), NULL, 'issued', 'Standard 14-day checkout'),
        (1, 2, 3, DATE_SUB(CURDATE(), INTERVAL 25 DAY), DATE_SUB(CURDATE(), INTERVAL 11 DAY), DATE_SUB(CURDATE(), INTERVAL 12 DAY), 'returned', 'Returned on time in pristine condition'),
        (1, 4, 4, DATE_SUB(CURDATE(), INTERVAL 30 DAY), DATE_SUB(CURDATE(), INTERVAL 16 DAY), DATE_SUB(CURDATE(), INTERVAL 17 DAY), 'returned', 'Completed coursework reading');
    `);
}

function seedInitialDataSQLite() {
    const insertBook = sqliteDb.prepare('INSERT INTO books (library_id, title, author, category, isbn, shelf, publication_year, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insertBook.run(1, 'Clean Architecture: A Craftsman\'s Guide', 'Robert C. Martin', 'Computer Science', '978-0134494166', 'CS-101', 2017, 'issued');
    insertBook.run(1, 'Design Patterns: Elements of Reusable Object-Oriented Software', 'Erich Gamma, Richard Helm', 'Computer Science', '978-0201633610', 'CS-102', 1994, 'available');
    insertBook.run(1, 'Introduction to Algorithms (CLRS)', 'Thomas H. Cormen', 'Algorithms', '978-0262033848', 'AL-201', 2009, 'available');
    insertBook.run(1, 'The Pragmatic Programmer', 'David Thomas, Andrew Hunt', 'Software Engineering', '978-0135957059', 'SE-301', 2019, 'available');
    insertBook.run(1, 'Artificial Intelligence: A Modern Approach', 'Stuart Russell, Peter Norvig', 'Artificial Intelligence', '978-0136042594', 'AI-401', 2020, 'issued');
    insertBook.run(1, 'Database System Concepts', 'Abraham Silberschatz', 'Databases', '978-0078022159', 'DB-105', 2019, 'available');
    insertBook.run(1, 'Designing Data-Intensive Applications', 'Martin Kleppmann', 'Distributed Systems', '978-1449373320', 'DS-501', 2017, 'available');
    insertBook.run(1, 'Computer Networking: A Top-Down Approach', 'James F. Kurose, Keith W. Ross', 'Networking', '978-0133594140', 'NET-202', 2021, 'available');

    const insertStudent = sqliteDb.prepare('INSERT INTO students (library_id, student_id, name, email, department, phone) VALUES (?, ?, ?, ?, ?, ?)');
    insertStudent.run(1, 'HS-2024-001', 'Aditya Verma', 'aditya.verma@hslibrary.edu', 'Computer Science', '+91 98765 43210');
    insertStudent.run(1, 'HS-2024-002', 'Rohan Sharma', 'rohan.sharma@hslibrary.edu', 'Information Technology', '+91 98111 22334');
    insertStudent.run(1, 'HS-2024-003', 'Priya Patel', 'priya.patel@hslibrary.edu', 'Data Science', '+91 98222 33445');
    insertStudent.run(1, 'HS-2024-004', 'Aarav Mehta', 'aarav.mehta@hslibrary.edu', 'Artificial Intelligence', '+91 98333 44556');
    insertStudent.run(1, 'HS-2024-005', 'Sneha Iyer', 'sneha.iyer@hslibrary.edu', 'Cybersecurity', '+91 98444 55667');

    const insertIssue = sqliteDb.prepare('INSERT INTO issues (library_id, book_id, student_id, issue_date, due_date, return_date, status, remarks) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    
    const now = new Date();
    const daysAgo = (d) => {
        const dt = new Date(now.getTime() - d * 86400000);
        return dt.toISOString().split('T')[0];
    };
    const daysFromNow = (d) => {
        const dt = new Date(now.getTime() + d * 86400000);
        return dt.toISOString().split('T')[0];
    };

    insertIssue.run(1, 1, 1, daysAgo(18), daysAgo(4), null, 'overdue', 'First renewal requested');
    insertIssue.run(1, 5, 2, daysAgo(5), daysFromNow(9), null, 'issued', 'Standard 14-day checkout');
    insertIssue.run(1, 2, 3, daysAgo(25), daysAgo(11), daysAgo(12), 'returned', 'Returned on time in pristine condition');
    insertIssue.run(1, 4, 4, daysAgo(30), daysAgo(16), daysAgo(17), 'returned', 'Completed coursework reading');
}

/**
 * Idempotently seed and update curated novels, storybooks, and covers in MySQL
 */
async function seedCuratedBooksMySQL(libraryId = 1) {
    try {
        for (const b of CURATED_BOOKS) {
            const [existing] = await mysqlPool.query(
                'SELECT id FROM books WHERE library_id = ? AND LOWER(title) = LOWER(?)',
                [libraryId, b.title]
            );

            if (existing.length === 0) {
                await mysqlPool.query(`
                    INSERT INTO books 
                    (library_id, title, author, category, language, isbn, shelf, publication_year, cover_image, description, status)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    libraryId,
                    b.title,
                    b.author,
                    b.category,
                    b.language,
                    b.isbn,
                    b.shelf,
                    b.publication_year,
                    b.cover_image,
                    b.description,
                    b.status
                ]);
            } else {
                await mysqlPool.query(`
                    UPDATE books 
                    SET language = ?, cover_image = ?, description = ?, category = ?, shelf = ?, publication_year = ?, isbn = ?
                    WHERE id = ?
                `, [
                    b.language,
                    b.cover_image,
                    b.description,
                    b.category,
                    b.shelf,
                    b.publication_year,
                    b.isbn,
                    existing[0].id
                ]);
            }
        }

        // Update legacy technical books if their covers or languages are not yet populated
        for (const [title, meta] of Object.entries(TECH_BOOK_COVERS)) {
            await mysqlPool.query(
                'UPDATE books SET language = ?, cover_image = ?, description = ? WHERE library_id = ? AND title = ? AND (cover_image IS NULL OR language IS NULL)',
                [meta.lang, meta.cover, meta.desc, libraryId, title]
            );
        }
    } catch (err) {
        console.error('[HS Library DB] Error during MySQL curated books seeding:', err);
    }
}

/**
 * Idempotently seed and update curated novels, storybooks, and covers in SQLite
 */

/**
 * Seed 20 Nursery to Class 12 Hindi & English books for all libraries
 */
function seedSchoolBooksForAllLibrariesSQLite() {
    try {
        const libs = sqliteDb.prepare('SELECT id FROM libraries').all();
        const checkStmt = sqliteDb.prepare('SELECT id FROM books WHERE library_id = ? AND LOWER(title) = LOWER(?)');
        const insertStmt = sqliteDb.prepare(`
            INSERT INTO books (library_id, title, author, category, language, isbn, shelf, publication_year, cover_image, description, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const lib of libs) {
            for (const b of SCHOOL_K12_BOOKS) {
                const exists = checkStmt.get(lib.id, b.title);
                if (!exists) {
                    insertStmt.run(
                        lib.id,
                        b.title,
                        b.author,
                        b.category,
                        b.language,
                        b.isbn,
                        b.shelf,
                        b.publication_year,
                        b.cover_image,
                        b.description,
                        b.status
                    );
                }
            }
        }
    } catch (err) {
        console.warn('[HS Library DB] School books seeding skipped/failed:', err.message);
    }
}

function seedCuratedBooksSQLite(libraryId = 1) {
    try {
        const checkStmt = sqliteDb.prepare('SELECT id FROM books WHERE library_id = ? AND LOWER(title) = LOWER(?)');
        const insertStmt = sqliteDb.prepare(`
            INSERT INTO books 
            (library_id, title, author, category, language, isbn, shelf, publication_year, cover_image, description, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const updateStmt = sqliteDb.prepare(`
            UPDATE books 
            SET language = ?, cover_image = ?, description = ?, category = ?, shelf = ?, publication_year = ?, isbn = ?
            WHERE id = ?
        `);

        for (const b of CURATED_BOOKS) {
            const existing = checkStmt.get(libraryId, b.title);
            if (!existing) {
                insertStmt.run(
                    libraryId,
                    b.title,
                    b.author,
                    b.category,
                    b.language,
                    b.isbn,
                    b.shelf,
                    b.publication_year,
                    b.cover_image,
                    b.description,
                    b.status
                );
            } else {
                updateStmt.run(
                    b.language,
                    b.cover_image,
                    b.description,
                    b.category,
                    b.shelf,
                    b.publication_year,
                    b.isbn,
                    existing.id
                );
            }
        }

        // Update legacy technical books if their covers or languages are not yet populated
        const updateLegacy = sqliteDb.prepare('UPDATE books SET language = ?, cover_image = ?, description = ? WHERE library_id = ? AND title = ? AND (cover_image IS NULL OR language IS NULL)');
        for (const [title, meta] of Object.entries(TECH_BOOK_COVERS)) {
            updateLegacy.run(meta.lang, meta.cover, meta.desc, libraryId, title);
        }
    } catch (err) {
        console.error('[HS Library DB] Error during SQLite curated books seeding:', err);
    }
}

/**
 * Universal SQL query adapter
 */
async function query(sql, params = []) {
    // Sanitize parameters to convert undefined to null (prevents SQLite bind errors)
    const safeParams = params.map(p => (p === undefined ? null : p));

    if (activeDbType === 'mysql') {
        const [rows] = await mysqlPool.query(sql, safeParams);
        if (rows && typeof rows.insertId !== 'undefined') {
            return { insertId: rows.insertId, affectedRows: rows.affectedRows, changedRows: rows.changedRows };
        }
        return rows;
    } else if (activeDbType === 'sqlite') {
        let adaptedSql = sql
            .replace(/CURDATE\(\)/gi, "date('now', 'localtime')")
            .replace(/NOW\(\)/gi, "datetime('now', 'localtime')")
            .replace(/DATE_SUB\(([^,]+),\s*INTERVAL\s*(\d+)\s*DAY\)/gi, "date($1, '-$2 days')")
            .replace(/DATE_ADD\(([^,]+),\s*INTERVAL\s*(\d+)\s*DAY\)/gi, "date($1, '+$2 days')");

        const trimmed = adaptedSql.trim().toUpperCase();
        if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || trimmed.startsWith('PRAGMA')) {
            const stmt = sqliteDb.prepare(adaptedSql);
            return stmt.all(...safeParams);
        } else {
            const stmt = sqliteDb.prepare(adaptedSql);
            const info = stmt.run(...safeParams);
            return {
                insertId: Number(info.lastInsertRowid),
                affectedRows: info.changes,
                changedRows: info.changes
            };
        }
    } else {
        throw new Error('Database not initialized');
    }
}

/**
 * Transaction helper for atomic operations
 */
async function transaction(workCallback) {
    if (activeDbType === 'mysql') {
        const connection = await mysqlPool.getConnection();
        await connection.beginTransaction();
        try {
            const txQuery = async (sql, params = []) => {
                const safeParams = params.map(p => (p === undefined ? null : p));
                const [rows] = await connection.query(sql, safeParams);
                if (rows && typeof rows.insertId !== 'undefined') {
                    return { insertId: rows.insertId, affectedRows: rows.affectedRows, changedRows: rows.changedRows };
                }
                return rows;
            };
            const result = await workCallback(txQuery);
            await connection.commit();
            return result;
        } catch (err) {
            await connection.rollback();
            throw err;
        } finally {
            connection.release();
        }
    } else if (activeDbType === 'sqlite') {
        sqliteDb.exec('BEGIN IMMEDIATE;');
        try {
            const txQuery = async (sql, params = []) => {
                const safeParams = params.map(p => (p === undefined ? null : p));
                let adaptedSql = sql
                    .replace(/CURDATE\(\)/gi, "date('now', 'localtime')")
                    .replace(/NOW\(\)/gi, "datetime('now', 'localtime')")
                    .replace(/DATE_SUB\(([^,]+),\s*INTERVAL\s*(\d+)\s*DAY\)/gi, "date($1, '-$2 days')")
                    .replace(/DATE_ADD\(([^,]+),\s*INTERVAL\s*(\d+)\s*DAY\)/gi, "date($1, '+$2 days')");

                const trimmed = adaptedSql.trim().toUpperCase();
                if (trimmed.startsWith('SELECT')) {
                    const stmt = sqliteDb.prepare(adaptedSql);
                    return stmt.all(...safeParams);
                } else {
                    const stmt = sqliteDb.prepare(adaptedSql);
                    const info = stmt.run(...safeParams);
                    return {
                        insertId: Number(info.lastInsertRowid),
                        affectedRows: info.changes
                    };
                }
            };
            const result = await workCallback(txQuery);
            sqliteDb.exec('COMMIT;');
            return result;
        } catch (err) {
            try {
                sqliteDb.exec('ROLLBACK;');
            } catch (rollbackErr) {
                // Ignore rollback error if transaction already closed
            }
            throw err;
        }
    }
}

function checkDatabaseIntegrity() {
    if (activeDbType === 'sqlite' && sqliteDb) {
        try {
            const stmt = sqliteDb.prepare('PRAGMA integrity_check;');
            const res = stmt.get();
            return res ? res.integrity_check : 'ok';
        } catch (e) {
            return 'error: ' + e.message;
        }
    }
    return 'ok';
}

function getDbInfo() {
    return {
        type: activeDbType,
        connected: activeDbType !== null,
        database: DB_NAME,
        host: DB_HOST,
        port: DB_PORT,
        statusMessage: dbStatusMessage,
        isFallback: activeDbType === 'sqlite'
    };
}

function checkTableIndexes(tableName) {
    if (!tableName || typeof tableName !== 'string') return [];
    const cleanTable = tableName.replace(/[^a-zA-Z0-9_]/g, '');
    if (activeDbType === 'sqlite' && sqliteDb) {
        try {
            return sqliteDb.prepare(`PRAGMA index_list(${cleanTable});`).all();
        } catch (e) {
            return [];
        }
    }
    return [];
}

async function closeDatabase() {
    if (mysqlPool) {
        try { await mysqlPool.end(); } catch (_) {}
        mysqlPool = null;
    }
    if (sqliteDb) {
        try { sqliteDb.close(); } catch (_) {}
        sqliteDb = null;
    }
    activeDbType = null;
}

module.exports = {
    initDatabase,
    closeDatabase,
    query,
    transaction,
    getDbInfo,
    checkDatabaseIntegrity,
    checkTableIndexes
};
