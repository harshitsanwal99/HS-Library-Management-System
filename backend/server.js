const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const db = require('./db');
const logger = require('./logger');
const {
    AppError,
    BadRequestError,
    UnauthorizedError,
    ForbiddenError,
    NotFoundError,
    ConflictError,
    ValidationError,
    requestIdMiddleware,
    notFoundHandler,
    errorHandler,
    setupGlobalProcessErrorHandlers
} = require('./errors');
const validator = require('./validator');

// Register uncaughtException & unhandledRejection handlers early
setupGlobalProcessErrorHandlers();

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;
const DEFAULT_LOAN_DAYS = parseInt(process.env.DEFAULT_LOAN_DAYS || '14', 10);
const JWT_SECRET = process.env.JWT_SECRET || 'hs_library_secure_jwt_secret_key_2026_enterprise_auth';

// Assign correlation ID (X-Request-Id) to every incoming request
app.use(requestIdMiddleware);

// Middleware
app.use(cors({
    origin: '*',
    exposedHeaders: ['X-Request-Id']
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Uploads directory for book covers (persistent on disk across restarts)
const uploadsRootDir = process.env.VERCEL ? path.join('/tmp', 'uploads') : path.join(__dirname, '../uploads');
const coversUploadDir = path.join(uploadsRootDir, 'covers');
try {
    fs.mkdirSync(coversUploadDir, { recursive: true });
} catch (e) {
    console.error('[HS Library] Failed to create uploads directory:', e);
}

// Serve uploads statically so images are accessible from /uploads/...
app.use('/uploads', express.static(uploadsRootDir));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Serve frontend static files
const frontendDir = path.join(__dirname, '..');
app.use(express.static(frontendDir));

// Multer Storage Configuration for Book Covers
const coverStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, coversUploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(6).toString('hex');
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, `cover-${uniqueSuffix}${ext}`);
    }
});

// File security filter: only genuine image files allowed
const coverFilter = (req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    const allowedExts = ['.jpg', '.jpeg', '.png', '.webp'];
    const ext = path.extname(file.originalname).toLowerCase();

    if (allowedMimes.includes(file.mimetype) && allowedExts.includes(ext)) {
        cb(null, true);
    } else {
        cb(new Error('Invalid file type. Only JPG, JPEG, PNG, and WEBP image files are allowed.'), false);
    }
};

const uploadCoverMiddleware = multer({
    storage: coverStorage,
    fileFilter: coverFilter,
    limits: {
        fileSize: 5 * 1024 * 1024 // 5 MB upload limit
    }
});

// =====================================================================
// RATE LIMITING & SECURITY HELPERS
// =====================================================================

const loginAttempts = new Map(); // IP -> { count, resetAt }
const MAX_LOGIN_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

function rateLimitLogin(req, res, next) {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const now = Date.now();
    const record = loginAttempts.get(ip);

    if (record) {
        if (now < record.resetAt) {
            if (record.count >= MAX_LOGIN_ATTEMPTS) {
                const remainingSec = Math.ceil((record.resetAt - now) / 1000);
                const remainingMin = Math.ceil(remainingSec / 60);
                res.setHeader('Retry-After', String(remainingSec));
                return res.status(429).json({
                    code: 'RATE_LIMIT_EXCEEDED',
                    error: `Too many failed login attempts. For security, please try again in ${remainingMin} minute(s).`,
                    retry_after_seconds: remainingSec
                });
            }
        } else {
            loginAttempts.set(ip, { count: 0, resetAt: now + ATTEMPT_WINDOW_MS });
        }
    } else {
        loginAttempts.set(ip, { count: 0, resetAt: now + ATTEMPT_WINDOW_MS });
    }
    next();
}

function recordFailedLogin(req) {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const record = loginAttempts.get(ip);
    if (record) {
        record.count += 1;
    }
}

function resetLoginAttempts(req) {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    loginAttempts.delete(ip);
}

// =====================================================================
// AUDIT LOGGING HELPER (TQM Q09 & ISO / SOC-2 Compliance)
// =====================================================================

async function logAudit(req, { action, entityType = null, entityId = null, details = null, libraryId = null, userId = null, userName = null, userRole = null }) {
    try {
        const libId = libraryId !== undefined && libraryId !== null ? libraryId : (req?.user?.libraryId || 1);
        const uId = userId !== undefined ? userId : (req?.user?.librarianId || null);
        const uName = userName || req?.user?.name || 'System';
        const uRole = userRole || req?.user?.role || 'librarian';
        const ip = req?.ip || req?.connection?.remoteAddress || '127.0.0.1';
        const detailsStr = typeof details === 'object' ? JSON.stringify(details) : (details ? String(details) : null);
        const entityIdStr = entityId !== null && entityId !== undefined ? String(entityId) : null;

        await db.query(`
            INSERT INTO audit_logs (library_id, user_id, user_name, user_role, action, entity_type, entity_id, details, ip_address)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [libId, uId, uName, uRole, action, entityType, entityIdStr, detailsStr, ip]);
    } catch (e) {
        logger.warn(`[HS Audit] Failed to record audit log: ${e.message}`, { action, entityType });
    }
}


// =====================================================================
// AUTHENTICATION MIDDLEWARE
// =====================================================================

function normalizeRole(role) {
    if (!role) return 'librarian';
    const r = String(role).trim().toLowerCase();
    if (r === 'admin' || r === 'owner') return 'library_owner';
    return r;
}

function authenticateLibrarian(req, res, next) {
    const authHeader = req.headers['authorization'] || req.headers['x-auth-token'];
    let token = null;

    if (authHeader) {
        if (authHeader.startsWith('Bearer ')) {
            token = authHeader.substring(7).trim();
        } else {
            token = authHeader.trim();
        }
    }

    if (!token) {
        return next(new UnauthorizedError('Authentication required. Please sign in to your library.'));
    }

    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        decoded.normalizedRole = normalizeRole(decoded.role);
        req.user = decoded; // { librarianId, libraryId, email, name, libraryName, role, normalizedRole }
        next();
    } catch (err) {
        return next(new UnauthorizedError('Session expired or invalid authentication token. Please sign in again.'));
    }
}

function authorizeRoles(...allowedRoles) {
    return (req, res, next) => {
        if (!req.user) {
            return next(new UnauthorizedError('Authentication required.'));
        }
        const userRole = normalizeRole(req.user.role);
        const normalizedAllowed = allowedRoles.map(normalizeRole);
        if (!normalizedAllowed.includes(userRole)) {
            return next(new ForbiddenError(`Access denied. Required role: ${allowedRoles.join(' or ')}.`));
        }
        next();
    };
}

// =====================================================================
// AUTHENTICATION ROUTES (REGISTER, LOGIN, ME, LOGOUT)
// =====================================================================

/**
 * Public: Health & System Status Endpoint
 * GET /api/health
 */
app.get('/api/health', async (req, res) => {
    const dbInfo = db.getDbInfo();
    const integrityStatus = db.checkDatabaseIntegrity ? db.checkDatabaseIntegrity() : 'ok';
    let libraryCount = 1;
    try {
        const libRows = await db.query('SELECT COUNT(*) as count FROM libraries');
        libraryCount = libRows[0]?.count || 1;
    } catch (e) {
        // ignore
    }

    res.json({
        status: 'ok',
        appName: 'HS Library Multi-Tenant Management System',
        version: '2.5.0-MultiLibrary',
        serverTime: new Date().toISOString(),
        uptime: process.uptime(),
        database: {
            engine: dbInfo.type,
            connected: dbInfo.connected,
            name: dbInfo.database,
            host: dbInfo.host,
            port: dbInfo.port,
            isFallback: dbInfo.isFallback,
            message: dbInfo.statusMessage,
            integrity: integrityStatus,
            totalLibraries: libraryCount
        }
    });
});

/**
 * Public: List active registered libraries for staff/student registration dropdown
 * GET /api/auth/libraries
 */
app.get('/api/auth/libraries', async (req, res, next) => {
    try {
        const libs = await db.query("SELECT id, name FROM libraries WHERE status = 'active' ORDER BY name ASC");
        res.json({ success: true, libraries: libs });
    } catch (err) {
        next(err);
    }
});

/**
 * 1. Register a New Library or Join Existing Library as Librarian / Student
 * POST /api/auth/register
 */
app.post('/api/auth/register', async (req, res, next) => {
    try {
        const {
            library_name,
            existing_library_id,
            join_existing,
            role: requestedRole,
            student_id: requestedStudentId,
            department: requestedDept,
            name,
            email,
            password,
            confirm_password,
            phone
        } = req.body;

        const targetRole = normalizeRole(requestedRole || 'library_owner');
        if (!['library_owner', 'librarian', 'student'].includes(targetRole)) {
            return res.status(403).json({ error: 'Selected role cannot be self-registered.' });
        }

        const isJoiningExisting = Boolean(join_existing) || Boolean(existing_library_id) || (targetRole !== 'library_owner');

        // Validation
        if (!isJoiningExisting && (!library_name || library_name.trim().length < 2)) {
            return res.status(400).json({ error: 'Library name must be at least 2 characters long.' });
        }
        if (isJoiningExisting && !existing_library_id && (!library_name || library_name.trim().length < 2)) {
            return res.status(400).json({ error: 'Please select or enter an existing registered library.' });
        }
        if (!name || name.trim().length < 2) {
            return res.status(400).json({ error: 'Full name must be at least 2 characters long.' });
        }
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!email || !emailRegex.test(email.trim())) {
            return res.status(400).json({ error: 'A valid email address is required.' });
        }
        if (!password || password.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
        }
        if (password !== confirm_password) {
            return res.status(400).json({ error: 'Password and confirm password do not match.' });
        }

        const cleanName = name.trim();
        const cleanEmail = email.trim().toLowerCase();
        const cleanPhone = phone && phone.trim() ? phone.trim() : null;

        // Check if email already exists
        const existingLibrarian = await db.query('SELECT id FROM librarians WHERE LOWER(email) = ?', [cleanEmail]);
        if (existingLibrarian.length > 0) {
            return res.status(409).json({ error: 'An account with this email address already exists. Please sign in or use another email.' });
        }

        const passwordHash = await bcrypt.hash(password, 10);
        let result;
        let finalLibName;

        if (!isJoiningExisting) {
            const cleanLibName = library_name.trim();
            const existingLib = await db.query('SELECT id FROM libraries WHERE LOWER(name) = ?', [cleanLibName.toLowerCase()]);
            if (existingLib.length > 0) {
                return res.status(409).json({ error: `A library named "${cleanLibName}" is already registered. Please choose another distinct name.` });
            }
            finalLibName = cleanLibName;

            result = await db.transaction(async (txQuery) => {
                const libInsert = await txQuery("INSERT INTO libraries (name, status) VALUES (?, 'active')", [cleanLibName]);
                const newLibraryId = libInsert.insertId;

                const librarianInsert = await txQuery(`
                    INSERT INTO librarians (library_id, name, email, password_hash, phone, role, is_active)
                    VALUES (?, ?, ?, ?, ?, ?, 1)
                `, [newLibraryId, cleanName, cleanEmail, passwordHash, cleanPhone, targetRole]);

                return {
                    libraryId: newLibraryId,
                    librarianId: librarianInsert.insertId,
                    studentRefId: null
                };
            });

            // Seed 20 Nursery to Class 12 Hindi & English books for new library
            try {
                const { SCHOOL_K12_BOOKS } = require('./schoolBooks');
                for (const b of SCHOOL_K12_BOOKS) {
                    const bInsert = await db.query(
                        'INSERT INTO books (library_id, title, author, category, language, isbn, shelf, publication_year, cover_image, description, status, total_copies, available_copies) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)',
                        [result.libraryId, b.title, b.author, b.category, b.language, b.isbn, b.shelf, b.publication_year, b.cover_image, b.description, b.status]
                    );
                    await db.query('UPDATE books SET barcode_code = ? WHERE id = ?', [`HSL-${result.libraryId}-${bInsert.insertId}`, bInsert.insertId]);
                }
            } catch (seedErr) {
                console.warn('[HS Library Auth] Auto-seeding school books failed:', seedErr.message);
            }
        } else {
            let libRows = [];
            if (existing_library_id) {
                libRows = await db.query('SELECT id, name, status FROM libraries WHERE id = ?', [Number(existing_library_id)]);
            } else {
                libRows = await db.query('SELECT id, name, status FROM libraries WHERE LOWER(name) = ?', [library_name.trim().toLowerCase()]);
            }
            if (!libRows.length) {
                return res.status(404).json({ error: 'Selected library does not exist.' });
            }
            if (libRows[0].status && libRows[0].status !== 'active') {
                return res.status(403).json({ error: 'Selected library is currently inactive.' });
            }
            const targetLibraryId = libRows[0].id;
            finalLibName = libRows[0].name;

            result = await db.transaction(async (txQuery) => {
                let studentRefId = null;
                if (targetRole === 'student') {
                    const code = (requestedStudentId && requestedStudentId.trim())
                        ? requestedStudentId.trim().toUpperCase()
                        : `STU-${Date.now().toString().slice(-6)}`;
                    const existingStu = await txQuery('SELECT id FROM students WHERE library_id = ? AND (LOWER(email) = ? OR LOWER(student_id) = ?)', [targetLibraryId, cleanEmail, code.toLowerCase()]);
                    if (existingStu.length > 0) {
                        studentRefId = existingStu[0].id;
                    } else {
                        const sIns = await txQuery(
                            "INSERT INTO students (library_id, student_id, name, email, department, phone, membership_status) VALUES (?, ?, ?, ?, ?, ?, 'active')",
                            [targetLibraryId, code, cleanName, cleanEmail, (requestedDept && requestedDept.trim()) || 'General Studies', cleanPhone]
                        );
                        studentRefId = sIns.insertId;
                    }
                }
                const userIns = await txQuery(`
                    INSERT INTO librarians (library_id, name, email, password_hash, phone, role, student_ref_id, is_active)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
                `, [targetLibraryId, cleanName, cleanEmail, passwordHash, cleanPhone, targetRole, studentRefId]);

                return {
                    libraryId: targetLibraryId,
                    librarianId: userIns.insertId,
                    studentRefId
                };
            });
        }

        await logAudit(req, {
            action: 'AUTH_REGISTER',
            entityType: 'librarian',
            entityId: result.librarianId,
            details: { library: finalLibName, email: cleanEmail, role: targetRole },
            libraryId: result.libraryId,
            userId: result.librarianId,
            userName: cleanName,
            userRole: targetRole
        });

        const token = jwt.sign({
            librarianId: result.librarianId,
            libraryId: result.libraryId,
            studentRefId: result.studentRefId || null,
            email: cleanEmail,
            name: cleanName,
            libraryName: finalLibName,
            role: targetRole
        }, JWT_SECRET, { expiresIn: '7d' });

        res.status(201).json({
            success: true,
            message: `Account registered successfully under "${finalLibName}"!`,
            token,
            user: {
                id: result.librarianId,
                name: cleanName,
                email: cleanEmail,
                phone: cleanPhone,
                role: targetRole,
                studentRefId: result.studentRefId || null,
                libraryId: result.libraryId,
                libraryName: finalLibName
            }
        });
    } catch (err) {
        next(err);
    }
});

/**
 * 2. Authenticate User and Resolve Library + Role
 * POST /api/auth/login
 */
app.post('/api/auth/login', rateLimitLogin, async (req, res, next) => {
    try {
        const { library_name, email, password, rememberMe } = req.body;

        if (!email || !password) {
            return res.status(400).json({ error: 'Please provide both email address and password.' });
        }

        const cleanEmail = email.trim().toLowerCase();

        const users = await db.query(`
            SELECT 
                l.id,
                l.library_id,
                l.name,
                l.email,
                l.password_hash,
                l.phone,
                l.role,
                l.student_ref_id,
                l.is_active,
                lib.name as library_name,
                lib.status as library_status
            FROM librarians l
            JOIN libraries lib ON l.library_id = lib.id
            WHERE LOWER(l.email) = ?
        `, [cleanEmail]);

        if (users.length === 0) {
            recordFailedLogin(req);
            return res.status(401).json({ error: 'Invalid credentials or library details.' });
        }

        const librarian = users[0];
        const passwordMatch = await bcrypt.compare(password, librarian.password_hash);
        if (!passwordMatch) {
            recordFailedLogin(req);
            return res.status(401).json({ error: 'Invalid credentials or library details.' });
        }

        const normRole = normalizeRole(librarian.role);
        if (librarian.is_active === 0) {
            return res.status(403).json({ error: 'Your account has been deactivated. Contact your library administrator.' });
        }
        if (normRole !== 'super_admin' && librarian.library_status && librarian.library_status !== 'active') {
            return res.status(403).json({ error: 'Your institution library is currently suspended. Contact Super Admin.' });
        }

        if (library_name && library_name.trim()) {
            const cleanLibName = library_name.trim().toLowerCase();
            const actualLibName = (librarian.library_name || '').toLowerCase();
            if (cleanLibName !== actualLibName && !actualLibName.includes(cleanLibName) && !cleanLibName.includes(actualLibName)) {
                console.log(`[HS Library] User specified "${cleanLibName}" but registered to "${actualLibName}". Permitting login on verified credentials.`);
            }
        }

        resetLoginAttempts(req);

        await db.query("UPDATE librarians SET last_login_at = NOW() WHERE id = ?", [librarian.id]);

        const tokenExpiry = rememberMe ? '30d' : '24h';
        await logAudit(req, {
            action: 'AUTH_LOGIN',
            entityType: 'librarian',
            entityId: librarian.id,
            details: { email: cleanEmail, role: normRole, rememberMe: Boolean(rememberMe) },
            libraryId: librarian.library_id,
            userId: librarian.id,
            userName: librarian.name,
            userRole: normRole
        });

        const token = jwt.sign({
            librarianId: librarian.id,
            libraryId: librarian.library_id,
            studentRefId: librarian.student_ref_id || null,
            email: librarian.email,
            name: librarian.name,
            libraryName: librarian.library_name,
            role: normRole
        }, JWT_SECRET, { expiresIn: tokenExpiry });

        res.json({
            success: true,
            message: `Welcome back, ${librarian.name}!`,
            token,
            rememberMe: Boolean(rememberMe),
            user: {
                id: librarian.id,
                name: librarian.name,
                email: librarian.email,
                phone: librarian.phone,
                role: normRole,
                studentRefId: librarian.student_ref_id || null,
                libraryId: librarian.library_id,
                libraryName: librarian.library_name
            }
        });
    } catch (err) {
        next(err);
    }
});

/**
 * 3. Get Authenticated Librarian Profile
 * GET /api/auth/me
 */
app.get('/api/auth/me', authenticateLibrarian, async (req, res, next) => {
    try {
        const users = await db.query(`
            SELECT 
                l.id,
                l.library_id,
                l.name,
                l.email,
                l.phone,
                l.role,
                l.student_ref_id,
                l.is_active,
                lib.name as library_name,
                lib.status as library_status,
                lib.created_at as library_created_at
            FROM librarians l
            JOIN libraries lib ON l.library_id = lib.id
            WHERE l.id = ? AND l.library_id = ?
        `, [req.user.librarianId, req.user.libraryId]);

        if (users.length === 0) {
            return res.status(404).json({ error: 'User account not found.' });
        }

        const u = users[0];
        u.role = normalizeRole(u.role);

        res.json({
            authenticated: true,
            user: u
        });
    } catch (err) {
        next(err);
    }
});

/**
 * 4. Logout Endpoint
 * POST /api/auth/logout
 */
app.post('/api/auth/logout', (req, res) => {
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
        try {
            const decoded = jwt.verify(authHeader.substring(7).trim(), JWT_SECRET);
            logAudit(req, {
                action: 'AUTH_LOGOUT',
                entityType: 'librarian',
                entityId: decoded.librarianId,
                details: { email: decoded.email },
                libraryId: decoded.libraryId,
                userId: decoded.librarianId,
                userName: decoded.name,
                userRole: decoded.role
            });
        } catch (_) {}
    }
    res.json({ success: true, message: 'Logged out successfully.' });
});

/**
 * 5. Request Password Reset Link / Token
 * POST /api/auth/forgot-password
 */
app.post('/api/auth/forgot-password', rateLimitLogin, async (req, res, next) => {
    try {
        const { email } = req.body;
        if (!email || !email.trim()) {
            return res.status(400).json({ error: 'Please enter your registered email address.' });
        }

        const cleanEmail = email.trim().toLowerCase();
        const users = await db.query(
            'SELECT id, name, email, library_id FROM librarians WHERE LOWER(email) = ?',
            [cleanEmail]
        );

        // Security Requirement: Never reveal whether an email account exists
        if (users.length === 0) {
            return res.json({
                success: true,
                message: 'If an account is associated with this email, password reset instructions have been generated.'
            });
        }

        const librarian = users[0];

        // Generate cryptographically secure random token (32 bytes = 64 hex chars)
        const rawToken = crypto.randomBytes(32).toString('hex');

        // Store ONLY the secure SHA-256 hash in database
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

        // 1 hour expiry
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const expiresStr = expiresAt.toISOString();

        await db.query(
            'UPDATE librarians SET reset_token_hash = ?, reset_token_expires = ? WHERE id = ?',
            [tokenHash, expiresStr, librarian.id]
        );

        // For local development / testing without configured SMTP:
        // Provide safe testing workflow with devToken and devResetUrl
        const isSmtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER);

        res.json({
            success: true,
            message: 'If an account is associated with this email, password reset instructions have been generated.',
            devMode: !isSmtpConfigured,
            devResetUrl: !isSmtpConfigured ? `/#reset-password?token=${rawToken}` : undefined,
            devToken: !isSmtpConfigured ? rawToken : undefined,
            resetToken: !isSmtpConfigured ? rawToken : undefined
        });
    } catch (err) {
        next(err);
    }
});

/**
 * 6. Verify Password Reset Token
 * POST /api/auth/verify-reset-token
 */
app.post('/api/auth/verify-reset-token', async (req, res, next) => {
    try {
        const { token } = req.body;
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ valid: false, error: 'Reset token is required.' });
        }

        const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
        const rows = await db.query(
            'SELECT id, email, reset_token_expires FROM librarians WHERE reset_token_hash = ?',
            [tokenHash]
        );

        if (rows.length === 0) {
            return res.status(400).json({ valid: false, error: 'Password reset link is invalid or has already been used.' });
        }

        const librarian = rows[0];
        const expiryDate = new Date(librarian.reset_token_expires);

        if (expiryDate < new Date()) {
            return res.status(400).json({ valid: false, error: 'Password reset link has expired. Please request a new one.' });
        }

        res.json({
            valid: true,
            email: librarian.email
        });
    } catch (err) {
        next(err);
    }
});

/**
 * 7. Execute Password Reset
 * POST /api/auth/reset-password
 */
app.post('/api/auth/reset-password', rateLimitLogin, async (req, res, next) => {
    try {
        const { token, newPassword, confirmPassword } = req.body;

        if (!token || typeof token !== 'string') {
            return res.status(400).json({ error: 'Reset token is required.' });
        }

        if (!newPassword || typeof newPassword !== 'string') {
            return res.status(400).json({ error: 'Please enter your new password.' });
        }

        if (newPassword !== confirmPassword) {
            return res.status(400).json({ error: 'Passwords do not match. Please verify both fields.' });
        }

        // Validate password strength: min 8 characters, at least 1 uppercase, 1 lowercase, 1 digit
        if (newPassword.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters in length.' });
        }
        if (!/[A-Z]/.test(newPassword) || !/[a-z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
            return res.status(400).json({ error: 'Password must include uppercase, lowercase, and numeric characters.' });
        }

        const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
        const rows = await db.query(
            'SELECT id, email, name, reset_token_expires FROM librarians WHERE reset_token_hash = ?',
            [tokenHash]
        );

        if (rows.length === 0) {
            return res.status(400).json({ error: 'Invalid or already used password reset token.' });
        }

        const librarian = rows[0];
        const expiryDate = new Date(librarian.reset_token_expires);

        if (expiryDate < new Date()) {
            await db.query(
                'UPDATE librarians SET reset_token_hash = NULL, reset_token_expires = NULL WHERE id = ?',
                [librarian.id]
            );
            return res.status(400).json({ error: 'Password reset token has expired. Please request a new link.' });
        }

        // Hash new password using bcrypt
        const salt = await bcrypt.genSalt(10);
        const newHash = await bcrypt.hash(newPassword, salt);

        // Update password and invalidate single-use token immediately
        await db.query(
            'UPDATE librarians SET password_hash = ?, reset_token_hash = NULL, reset_token_expires = NULL WHERE id = ?',
            [newHash, librarian.id]
        );

        res.json({
            success: true,
            message: 'Your password has been successfully reset! You can now sign in with your new password.'
        });
    } catch (err) {
        next(err);
    }
});

/**
 * 8. Upload Book Cover Image
 * POST /api/upload/cover
 */
app.post('/api/upload/cover', authenticateLibrarian, (req, res) => {
    uploadCoverMiddleware.single('coverImage')(req, res, (err) => {
        if (err instanceof multer.MulterError) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ error: 'Cover image exceeds 5 MB limit. Please select a smaller image file.' });
            }
            return res.status(400).json({ error: `File upload error: ${err.message}` });
        } else if (err) {
            return res.status(400).json({ error: err.message });
        }

        if (!req.file) {
            return res.status(400).json({ error: 'Please select an image file (JPG, JPEG, PNG, or WEBP).' });
        }

        const coverUrl = `/uploads/covers/${req.file.filename}`;
        res.json({
            success: true,
            cover_image: coverUrl,
            filename: req.file.originalname,
            size: req.file.size
        });
    });
});

// =====================================================================
// PROTECTED LIBRARY ENDPOINTS (STRICT DATA ISOLATION)
// Every query below is strictly scoped to req.user.libraryId
// =====================================================================

/**
 * 5. Scoped Dashboard Statistics
 * GET /api/stats
 */
app.get('/api/stats', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;

        // Books counts scoped to library
        const totalBooksRows = await db.query('SELECT COUNT(*) as count FROM books WHERE library_id = ?', [libraryId]);
        const availableBooksRows = await db.query("SELECT COUNT(*) as count FROM books WHERE library_id = ? AND status = 'available'", [libraryId]);
        const issuedBooksRows = await db.query("SELECT COUNT(*) as count FROM books WHERE library_id = ? AND status = 'issued'", [libraryId]);

        // Students count scoped to library
        const totalStudentsRows = await db.query('SELECT COUNT(*) as count FROM students WHERE library_id = ?', [libraryId]);

        // Overdue count scoped to library
        const overdueRows = await db.query(`
            SELECT COUNT(*) as count 
            FROM issues 
            WHERE library_id = ? AND return_date IS NULL AND due_date < CURDATE()
        `, [libraryId]);

        // Total historical transactions scoped to library
        const totalIssuesRows = await db.query('SELECT COUNT(*) as count FROM issues WHERE library_id = ?', [libraryId]);

        // Active borrowers count scoped to library
        const activeBorrowersRows = await db.query(`
            SELECT COUNT(DISTINCT student_id) as count 
            FROM issues 
            WHERE library_id = ? AND return_date IS NULL
        `, [libraryId]);

        // Category breakdown scoped to library
        const categoryRows = await db.query(`
            SELECT category, COUNT(*) as count 
            FROM books 
            WHERE library_id = ?
            GROUP BY category 
            ORDER BY count DESC
        `, [libraryId]);

        // Recent activity feed scoped to library
        const recentActivity = await db.query(`
            SELECT 
                i.id,
                i.issue_date,
                i.due_date,
                i.return_date,
                i.status,
                b.title as book_title,
                s.name as student_name,
                s.student_id as student_code
            FROM issues i
            JOIN books b ON i.book_id = b.id
            JOIN students s ON i.student_id = s.id
            WHERE i.library_id = ?
            ORDER BY i.id DESC
            LIMIT 6
        `, [libraryId]);

        res.json({
            libraryId,
            libraryName: req.user.libraryName,
            totalBooks: totalBooksRows[0]?.count || 0,
            availableBooks: availableBooksRows[0]?.count || 0,
            issuedBooks: issuedBooksRows[0]?.count || 0,
            totalStudents: totalStudentsRows[0]?.count || 0,
            overdueBooks: overdueRows[0]?.count || 0,
            totalTransactions: totalIssuesRows[0]?.count || 0,
            activeBorrowers: activeBorrowersRows[0]?.count || 0,
            categoryCounts: categoryRows,
            recentActivity
        });
    } catch (err) {
        next(err);
    }
});

/**
 * 6. Scoped Books Management
 * GET /api/books
 */
app.get('/api/books', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const { search, category, language, status, sort } = req.query;

        let sql = `
            SELECT 
                b.id,
                b.library_id,
                b.title,
                b.author,
                b.publisher,
                b.category,
                b.language,
                b.isbn,
                b.barcode_code,
                b.shelf,
                b.rack,
                b.total_copies,
                b.available_copies,
                b.publication_year,
                b.cover_image,
                b.description,
                b.status,
                b.created_at,
                i.id as active_issue_id,
                s.name as borrower_name,
                s.student_id as borrower_student_code,
                (SELECT ROUND(AVG(r.rating), 1) FROM book_reviews r WHERE r.book_id = b.id AND r.library_id = b.library_id) as avg_rating,
                (SELECT COUNT(*) FROM book_reviews r WHERE r.book_id = b.id AND r.library_id = b.library_id) as review_count
            FROM books b
            LEFT JOIN issues i ON b.id = i.book_id AND i.return_date IS NULL AND i.library_id = ?
            LEFT JOIN students s ON i.student_id = s.id AND s.library_id = ?
            WHERE b.library_id = ?
        `;
        const params = [libraryId, libraryId, libraryId];

        if (search && search.trim() !== '') {
            sql += ` AND (b.title LIKE ? OR b.author LIKE ? OR b.isbn LIKE ? OR b.category LIKE ? OR b.publisher LIKE ? OR b.barcode_code LIKE ?)`;
            const q = `%${search.trim()}%`;
            params.push(q, q, q, q, q, q);
        }

        if (category && category !== 'All') {
            sql += ` AND b.category = ?`;
            params.push(category);
        }

        if (language && language !== 'All') {
            sql += ` AND b.language = ?`;
            params.push(language);
        }

        if (status && status !== 'All') {
            sql += ` AND b.status = ?`;
            params.push(status.toLowerCase());
        }

        switch (sort) {
            case 'title_desc':
                sql += ' ORDER BY b.title DESC';
                break;
            case 'author_asc':
                sql += ' ORDER BY b.author ASC';
                break;
            case 'oldest':
                sql += ' ORDER BY b.id ASC';
                break;
            case 'newest':
            default:
                sql += ' ORDER BY b.id DESC';
                break;
        }

        const books = await db.query(sql, params);
        res.json(books);
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/books/:id (Single book details scoped to library)
 */
app.get('/api/books/:id', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bookId = validator.validateId(req.params.id, 'Book ID');

        const rows = await db.query(`
            SELECT 
                b.*,
                i.id as active_issue_id,
                i.issue_date as active_issue_date,
                i.due_date as active_due_date,
                s.name as borrower_name,
                s.student_id as borrower_student_code,
                s.email as borrower_email,
                s.phone as borrower_phone
            FROM books b
            LEFT JOIN issues i ON b.id = i.book_id AND i.return_date IS NULL AND i.library_id = ?
            LEFT JOIN students s ON i.student_id = s.id AND s.library_id = ?
            WHERE b.id = ? AND b.library_id = ?
        `, [libraryId, libraryId, bookId, libraryId]);

        if (rows.length === 0) {
            throw new NotFoundError('Book not found in your library catalog.');
        }

        res.json(rows[0]);
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/books (Add book strictly to authenticated library)
 */
app.post('/api/books', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bookData = validator.validateBookInput(req.body);

        // Check for duplicate title & author within this library
        const existing = await db.query(
            'SELECT id, isbn, publication_year, language FROM books WHERE library_id = ? AND LOWER(title) = LOWER(?) AND LOWER(author) = LOWER(?)',
            [libraryId, bookData.title, bookData.author]
        );

        if (existing.length > 0) {
            const isDistinctEdition = existing.every(e => {
                const diffIsbn = bookData.isbn && e.isbn && bookData.isbn !== e.isbn;
                const diffYear = bookData.publication_year && e.publication_year && bookData.publication_year !== e.publication_year;
                const diffLang = bookData.language && e.language && bookData.language.toLowerCase() !== e.language.toLowerCase();
                return diffIsbn || diffYear || diffLang;
            });

            if (!isDistinctEdition) {
                throw new ConflictError(`A book with title "${bookData.title}" by "${bookData.author}" already exists in your library catalog. If this is a separate edition, please provide a distinct publication year or ISBN.`);
            }
        }

        const initialStatus = bookData.available_copies > 0 ? 'available' : 'issued';
        const result = await db.query(
            'INSERT INTO books (library_id, title, author, publisher, category, language, isbn, barcode_code, shelf, rack, total_copies, available_copies, publication_year, cover_image, description, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [libraryId, bookData.title, bookData.author, bookData.publisher, bookData.category, bookData.language, bookData.isbn, bookData.barcode_code, bookData.shelf, bookData.rack, bookData.total_copies, bookData.available_copies, bookData.publication_year, bookData.cover_image, bookData.description, initialStatus]
        );

        const finalBarcode = bookData.barcode_code || `HSL-${libraryId}-${result.insertId}`;
        if (!bookData.barcode_code) {
            await db.query('UPDATE books SET barcode_code = ? WHERE id = ? AND library_id = ?', [finalBarcode, result.insertId, libraryId]);
        }

        const newBook = await db.query('SELECT * FROM books WHERE id = ? AND library_id = ?', [result.insertId, libraryId]);
        logger.info(`Book added: "${bookData.title}" (ID: ${result.insertId})`, { libraryId, bookId: result.insertId });
        await logAudit(req, {
            action: 'BOOK_CREATE',
            entityType: 'book',
            entityId: result.insertId,
            details: { title: bookData.title, author: bookData.author, isbn: bookData.isbn, copies: bookData.total_copies }
        });
        res.status(201).json(newBook[0]);
    } catch (err) {
        next(err);
    }
});

/**
 * PUT /api/books/:id (Edit book strictly within authenticated library)
 */
app.put('/api/books/:id', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bookId = validator.validateId(req.params.id, 'Book ID');
        const existingRows = await db.query('SELECT * FROM books WHERE id = ? AND library_id = ?', [bookId, libraryId]);
        if (!existingRows.length) {
            throw new NotFoundError('Book not found in your library catalog.');
        }
        const cur = existingRows[0];
        const bookData = validator.validateBookInput({ ...cur, ...req.body }, true);

        const newTotal = req.body.total_copies !== undefined ? bookData.total_copies : (cur.total_copies || 1);
        const activeCountRows = await db.query('SELECT COUNT(*) as c FROM issues WHERE book_id = ? AND library_id = ? AND return_date IS NULL', [bookId, libraryId]);
        const activeCount = activeCountRows[0]?.c || 0;
        const newAvail = req.body.available_copies !== undefined
            ? bookData.available_copies
            : Math.max(0, newTotal - activeCount);
        const newStatus = newAvail > 0 ? 'available' : 'issued';

        await db.query(`
            UPDATE books 
            SET title = ?, author = ?, publisher = ?, category = ?, language = ?, isbn = ?, barcode_code = ?, shelf = ?, rack = ?, total_copies = ?, available_copies = ?, publication_year = ?, cover_image = ?, description = ?, status = ?
            WHERE id = ? AND library_id = ?
        `, [
            bookData.title ?? cur.title,
            bookData.author ?? cur.author,
            bookData.publisher ?? cur.publisher,
            bookData.category ?? cur.category,
            bookData.language ?? cur.language,
            bookData.isbn !== undefined ? bookData.isbn : cur.isbn,
            bookData.barcode_code || cur.barcode_code || `HSL-${libraryId}-${bookId}`,
            bookData.shelf ?? cur.shelf,
            bookData.rack ?? cur.rack,
            newTotal,
            newAvail,
            bookData.publication_year ?? cur.publication_year,
            req.body.cover_image !== undefined ? bookData.cover_image : cur.cover_image,
            req.body.description !== undefined ? bookData.description : cur.description,
            newStatus,
            bookId,
            libraryId
        ]);

        const updated = await db.query('SELECT * FROM books WHERE id = ? AND library_id = ?', [bookId, libraryId]);
        logger.info(`Book updated: "${updated[0].title}" (ID: ${bookId})`, { libraryId, bookId });
        await logAudit(req, {
            action: 'BOOK_UPDATE',
            entityType: 'book',
            entityId: bookId,
            details: { title: updated[0].title, author: updated[0].author, totalCopies: newTotal }
        });
        res.json(updated[0]);
    } catch (err) {
        next(err);
    }
});

/**
 * GET & POST /api/books/:id/reviews (Ratings & Reviews)
 */
app.get('/api/books/:id/reviews', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bookId = validator.validateId(req.params.id, 'Book ID');
        const reviews = await db.query('SELECT * FROM book_reviews WHERE book_id = ? AND library_id = ? ORDER BY id DESC', [bookId, libraryId]);
        const avg = reviews.length ? Math.round((reviews.reduce((s, r) => s + r.rating, 0) / reviews.length) * 10) / 10 : null;
        res.json({ success: true, averageRating: avg, count: reviews.length, reviews });
    } catch (err) {
        next(err);
    }
});

app.post('/api/books/:id/reviews', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bookId = validator.validateId(req.params.id, 'Book ID');
        const bookCheck = await db.query('SELECT id FROM books WHERE id = ? AND library_id = ?', [bookId, libraryId]);
        if (!bookCheck.length) throw new NotFoundError('Book not found in your library.');

        const { rating, review_text } = validator.validateReviewInput(req.body);
        const ins = await db.query(
            'INSERT INTO book_reviews (library_id, book_id, reviewer_name, reviewer_role, rating, review_text) VALUES (?, ?, ?, ?, ?, ?)',
            [libraryId, bookId, req.user.name, req.user.normalizedRole, rating, review_text]
        );
        const rows = await db.query('SELECT * FROM book_reviews WHERE id = ?', [ins.insertId]);
        res.status(201).json({ success: true, review: rows[0] });
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/recommendations (Personalized or Popular Available Book Recommendations)
 */
app.get('/api/recommendations', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        let preferredCategories = [];

        if (req.user.normalizedRole === 'student') {
            const stuRows = await db.query('SELECT id FROM students WHERE library_id = ? AND (id = ? OR LOWER(email) = ?)', [libraryId, req.user.studentRefId || 0, req.user.email]);
            if (stuRows.length) {
                const cats = await db.query(`
                    SELECT b.category, COUNT(*) as cnt
                    FROM issues i JOIN books b ON i.book_id = b.id
                    WHERE i.library_id = ? AND i.student_id = ?
                    GROUP BY b.category ORDER BY cnt DESC LIMIT 3
                `, [libraryId, stuRows[0].id]);
                preferredCategories = cats.map(c => c.category);
            }
        }

        let recs = [];
        if (preferredCategories.length > 0) {
            const placeholders = preferredCategories.map(() => '?').join(',');
            recs = await db.query(`
                SELECT b.*, (SELECT ROUND(AVG(r.rating), 1) FROM book_reviews r WHERE r.book_id = b.id AND r.library_id = b.library_id) as avg_rating
                FROM books b
                WHERE b.library_id = ? AND b.status = 'available' AND b.category IN (${placeholders})
                ORDER BY COALESCE(avg_rating, 4) DESC, b.id DESC LIMIT 6
            `, [libraryId, ...preferredCategories]);
        }

        if (recs.length < 6) {
            const existingIds = new Set(recs.map(r => r.id));
            const popular = await db.query(`
                SELECT b.*,
                    (SELECT COUNT(*) FROM issues i WHERE i.book_id = b.id AND i.library_id = b.library_id) as demand_count,
                    (SELECT ROUND(AVG(r.rating), 1) FROM book_reviews r WHERE r.book_id = b.id AND r.library_id = b.library_id) as avg_rating
                FROM books b
                WHERE b.library_id = ? AND b.status = 'available'
                ORDER BY demand_count DESC, COALESCE(avg_rating, 0) DESC, b.id DESC
                LIMIT 10
            `, [libraryId]);
            for (const p of popular) {
                if (!existingIds.has(p.id) && recs.length < 6) {
                    recs.push(p);
                }
            }
        }

        res.json({ success: true, basedOnCategories: preferredCategories, recommendations: recs });
    } catch (err) {
        next(err);
    }
});

/**
 * DELETE /api/books/:id (Delete book strictly within authenticated library)
 */
app.delete('/api/books/:id', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bookId = validator.validateId(req.params.id, 'Book ID');

        // Check if book exists in this library
        const bookCheck = await db.query('SELECT id, status FROM books WHERE id = ? AND library_id = ?', [bookId, libraryId]);
        if (bookCheck.length === 0) {
            throw new NotFoundError('Book not found in your library catalog.');
        }

        // Check if book is currently on loan
        const activeLoans = await db.query(
            'SELECT id FROM issues WHERE book_id = ? AND library_id = ? AND return_date IS NULL',
            [bookId, libraryId]
        );
        if (activeLoans.length > 0) {
            throw new ConflictError('Cannot delete this book because it is currently issued to a student. Please return the book first.');
        }

        await db.transaction(async (txQuery) => {
            await txQuery('DELETE FROM issues WHERE book_id = ? AND library_id = ?', [bookId, libraryId]);
            await txQuery('DELETE FROM books WHERE id = ? AND library_id = ?', [bookId, libraryId]);
        });

        logger.info(`Book deleted: ID ${bookId}`, { libraryId, bookId });
        await logAudit(req, {
            action: 'BOOK_DELETE',
            entityType: 'book',
            entityId: bookId,
            details: { bookId }
        });
        res.json({ success: true, message: 'Book deleted successfully from your library catalog.' });
    } catch (err) {
        next(err);
    }
});

/**
 * 7. Scoped Students Management
 * GET /api/students
 */
app.get('/api/students', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const { search, sort } = req.query;

        let sql = `
            SELECT 
                s.id,
                s.library_id,
                s.student_id,
                s.name,
                s.email,
                s.department,
                s.phone,
                s.membership_status,
                s.reading_goal_books,
                s.created_at,
                (SELECT COUNT(*) FROM issues i WHERE i.student_id = s.id AND i.library_id = ? AND i.return_date IS NULL) as active_borrowed_count,
                (SELECT COUNT(*) FROM issues i WHERE i.student_id = s.id AND i.library_id = ?) as total_borrowed_count,
                (SELECT COALESCE(SUM(f.amount), 0) FROM fines f WHERE f.student_id = s.id AND f.library_id = ? AND f.status = 'pending') as pending_fine_amount
            FROM students s
            WHERE s.library_id = ?
        `;
        const params = [libraryId, libraryId, libraryId, libraryId];

        if (search && search.trim() !== '') {
            sql += ` AND (s.name LIKE ? OR s.student_id LIKE ? OR s.email LIKE ? OR s.department LIKE ?)`;
            const q = `%${search.trim()}%`;
            params.push(q, q, q, q);
        }

        switch (sort) {
            case 'name_desc':
                sql += ' ORDER BY s.name DESC';
                break;
            case 'id_desc':
                sql += ' ORDER BY s.student_id DESC';
                break;
            case 'most_active':
                sql += ' ORDER BY active_borrowed_count DESC, total_borrowed_count DESC';
                break;
            case 'name_asc':
            default:
                sql += ' ORDER BY s.name ASC';
                break;
        }

        const students = await db.query(sql, params);
        res.json(students);
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/students (Register student strictly within authenticated library)
 */
app.post('/api/students', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const studentData = validator.validateStudentInput(req.body);

        // Check duplicate student_id within this library
        const existing = await db.query(
            'SELECT id FROM students WHERE library_id = ? AND LOWER(student_id) = LOWER(?)',
            [libraryId, studentData.student_id]
        );
        if (existing.length > 0) {
            throw new ConflictError(`A student with ID "${studentData.student_id}" is already registered in your library.`);
        }

        const result = await db.query(
            'INSERT INTO students (library_id, student_id, name, email, department, phone, membership_status, reading_goal_books) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [libraryId, studentData.student_id, studentData.name, studentData.email, studentData.department, studentData.phone, studentData.membership_status, studentData.reading_goal_books]
        );

        const newStudent = await db.query('SELECT * FROM students WHERE id = ? AND library_id = ?', [result.insertId, libraryId]);
        logger.info(`Student registered: "${studentData.name}" (${studentData.student_id})`, { libraryId, studentId: result.insertId });
        await logAudit(req, {
            action: 'STUDENT_CREATE',
            entityType: 'student',
            entityId: result.insertId,
            details: { name: studentData.name, studentId: studentData.student_id, department: studentData.department }
        });
        res.status(201).json(newStudent[0]);
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/students/:id/history (Student loan history scoped to library)
 */
app.get('/api/students/:id/history', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const studentId = validator.validateId(req.params.id, 'Student ID');

        const studentRows = await db.query('SELECT * FROM students WHERE id = ? AND library_id = ?', [studentId, libraryId]);
        if (!studentRows.length) {
            throw new NotFoundError('Student not found in your library registry.');
        }

        const issues = await db.query(`
            SELECT 
                i.id,
                i.issue_date,
                i.due_date,
                i.return_date,
                i.status,
                i.remarks,
                b.title as book_title,
                b.author as book_author,
                b.category as book_category,
                CASE 
                    WHEN i.return_date IS NULL AND i.due_date < CURDATE() THEN 1 
                    ELSE 0 
                END as is_overdue
            FROM issues i
            JOIN books b ON i.book_id = b.id
            WHERE i.student_id = ? AND i.library_id = ?
            ORDER BY i.id DESC
        `, [studentId, libraryId]);

        res.json({
            student: studentRows[0],
            loans: issues
        });
    } catch (err) {
        next(err);
    }
});

/**
 * PUT /api/students/:id (Update student scoped to library)
 */
app.put('/api/students/:id', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const studentId = validator.validateId(req.params.id, 'Student ID');
        const existingRows = await db.query('SELECT * FROM students WHERE id = ? AND library_id = ?', [studentId, libraryId]);
        if (!existingRows.length) {
            throw new NotFoundError('Student not found in your library registry.');
        }
        const cur = existingRows[0];
        const studentData = validator.validateStudentInput({ ...cur, ...req.body }, true);

        await db.query(`
            UPDATE students 
            SET name = ?, email = ?, department = ?, phone = ?, membership_status = ?, reading_goal_books = ?
            WHERE id = ? AND library_id = ?
        `, [
            studentData.name ?? cur.name,
            studentData.email !== undefined ? studentData.email : cur.email,
            studentData.department ?? cur.department,
            studentData.phone !== undefined ? studentData.phone : cur.phone,
            req.body.membership_status ? studentData.membership_status : (cur.membership_status || 'active'),
            req.body.reading_goal_books !== undefined ? studentData.reading_goal_books : (cur.reading_goal_books || 5),
            studentId,
            libraryId
        ]);

        const updated = await db.query('SELECT * FROM students WHERE id = ? AND library_id = ?', [studentId, libraryId]);
        logger.info(`Student updated: "${updated[0].name}" (ID: ${studentId})`, { libraryId, studentId });
        await logAudit(req, {
            action: 'STUDENT_UPDATE',
            entityType: 'student',
            entityId: studentId,
            details: { name: updated[0].name, email: updated[0].email, membershipStatus: updated[0].membership_status }
        });
        res.json(updated[0]);
    } catch (err) {
        next(err);
    }
});

/**
 * PATCH /api/students/:id/status (Activate or Deactivate member)
 */
app.patch('/api/students/:id/status', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const studentId = validator.validateId(req.params.id, 'Student ID');
        const status = (req.body.membership_status || '').toLowerCase();
        if (!['active', 'inactive'].includes(status)) {
            throw new BadRequestError('membership_status must be "active" or "inactive".');
        }
        const upd = await db.query('UPDATE students SET membership_status = ? WHERE id = ? AND library_id = ?', [status, studentId, libraryId]);
        if (upd.affectedRows === 0) throw new NotFoundError('Student not found in your library.');

        await logAudit(req, { action: 'STUDENT_STATUS_CHANGE', entityType: 'student', entityId: studentId, details: { status } });
        const rows = await db.query('SELECT * FROM students WHERE id = ? AND library_id = ?', [studentId, libraryId]);
        res.json({ success: true, student: rows[0] });
    } catch (err) {
        next(err);
    }
});

/**
 * GET & PUT /api/student/portal (Student Personal Dashboard)
 */
app.get('/api/student/portal', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        let stuRows = await db.query(
            'SELECT * FROM students WHERE library_id = ? AND (id = ? OR LOWER(email) = ?)',
            [libraryId, req.user.studentRefId || 0, (req.user.email || '').toLowerCase()]
        );
        const student = stuRows[0] || null;
        if (!student) {
            return res.json({
                success: true,
                student: null,
                activeLoans: [],
                readingHistory: [],
                reservations: [],
                fines: [],
                goal: { target: 5, completed: 0 }
            });
        }

        const loans = await db.query(`
            SELECT i.*, b.title as book_title, b.author as book_author, b.category as book_category, b.cover_image,
                CASE WHEN i.return_date IS NULL AND i.due_date < CURDATE() THEN 1 ELSE 0 END as is_overdue
            FROM issues i JOIN books b ON i.book_id = b.id
            WHERE i.library_id = ? AND i.student_id = ?
            ORDER BY i.id DESC
        `, [libraryId, student.id]);

        const reservations = await db.query(`
            SELECT r.*, b.title as book_title, b.author as book_author, b.status as book_status
            FROM reservations r JOIN books b ON r.book_id = b.id
            WHERE r.library_id = ? AND r.student_id = ?
            ORDER BY r.id DESC
        `, [libraryId, student.id]);

        const fines = await db.query(`
            SELECT f.*, b.title as book_title
            FROM fines f
            LEFT JOIN issues i ON f.issue_id = i.id
            LEFT JOIN books b ON i.book_id = b.id
            WHERE f.library_id = ? AND f.student_id = ?
            ORDER BY f.id DESC
        `, [libraryId, student.id]);

        const activeLoans = loans.filter(l => !l.return_date);
        const readingHistory = loans.filter(l => l.return_date !== null);

        res.json({
            success: true,
            student,
            activeLoans,
            readingHistory,
            reservations,
            fines,
            goal: {
                target: student.reading_goal_books || 5,
                completed: readingHistory.length
            }
        });
    } catch (err) {
        next(err);
    }
});

app.put('/api/student/reading-goal', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const target = Number(req.body.reading_goal_books);
        if (!Number.isInteger(target) || target < 1 || target > 500) {
            throw new BadRequestError('Reading goal must be between 1 and 500 books.');
        }
        await db.query(
            'UPDATE students SET reading_goal_books = ? WHERE library_id = ? AND (id = ? OR LOWER(email) = ?)',
            [target, libraryId, req.user.studentRefId || 0, (req.user.email || '').toLowerCase()]
        );
        res.json({ success: true, reading_goal_books: target });
    } catch (err) {
        next(err);
    }
});

/**
 * DELETE /api/students/:id (Delete student scoped to library)
 */
app.delete('/api/students/:id', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const studentId = validator.validateId(req.params.id, 'Student ID');

        const studentRows = await db.query('SELECT id FROM students WHERE id = ? AND library_id = ?', [studentId, libraryId]);
        if (!studentRows.length) {
            throw new NotFoundError('Student not found in your library registry.');
        }

        // Check if student has active borrowed books in this library
        const activeBorrows = await db.query(
            'SELECT id FROM issues WHERE student_id = ? AND library_id = ? AND return_date IS NULL',
            [studentId, libraryId]
        );
        if (activeBorrows.length > 0) {
            throw new ConflictError('Cannot delete student who currently has active unreturned books in your library.');
        }

        await db.transaction(async (txQuery) => {
            await txQuery('DELETE FROM issues WHERE student_id = ? AND library_id = ?', [studentId, libraryId]);
            await txQuery('DELETE FROM students WHERE id = ? AND library_id = ?', [studentId, libraryId]);
        });

        logger.info(`Student deleted: ID ${studentId}`, { libraryId, studentId });
        await logAudit(req, {
            action: 'STUDENT_DELETE',
            entityType: 'student',
            entityId: studentId,
            details: { studentId }
        });
        res.json({ success: true, message: 'Student and loan records removed safely from your library.' });
    } catch (err) {
        next(err);
    }
});

/**
 * 8. Scoped Issue & Return System
 * GET /api/issues
 */
app.get('/api/issues', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const { status, search } = req.query;

        let sql = `
            SELECT 
                i.id,
                i.library_id,
                i.book_id,
                i.student_id,
                i.issue_date,
                i.due_date,
                i.return_date,
                i.status,
                i.renew_count,
                i.fine_amount,
                i.fine_paid,
                i.remarks,
                i.created_at,
                b.title as book_title,
                b.author as book_author,
                b.category as book_category,
                b.isbn as book_isbn,
                s.name as student_name,
                s.student_id as student_code,
                s.email as student_email,
                s.department as student_department,
                CASE 
                    WHEN i.return_date IS NULL AND i.due_date < CURDATE() THEN 1 
                    ELSE 0 
                END as is_overdue
            FROM issues i
            JOIN books b ON i.book_id = b.id
            JOIN students s ON i.student_id = s.id
            WHERE i.library_id = ?
        `;
        const params = [libraryId];

        if (status) {
            if (status.toLowerCase() === 'issued' || status.toLowerCase() === 'active') {
                sql += ' AND i.return_date IS NULL';
            } else if (status.toLowerCase() === 'returned') {
                sql += ' AND i.return_date IS NOT NULL';
            } else if (status.toLowerCase() === 'overdue') {
                sql += ' AND i.return_date IS NULL AND i.due_date < CURDATE()';
            }
        }

        if (search && search.trim() !== '') {
            sql += ` AND (b.title LIKE ? OR b.author LIKE ? OR s.name LIKE ? OR s.student_id LIKE ? OR CAST(i.id AS CHAR) LIKE ?)`;
            const q = `%${search.trim()}%`;
            params.push(q, q, q, q, q);
        }

        sql += ' ORDER BY i.id DESC';

        const issues = await db.query(sql, params);
        res.json(issues);
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/issues (Issue a book — strictly validates both book and student belong to authenticated library)
 */
app.post('/api/issues', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const { book_id, student_id, issue_date, due_date, remarks } = validator.validateIssueInput(req.body);

        // Execute inside transaction for strict concurrency & isolation safety
        const issueResult = await db.transaction(async (txQuery) => {
            // 1. Verify student exists, belongs to authenticated library, and is active
            const studentCheck = await txQuery('SELECT id, name, library_id, membership_status FROM students WHERE id = ?', [student_id]);
            if (!studentCheck.length || studentCheck[0].library_id !== libraryId) {
                throw new NotFoundError('Selected student does not exist in your library registry.');
            }
            if (studentCheck[0].membership_status === 'inactive') {
                throw new ConflictError(`Student "${studentCheck[0].name}" has an inactive membership and cannot borrow books.`);
            }

            // 2. Verify book exists, belongs to authenticated library, and has available copies
            const bookCheck = await txQuery('SELECT id, title, status, total_copies, available_copies, library_id FROM books WHERE id = ?', [book_id]);
            if (!bookCheck.length || bookCheck[0].library_id !== libraryId) {
                throw new NotFoundError('Selected book not found in your library catalog.');
            }

            const curAvail = bookCheck[0].available_copies !== undefined && bookCheck[0].available_copies !== null
                ? Number(bookCheck[0].available_copies)
                : (bookCheck[0].status === 'available' ? 1 : 0);

            if (bookCheck[0].status !== 'available' && curAvail <= 0) {
                throw new ConflictError(`Book "${bookCheck[0].title}" is currently issued and unavailable.`);
            }

            const nextAvail = Math.max(0, curAvail - 1);
            const nextStatus = nextAvail > 0 ? 'available' : 'issued';

            // 3. Decrement available copies & update status
            await txQuery("UPDATE books SET available_copies = ?, status = ? WHERE id = ? AND library_id = ?", [nextAvail, nextStatus, book_id, libraryId]);

            // 4. Create issue record scoped to this library
            const insertResult = await txQuery(`
                INSERT INTO issues (library_id, book_id, student_id, issue_date, due_date, status, remarks)
                VALUES (?, ?, ?, ?, ?, 'issued', ?)
            `, [libraryId, book_id, student_id, issue_date, due_date, remarks]);

            // 5. Fulfill any pending/notified reservation by this student for this book
            await txQuery(`
                UPDATE reservations SET status = 'fulfilled', fulfilled_at = NOW()
                WHERE library_id = ? AND book_id = ? AND student_id = ? AND status IN ('pending', 'notified')
            `, [libraryId, book_id, student_id]);

            return {
                issueId: insertResult.insertId,
                bookTitle: bookCheck[0].title,
                studentName: studentCheck[0].name,
                issueDate: issue_date,
                dueDate: due_date
            };
        });

        logger.info(`Book issued: "${issueResult.bookTitle}" to ${issueResult.studentName} (Issue ID: ${issueResult.issueId})`, { libraryId, issueId: issueResult.issueId });
        await logAudit(req, {
            action: 'BOOK_ISSUE',
            entityType: 'issue',
            entityId: issueResult.issueId,
            details: { bookTitle: issueResult.bookTitle, studentName: issueResult.studentName, dueDate: due_date }
        });

        res.status(201).json({
            success: true,
            message: `Book "${issueResult.bookTitle}" successfully issued to ${issueResult.studentName}.`,
            issue: issueResult
        });
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/issues/:id/return (Return book — strictly scoped to authenticated library)
 */
app.post('/api/issues/:id/return', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const issueId = validator.validateId(req.params.id, 'Issue ID');

        const returnResult = await db.transaction(async (txQuery) => {
            // 1. Fetch issue strictly within this library
            const issueRows = await txQuery(`
                SELECT i.*, b.title as book_title, b.total_copies, b.available_copies, s.name as student_name 
                FROM issues i
                JOIN books b ON i.book_id = b.id
                JOIN students s ON i.student_id = s.id
                WHERE i.id = ? AND i.library_id = ?
            `, [issueId, libraryId]);

            if (!issueRows.length) {
                throw new NotFoundError('Issue transaction not found in your library.');
            }

            const issue = issueRows[0];
            if (issue.return_date !== null) {
                throw new ConflictError(`This book was already returned on ${issue.return_date}.`);
            }

            const todayStr = new Date().toISOString().split('T')[0];

            // Load library settings for fine rate & grace period
            const setRows = await txQuery('SELECT daily_fine_rate, grace_period_days FROM library_settings WHERE library_id = ?', [libraryId]);
            const dailyRate = setRows[0]?.daily_fine_rate !== undefined ? Number(setRows[0].daily_fine_rate) : 5;
            const graceDays = setRows[0]?.grace_period_days !== undefined ? Number(setRows[0].grace_period_days) : 0;
            const fineCalc = validator.calculateOverdueFine(issue.due_date, todayStr, dailyRate, graceDays);

            // 2. Update issue with return date & fine
            await txQuery(`
                UPDATE issues 
                SET return_date = ?, status = 'returned', fine_amount = ?, fine_paid = ?
                WHERE id = ? AND library_id = ?
            `, [todayStr, fineCalc.fineAmount, fineCalc.fineAmount > 0 ? 0 : 1, issueId, libraryId]);

            // 3. Create fine record if overdue fine > 0
            if (fineCalc.fineAmount > 0) {
                await txQuery(`
                    INSERT INTO fines (library_id, issue_id, student_id, amount, reason, status)
                    VALUES (?, ?, ?, ?, ?, 'pending')
                `, [libraryId, issueId, issue.student_id, fineCalc.fineAmount, `Overdue by ${fineCalc.overdueDays} day(s)`]);
            }

            // 4. Increment available_copies and set status to available
            const totalC = Number(issue.total_copies || 1);
            const nextAvail = Math.min(totalC, Number(issue.available_copies || 0) + 1);
            await txQuery(`
                UPDATE books 
                SET available_copies = ?, status = 'available'
                WHERE id = ? AND library_id = ?
            `, [nextAvail, issue.book_id, libraryId]);

            // 5. Notify next pending reservation in queue if any
            const nextRes = await txQuery(`
                SELECT r.id, r.student_id, s.name as res_student_name
                FROM reservations r
                JOIN students s ON r.student_id = s.id
                WHERE r.library_id = ? AND r.book_id = ? AND r.status = 'pending'
                ORDER BY r.id ASC LIMIT 1
            `, [libraryId, issue.book_id]);

            let notifiedReservation = null;
            if (nextRes.length > 0) {
                await txQuery("UPDATE reservations SET status = 'notified' WHERE id = ?", [nextRes[0].id]);
                await txQuery(`
                    INSERT INTO notifications (library_id, student_id, title, message, type)
                    VALUES (?, ?, ?, ?, 'reservation')
                `, [
                    libraryId,
                    nextRes[0].student_id,
                    'Reserved Book Available',
                    `Good news ${nextRes[0].res_student_name}! "${issue.book_title}" has been returned and is now ready for checkout.`
                ]);
                notifiedReservation = nextRes[0];
            }

            return {
                issueId,
                bookTitle: issue.book_title,
                studentName: issue.student_name,
                returnDate: todayStr,
                fineAmount: fineCalc.fineAmount,
                overdueDays: fineCalc.overdueDays,
                notifiedReservation
            };
        });

        logger.info(`Book returned: "${returnResult.bookTitle}" by ${returnResult.studentName} (Issue ID: ${issueId})`, { libraryId, issueId });
        await logAudit(req, {
            action: 'BOOK_RETURN',
            entityType: 'issue',
            entityId: issueId,
            details: { bookTitle: returnResult.bookTitle, studentName: returnResult.studentName, returnDate: returnResult.returnDate, fineAmount: returnResult.fineAmount }
        });

        res.json({
            success: true,
            message: returnResult.fineAmount > 0
                ? `Book "${returnResult.bookTitle}" returned with ₹${returnResult.fineAmount} overdue fine (${returnResult.overdueDays} day(s) late).`
                : `Book "${returnResult.bookTitle}" returned successfully by ${returnResult.studentName}.`,
            data: returnResult
        });
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/issues/:id/renew (Renew active book loan by 7 days)
 */
app.post('/api/issues/:id/renew', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const issueId = validator.validateId(req.params.id, 'Issue ID');

        const renewResult = await db.transaction(async (txQuery) => {
            const rows = await txQuery(`
                SELECT i.*, b.title as book_title, s.name as student_name
                FROM issues i
                JOIN books b ON i.book_id = b.id
                JOIN students s ON i.student_id = s.id
                WHERE i.id = ? AND i.library_id = ?
            `, [issueId, libraryId]);

            if (!rows.length) throw new NotFoundError('Loan transaction not found in your library.');
            const issue = rows[0];
            if (issue.return_date !== null) {
                throw new ConflictError('Cannot renew a loan that has already been returned.');
            }

            const setRows = await txQuery('SELECT max_renewals FROM library_settings WHERE library_id = ?', [libraryId]);
            const maxRenew = setRows[0]?.max_renewals !== undefined ? Number(setRows[0].max_renewals) : 2;
            const currentCount = Number(issue.renew_count || 0);
            if (currentCount >= maxRenew) {
                throw new ConflictError(`Maximum renewal limit (${maxRenew}) reached for this loan.`);
            }

            const pendingRes = await txQuery(
                "SELECT id FROM reservations WHERE library_id = ? AND book_id = ? AND status IN ('pending', 'notified')",
                [libraryId, issue.book_id]
            );
            if (pendingRes.length > 0) {
                throw new ConflictError(`Cannot renew "${issue.book_title}" because another member has reserved it.`);
            }

            const baseDue = new Date(issue.due_date);
            const today = new Date();
            const startFrom = baseDue > today ? baseDue : today;
            const newDue = new Date(startFrom.getTime() + 7 * 86400000).toISOString().split('T')[0];

            await txQuery(
                "UPDATE issues SET due_date = ?, renew_count = ?, status = 'issued' WHERE id = ? AND library_id = ?",
                [newDue, currentCount + 1, issueId, libraryId]
            );

            return {
                issueId,
                bookTitle: issue.book_title,
                studentName: issue.student_name,
                previousDueDate: issue.due_date,
                newDueDate: newDue,
                renewCount: currentCount + 1
            };
        });

        await logAudit(req, {
            action: 'BOOK_RENEW',
            entityType: 'issue',
            entityId: issueId,
            details: renewResult
        });

        res.json({
            success: true,
            message: `Loan #${issueId} renewed! New due date: ${renewResult.newDueDate}.`,
            data: renewResult
        });
    } catch (err) {
        next(err);
    }
});

/**
 * 9. Scoped Reports & Analytics
 * GET /api/reports
 */
app.get('/api/reports', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;

        // Most borrowed books in this library
        const mostBorrowed = await db.query(`
            SELECT 
                b.id,
                b.title,
                b.author,
                b.category,
                COUNT(i.id) as borrow_count
            FROM books b
            JOIN issues i ON b.id = i.book_id
            WHERE b.library_id = ? AND i.library_id = ?
            GROUP BY b.id, b.title, b.author, b.category
            ORDER BY borrow_count DESC
            LIMIT 5
        `, [libraryId, libraryId]);

        // Most active students in this library
        const mostActiveStudents = await db.query(`
            SELECT 
                s.id,
                s.student_id,
                s.name,
                s.department,
                COUNT(i.id) as borrow_count
            FROM students s
            JOIN issues i ON s.id = i.student_id
            WHERE s.library_id = ? AND i.library_id = ?
            GROUP BY s.id, s.student_id, s.name, s.department
            ORDER BY borrow_count DESC
            LIMIT 5
        `, [libraryId, libraryId]);

        // Category breakdown in this library
        const categoryBreakdown = await db.query(`
            SELECT category, COUNT(*) as count 
            FROM books 
            WHERE library_id = ?
            GROUP BY category 
            ORDER BY count DESC
        `, [libraryId]);

        // Overdue compliance in this library
        const totalClosedIssues = await db.query(`
            SELECT COUNT(*) as count FROM issues WHERE library_id = ? AND return_date IS NOT NULL
        `, [libraryId]);
        const onTimeReturns = await db.query(`
            SELECT COUNT(*) as count FROM issues WHERE library_id = ? AND return_date IS NOT NULL AND return_date <= due_date
        `, [libraryId]);

        // Demand analytics (reservations + borrows per book) & fines totals
        const demandAnalytics = await db.query(`
            SELECT b.id, b.title, b.category,
                (SELECT COUNT(*) FROM issues i WHERE i.book_id = b.id AND i.library_id = b.library_id) as borrow_count,
                (SELECT COUNT(*) FROM reservations r WHERE r.book_id = b.id AND r.library_id = b.library_id AND r.status IN ('pending', 'notified')) as queue_count
            FROM books b
            WHERE b.library_id = ?
            ORDER BY (borrow_count + queue_count * 2) DESC
            LIMIT 6
        `, [libraryId]);

        const fineTotals = await db.query(`
            SELECT
                COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0) as pendingAmount,
                COALESCE(SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END), 0) as collectedAmount
            FROM fines WHERE library_id = ?
        `, [libraryId]);

        res.json({
            libraryId,
            libraryName: req.user.libraryName,
            mostBorrowed,
            mostActiveStudents,
            categoryBreakdown,
            demandAnalytics,
            fines: fineTotals[0] || { pendingAmount: 0, collectedAmount: 0 },
            compliance: {
                totalReturned: totalClosedIssues[0]?.count || 0,
                onTime: onTimeReturns[0]?.count || 0
            }
        });
    } catch (err) {
        next(err);
    }
});

// =====================================================================
// 10. TQM Q09: BUG TRACKER & DEFECT REGISTRY
// =====================================================================

/**
 * GET /api/bugs (List bugs scoped to authenticated library)
 */
app.get('/api/bugs', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const { status, severity, module: bugModule, search, sort } = req.query;

        let sql = `SELECT * FROM bugs WHERE library_id = ?`;
        const params = [libraryId];

        if (status && status !== 'all') {
            const normStatus = status.toLowerCase().replace(/_/g, ' ').trim();
            sql += ` AND LOWER(status) = ?`;
            params.push(normStatus);
        }
        if (severity && severity !== 'all') {
            sql += ` AND LOWER(severity) = ?`;
            params.push(severity.toLowerCase().trim());
        }
        if (bugModule && bugModule !== 'all') {
            sql += ` AND LOWER(module) = ?`;
            params.push(bugModule.toLowerCase().trim());
        }
        if (search && search.trim() !== '') {
            sql += ` AND (title LIKE ? OR description LIKE ? OR fix_details LIKE ? OR CAST(id AS CHAR) LIKE ?)`;
            const q = `%${search.trim()}%`;
            params.push(q, q, q, q);
        }

        switch (sort) {
            case 'oldest':
                sql += ' ORDER BY id ASC';
                break;
            case 'severity':
                sql += ` ORDER BY CASE severity 
                    WHEN 'Critical' THEN 1 
                    WHEN 'High' THEN 2 
                    WHEN 'Medium' THEN 3 
                    WHEN 'Low' THEN 4 
                    ELSE 5 END ASC, id DESC`;
                break;
            case 'newest':
            default:
                sql += ' ORDER BY id DESC';
                break;
        }

        const bugs = await db.query(sql, params);
        res.json(bugs);
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/bugs/stats (Bug Tracker KPIs scoped to authenticated library)
 */
app.get('/api/bugs/stats', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;

        const totalRows = await db.query('SELECT COUNT(*) as count FROM bugs WHERE library_id = ?', [libraryId]);
        const openRows = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(status) = 'open'", [libraryId]);
        const inProgressRows = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(status) IN ('in progress', 'in_progress')", [libraryId]);
        const resolvedRows = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(status) IN ('resolved', 'fixed')", [libraryId]);
        const closedRows = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(status) = 'closed'", [libraryId]);
        const criticalRows = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(severity) = 'critical' AND LOWER(status) IN ('open', 'in progress', 'in_progress')", [libraryId]);

        const moduleBreakdown = await db.query(`
            SELECT module, COUNT(*) as count 
            FROM bugs 
            WHERE library_id = ?
            GROUP BY module 
            ORDER BY count DESC
        `, [libraryId]);

        const severityBreakdown = await db.query(`
            SELECT severity, COUNT(*) as count 
            FROM bugs 
            WHERE library_id = ?
            GROUP BY severity
        `, [libraryId]);

        res.json({
            total: totalRows[0]?.count || 0,
            open: openRows[0]?.count || 0,
            inProgress: inProgressRows[0]?.count || 0,
            resolved: resolvedRows[0]?.count || 0,
            closed: closedRows[0]?.count || 0,
            critical: criticalRows[0]?.count || 0,
            byModule: moduleBreakdown,
            bySeverity: severityBreakdown
        });
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/bugs/:id (Get single bug scoped to authenticated library)
 */
app.get('/api/bugs/:id', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bugId = validator.validateId(req.params.id, 'Bug ID');

        const rows = await db.query('SELECT * FROM bugs WHERE id = ? AND library_id = ?', [bugId, libraryId]);
        if (rows.length === 0) {
            throw new NotFoundError('Bug record not found in your library.');
        }

        res.json(rows[0]);
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/bugs (Report new defect scoped to authenticated library)
 */
app.post('/api/bugs', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const clean = validator.validateBugInput(req.body);

        const reportedBy = clean.reported_by || req.user.name || 'Librarian';

        const result = await db.query(`
            INSERT INTO bugs (
                library_id, title, description, module, steps_to_reproduce,
                expected_result, actual_result, severity, status, reported_by, assigned_to
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            libraryId, clean.title, clean.description, clean.module, clean.steps_to_reproduce,
            clean.expected_result, clean.actual_result, clean.severity, clean.status, reportedBy, clean.assigned_to
        ]);

        const newBug = await db.query('SELECT * FROM bugs WHERE id = ? AND library_id = ?', [result.insertId, libraryId]);
        logger.info(`Defect logged: BUG-${result.insertId} [${clean.severity}] "${clean.title}" by ${reportedBy}`, { libraryId, bugId: result.insertId });
        await logAudit(req, {
            action: 'BUG_CREATE',
            entityType: 'bug',
            entityId: result.insertId,
            details: { title: clean.title, severity: clean.severity, status: clean.status, module: clean.module }
        });

        res.status(201).json({
            success: true,
            message: `Defect BUG-${result.insertId} successfully registered.`,
            bug: newBug[0]
        });
    } catch (err) {
        next(err);
    }
});

/**
 * PUT /api/bugs/:id (Update defect status, fix details, or assignment)
 */
app.put('/api/bugs/:id', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bugId = validator.validateId(req.params.id, 'Bug ID');
        const clean = validator.validateBugInput(req.body, true);

        // Fetch existing bug to check state transition
        const existing = await db.query('SELECT * FROM bugs WHERE id = ? AND library_id = ?', [bugId, libraryId]);
        if (existing.length === 0) {
            throw new NotFoundError('Bug record not found in your library.');
        }

        let resolvedAt = existing[0].resolved_at;
        if ((clean.status === 'Resolved' || clean.status === 'Closed') && !resolvedAt) {
            resolvedAt = new Date().toISOString().replace('T', ' ').substring(0, 19);
        } else if (clean.status === 'Open' || clean.status === 'In Progress') {
            resolvedAt = null;
        }

        const updateTitle = clean.title !== undefined ? clean.title : existing[0].title;
        const updateDesc = clean.description !== undefined ? clean.description : existing[0].description;
        const updateModule = clean.module !== undefined ? clean.module : existing[0].module;
        const updateSteps = clean.steps_to_reproduce !== undefined ? clean.steps_to_reproduce : existing[0].steps_to_reproduce;
        const updateExpected = clean.expected_result !== undefined ? clean.expected_result : existing[0].expected_result;
        const updateActual = clean.actual_result !== undefined ? clean.actual_result : existing[0].actual_result;
        const updateSeverity = clean.severity !== undefined ? clean.severity : existing[0].severity;
        const updateStatus = clean.status !== undefined ? clean.status : existing[0].status;
        const updateAssigned = clean.assigned_to !== undefined ? clean.assigned_to : existing[0].assigned_to;
        const updateFixDetails = clean.fix_details !== undefined ? clean.fix_details : existing[0].fix_details;

        await db.query(`
            UPDATE bugs 
            SET title = ?, description = ?, module = ?, steps_to_reproduce = ?,
                expected_result = ?, actual_result = ?, severity = ?, status = ?,
                assigned_to = ?, fix_details = ?, resolved_at = ?
            WHERE id = ? AND library_id = ?
        `, [
            updateTitle, updateDesc, updateModule, updateSteps,
            updateExpected, updateActual, updateSeverity, updateStatus,
            updateAssigned, updateFixDetails, resolvedAt, bugId, libraryId
        ]);

        const updated = await db.query('SELECT * FROM bugs WHERE id = ? AND library_id = ?', [bugId, libraryId]);
        logger.info(`Defect updated: BUG-${bugId} -> status=${clean.status}`, { libraryId, bugId });
        await logAudit(req, {
            action: 'BUG_UPDATE',
            entityType: 'bug',
            entityId: bugId,
            details: { status: clean.status, severity: clean.severity, fixDetails: clean.fix_details }
        });

        res.json({
            success: true,
            message: `Defect BUG-${bugId} successfully updated.`,
            bug: updated[0]
        });
    } catch (err) {
        next(err);
    }
});

/**
 * DELETE /api/bugs/:id (Delete bug record scoped to authenticated library)
 */
app.delete('/api/bugs/:id', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bugId = validator.validateId(req.params.id, 'Bug ID');

        const existing = await db.query('SELECT id FROM bugs WHERE id = ? AND library_id = ?', [bugId, libraryId]);
        if (existing.length === 0) {
            throw new NotFoundError('Bug record not found in your library.');
        }

        await db.query('DELETE FROM bugs WHERE id = ? AND library_id = ?', [bugId, libraryId]);
        logger.info(`Defect removed: BUG-${bugId}`, { libraryId, bugId });
        await logAudit(req, {
            action: 'BUG_DELETE',
            entityType: 'bug',
            entityId: bugId,
            details: { bugId }
        });

        res.json({ success: true, message: `Bug BUG-${bugId} deleted successfully.` });
    } catch (err) {
        next(err);
    }
});

// =====================================================================
// 11. TQM Q09: QUALITY METRICS, LOGS & TEST RUNS
// =====================================================================

/**
 * GET /api/quality/summary (Comprehensive Quality Dashboard metrics)
 */
app.get('/api/quality/summary', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;

        // Bug metrics (case-insensitive status alignment)
        const totalBugs = await db.query('SELECT COUNT(*) as count FROM bugs WHERE library_id = ?', [libraryId]);
        const openBugs = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(status) = 'open'", [libraryId]);
        const inProgressBugs = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(status) IN ('in progress', 'in_progress')", [libraryId]);
        const resolvedBugs = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(status) IN ('resolved', 'fixed', 'closed')", [libraryId]);
        const criticalBugs = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(severity) IN ('critical', 'high')", [libraryId]);
        const criticalOpen = await db.query("SELECT COUNT(*) as count FROM bugs WHERE library_id = ? AND LOWER(severity) IN ('critical', 'high') AND LOWER(status) IN ('open', 'in progress', 'in_progress')", [libraryId]);
        const bugByModule = await db.query('SELECT module, COUNT(*) as count FROM bugs WHERE library_id = ? GROUP BY module ORDER BY count DESC', [libraryId]);

        // FMEA metrics
        const fmeaRows = await db.query('SELECT COUNT(*) as total, ROUND(AVG(rpn), 1) as avgInitialRpn, ROUND(AVG(COALESCE(revised_rpn, rpn)), 1) as avgRevisedRpn FROM fmea_items WHERE library_id = ?', [libraryId]);

        // Latest automated test run
        let latestTestRun = null;
        try {
            const testRows = await db.query('SELECT * FROM test_runs ORDER BY id DESC LIMIT 1');
            if (testRows.length > 0) {
                latestTestRun = testRows[0];
                if (typeof latestTestRun.summary_json === 'string') {
                    try { latestTestRun.summary = JSON.parse(latestTestRun.summary_json); } catch (e) {}
                }
            }
        } catch (e) {
            // ignore
        }

        // Recent errors and file logging status
        const recentErrors = logger.getRecentErrors(10);
        const logFileStatus = logger.getLogFileStatus();

        const totalCount = totalBugs[0]?.count || 0;
        const openCount = openBugs[0]?.count || 0;
        const inProgCount = inProgressBugs[0]?.count || 0;
        const resCount = resolvedBugs[0]?.count || 0;
        const resolutionRate = totalCount > 0 ? Math.round((resCount / totalCount) * 100) : 100;

        res.json({
            objective: 'TQM Q09 — Reduce Bugs',
            libraryId,
            libraryName: req.user.libraryName,
            metrics: {
                totalBugs: totalCount,
                openBugs: openCount,
                inProgressBugs: inProgCount,
                pendingIssues: openCount + inProgCount,
                resolvedBugs: resCount,
                criticalBugs: criticalBugs[0]?.count || 0,
                criticalOpen: criticalOpen[0]?.count || 0,
                resolutionRate
            },
            bugByModule,
            fmeaSummary: fmeaRows[0] || { total: 0, avgInitialRpn: 0, avgRevisedRpn: 0 },
            latestTestRun,
            logging: {
                recentErrorCount: recentErrors.length,
                logFileStatus,
                activeBufferLimit: 100
            }
        });
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/logs/errors (Live sanitized error log viewer)
 */
app.get('/api/logs/errors', authenticateLibrarian, (req, res) => {
    const limit = parseInt(req.query.limit || '50', 10);
    const errors = logger.getRecentErrors(limit);
    res.json({
        success: true,
        count: errors.length,
        errors
    });
});

/**
 * POST /api/quality/test-runs (Record automated test execution results)
 */
app.post('/api/quality/test-runs', async (req, res, next) => {
    try {
        const { total_tests, passed_tests, failed_tests, duration_ms, summary } = req.body;

        const total = parseInt(total_tests || '0', 10);
        const passed = parseInt(passed_tests || '0', 10);
        const failed = parseInt(failed_tests || '0', 10);
        const duration = parseInt(duration_ms || '0', 10);
        const summaryJson = typeof summary === 'object' ? JSON.stringify(summary) : (summary || null);

        const result = await db.query(`
            INSERT INTO test_runs (total_tests, passed_tests, failed_tests, duration_ms, summary_json)
            VALUES (?, ?, ?, ?, ?)
        `, [total, passed, failed, duration, summaryJson]);

        logger.info(`Test run recorded: ${passed}/${total} passed (${failed} failed, ${duration}ms)`, { testRunId: result.insertId });

        res.status(201).json({
            success: true,
            id: result.insertId,
            total,
            passed,
            failed,
            duration
        });
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/quality/test-runs (List recent test execution runs)
 */
app.get('/api/quality/test-runs', authenticateLibrarian, async (req, res, next) => {
    try {
        const runs = await db.query('SELECT * FROM test_runs ORDER BY id DESC LIMIT 10');
        const formatted = runs.map(r => {
            let summary = null;
            if (typeof r.summary_json === 'string') {
                try { summary = JSON.parse(r.summary_json); } catch (e) {}
            }
            return {
                ...r,
                summary
            };
        });
        res.json(formatted);
    } catch (err) {
        next(err);
    }
});


// =====================================================================
// 12. AUDIT LOGS & COMPLIANCE TRAIL (TQM Q09 & ISO 9001 / SOC-2)
// =====================================================================

/**
 * GET /api/audit-logs (Scoped audit history)
 */
app.get('/api/audit-logs', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const { action, entity_type, search, limit = '100', offset = '0' } = req.query;

        let sql = `SELECT * FROM audit_logs WHERE library_id = ?`;
        const params = [libraryId];

        if (action && action !== 'all') {
            sql += ` AND LOWER(action) = LOWER(?)`;
            params.push(action.trim());
        }

        if (entity_type && entity_type !== 'all') {
            sql += ` AND LOWER(entity_type) = LOWER(?)`;
            params.push(entity_type.trim());
        }

        if (search && search.trim()) {
            sql += ` AND (action LIKE ? OR entity_type LIKE ? OR entity_id LIKE ? OR details LIKE ? OR user_name LIKE ?)`;
            const q = `%${search.trim()}%`;
            params.push(q, q, q, q, q);
        }

        sql += ` ORDER BY id DESC LIMIT ? OFFSET ?`;
        const numLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
        const numOffset = Math.max(parseInt(offset, 10) || 0, 0);
        params.push(numLimit, numOffset);

        const logs = await db.query(sql, params);

        let countSql = `SELECT COUNT(*) as total FROM audit_logs WHERE library_id = ?`;
        const countParams = [libraryId];
        if (action && action !== 'all') {
            countSql += ` AND LOWER(action) = LOWER(?)`;
            countParams.push(action.trim());
        }
        if (entity_type && entity_type !== 'all') {
            countSql += ` AND LOWER(entity_type) = LOWER(?)`;
            countParams.push(entity_type.trim());
        }
        if (search && search.trim()) {
            countSql += ` AND (action LIKE ? OR entity_type LIKE ? OR entity_id LIKE ? OR details LIKE ? OR user_name LIKE ?)`;
            const q = `%${search.trim()}%`;
            countParams.push(q, q, q, q, q);
        }
        const totalRows = await db.query(countSql, countParams);

        res.json({
            success: true,
            total: totalRows[0]?.total || 0,
            limit: numLimit,
            offset: numOffset,
            logs
        });
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/audit-logs/stats (Audit activity breakdown)
 */
app.get('/api/audit-logs/stats', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;

        const totalLogs = await db.query('SELECT COUNT(*) as count FROM audit_logs WHERE library_id = ?', [libraryId]);
        const byAction = await db.query(`
            SELECT action, COUNT(*) as count 
            FROM audit_logs 
            WHERE library_id = ? 
            GROUP BY action 
            ORDER BY count DESC 
            LIMIT 10
        `, [libraryId]);
        const byEntity = await db.query(`
            SELECT entity_type, COUNT(*) as count 
            FROM audit_logs 
            WHERE library_id = ? 
            GROUP BY entity_type 
            ORDER BY count DESC
        `, [libraryId]);

        res.json({
            success: true,
            total: totalLogs[0]?.count || 0,
            byAction,
            byEntity
        });
    } catch (err) {
        next(err);
    }
});

// =====================================================================
// 13. RESERVATIONS, FINES, NOTIFICATIONS, FMEA, SETTINGS & ADMIN RBAC
// =====================================================================

// --- A. RESERVATION MANAGEMENT ---
app.get('/api/reservations', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const rows = await db.query(`
            SELECT r.*, b.title as book_title, b.author as book_author, b.status as book_status,
                s.name as student_name, s.student_id as student_code
            FROM reservations r
            JOIN books b ON r.book_id = b.id
            JOIN students s ON r.student_id = s.id
            WHERE r.library_id = ?
            ORDER BY r.id DESC
        `, [libraryId]);
        res.json({ success: true, reservations: rows });
    } catch (err) {
        next(err);
    }
});

app.post('/api/reservations', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const bookId = validator.validateId(req.body.book_id, 'Book ID');
        let studentId = req.body.student_id ? validator.validateId(req.body.student_id, 'Student ID') : null;

        if (!studentId && req.user.normalizedRole === 'student') {
            const stu = await db.query('SELECT id FROM students WHERE library_id = ? AND (id = ? OR LOWER(email) = ?)', [libraryId, req.user.studentRefId || 0, (req.user.email || '').toLowerCase()]);
            if (stu.length) studentId = stu[0].id;
        }
        if (!studentId) throw new ValidationError('Student ID is required for reservation.');

        const bookRows = await db.query('SELECT id, title FROM books WHERE id = ? AND library_id = ?', [bookId, libraryId]);
        if (!bookRows.length) throw new NotFoundError('Book not found in your library.');

        const stuRows = await db.query('SELECT id, name FROM students WHERE id = ? AND library_id = ?', [studentId, libraryId]);
        if (!stuRows.length) throw new NotFoundError('Student not found in your library.');

        const dup = await db.query(
            "SELECT id FROM reservations WHERE library_id = ? AND book_id = ? AND student_id = ? AND status IN ('pending', 'notified')",
            [libraryId, bookId, studentId]
        );
        if (dup.length) throw new ConflictError('An active reservation already exists for this student and book.');

        const notes = req.body.notes && typeof req.body.notes === 'string' ? req.body.notes.trim().substring(0, 250) : null;
        const ins = await db.query(
            "INSERT INTO reservations (library_id, book_id, student_id, status, notes) VALUES (?, ?, ?, 'pending', ?)",
            [libraryId, bookId, studentId, notes]
        );

        await logAudit(req, {
            action: 'RESERVATION_CREATE',
            entityType: 'reservation',
            entityId: ins.insertId,
            details: { bookTitle: bookRows[0].title, studentName: stuRows[0].name }
        });

        const created = await db.query('SELECT * FROM reservations WHERE id = ?', [ins.insertId]);
        res.status(201).json({ success: true, message: `Reserved "${bookRows[0].title}" for ${stuRows[0].name}.`, reservation: created[0] });
    } catch (err) {
        next(err);
    }
});

app.put('/api/reservations/:id/cancel', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const resId = validator.validateId(req.params.id, 'Reservation ID');
        const upd = await db.query(
            "UPDATE reservations SET status = 'cancelled' WHERE id = ? AND library_id = ? AND status IN ('pending', 'notified')",
            [resId, libraryId]
        );
        if (upd.affectedRows === 0) throw new NotFoundError('Active reservation not found.');

        await logAudit(req, { action: 'RESERVATION_CANCEL', entityType: 'reservation', entityId: resId });
        res.json({ success: true, message: `Reservation #${resId} cancelled.` });
    } catch (err) {
        next(err);
    }
});

// --- B. FINE MANAGEMENT ---
app.get('/api/fines', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const rows = await db.query(`
            SELECT f.*, s.name as student_name, s.student_id as student_code, b.title as book_title, i.due_date, i.return_date
            FROM fines f
            JOIN students s ON f.student_id = s.id
            LEFT JOIN issues i ON f.issue_id = i.id
            LEFT JOIN books b ON i.book_id = b.id
            WHERE f.library_id = ?
            ORDER BY f.id DESC
        `, [libraryId]);
        res.json({ success: true, fines: rows });
    } catch (err) {
        next(err);
    }
});

app.post('/api/fines/:id/pay', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const fineId = validator.validateId(req.params.id, 'Fine ID');
        const rows = await db.query('SELECT * FROM fines WHERE id = ? AND library_id = ?', [fineId, libraryId]);
        if (!rows.length) throw new NotFoundError('Fine record not found.');
        if (rows[0].status === 'paid') throw new ConflictError('Fine is already marked paid.');

        await db.transaction(async (txQuery) => {
            await txQuery("UPDATE fines SET status = 'paid', paid_at = NOW() WHERE id = ? AND library_id = ?", [fineId, libraryId]);
            if (rows[0].issue_id) {
                await txQuery("UPDATE issues SET fine_paid = 1, fine_paid_at = NOW() WHERE id = ? AND library_id = ?", [rows[0].issue_id, libraryId]);
            }
        });
        await logAudit(req, { action: 'FINE_PAID', entityType: 'fine', entityId: fineId, details: { amount: rows[0].amount } });
        res.json({ success: true, message: `Fine #${fineId} marked as paid.` });
    } catch (err) {
        next(err);
    }
});

app.post('/api/fines/:id/waive', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const fineId = validator.validateId(req.params.id, 'Fine ID');
        const rows = await db.query('SELECT * FROM fines WHERE id = ? AND library_id = ?', [fineId, libraryId]);
        if (!rows.length) throw new NotFoundError('Fine record not found.');

        await db.transaction(async (txQuery) => {
            await txQuery("UPDATE fines SET status = 'waived', paid_at = NOW() WHERE id = ? AND library_id = ?", [fineId, libraryId]);
            if (rows[0].issue_id) {
                await txQuery("UPDATE issues SET fine_paid = 1, fine_paid_at = NOW() WHERE id = ? AND library_id = ?", [rows[0].issue_id, libraryId]);
            }
        });
        await logAudit(req, { action: 'FINE_WAIVED', entityType: 'fine', entityId: fineId, details: { amount: rows[0].amount } });
        res.json({ success: true, message: `Fine #${fineId} waived.` });
    } catch (err) {
        next(err);
    }
});

// --- C. NOTIFICATIONS & OVERDUE REMINDERS ---
app.get('/api/notifications', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const rows = await db.query('SELECT * FROM notifications WHERE library_id = ? ORDER BY id DESC LIMIT 50', [libraryId]);
        res.json({ success: true, notifications: rows });
    } catch (err) {
        next(err);
    }
});

app.post('/api/notifications/overdue-reminders', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const overdue = await db.query(`
            SELECT i.id, i.due_date, s.id as stu_id, s.name as student_name, s.email, b.title as book_title
            FROM issues i
            JOIN students s ON i.student_id = s.id
            JOIN books b ON i.book_id = b.id
            WHERE i.library_id = ? AND i.return_date IS NULL AND i.due_date < CURDATE()
        `, [libraryId]);

        for (const o of overdue) {
            await db.query(`
                INSERT INTO notifications (library_id, student_id, title, message, type)
                VALUES (?, ?, ?, ?, 'overdue')
            `, [
                libraryId,
                o.stu_id,
                'Overdue Return Reminder',
                `Reminder for ${o.student_name} (${o.email || 'no-email'}): "${o.book_title}" was due on ${o.due_date}. Please return to avoid daily late fines.`
            ]);
        }
        await logAudit(req, { action: 'OVERDUE_REMINDERS_SENT', entityType: 'notification', details: { count: overdue.length } });
        res.json({ success: true, count: overdue.length, message: `Generated ${overdue.length} overdue reminder notification(s).` });
    } catch (err) {
        next(err);
    }
});

app.put('/api/notifications/:id/read', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const nId = validator.validateId(req.params.id, 'Notification ID');
        await db.query('UPDATE notifications SET is_read = 1 WHERE id = ? AND library_id = ?', [nId, libraryId]);
        res.json({ success: true });
    } catch (err) {
        next(err);
    }
});

// --- D. FMEA (FAILURE MODE & EFFECTS ANALYSIS) WITH RPN ---
app.get('/api/fmea', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const items = await db.query('SELECT * FROM fmea_items WHERE library_id = ? ORDER BY rpn DESC, id DESC', [libraryId]);
        const avgInitial = items.length ? Math.round((items.reduce((s, x) => s + Number(x.rpn), 0) / items.length) * 10) / 10 : 0;
        const avgRevised = items.length ? Math.round((items.reduce((s, x) => s + Number(x.revised_rpn || x.rpn), 0) / items.length) * 10) / 10 : 0;
        res.json({
            success: true,
            items,
            summary: {
                total: items.length,
                avgInitialRpn: avgInitial,
                avgRevisedRpn: avgRevised,
                reductionPercent: avgInitial > 0 ? Math.round(((avgInitial - avgRevised) / avgInitial) * 1000) / 10 : 0
            }
        });
    } catch (err) {
        next(err);
    }
});

app.post('/api/fmea', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const clean = validator.validateFmeaInput(req.body);
        const rpn = clean.severity * clean.occurrence * clean.detection;
        const revisedRpn = (clean.new_severity && clean.new_occurrence && clean.new_detection)
            ? (clean.new_severity * clean.new_occurrence * clean.new_detection)
            : null;

        const ins = await db.query(`
            INSERT INTO fmea_items (library_id, failure_mode, effect, cause, affected_module, process_name, severity, occurrence, detection, rpn, mitigation, new_severity, new_occurrence, new_detection, revised_rpn, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [libraryId, clean.failure_mode, clean.effect, clean.cause, clean.affected_module, clean.process_name, clean.severity, clean.occurrence, clean.detection, rpn, clean.mitigation, clean.new_severity, clean.new_occurrence, clean.new_detection, revisedRpn, clean.status]);

        await logAudit(req, { action: 'FMEA_CREATE', entityType: 'fmea', entityId: ins.insertId, details: { module: clean.affected_module, rpn, revisedRpn } });
        const rows = await db.query('SELECT * FROM fmea_items WHERE id = ?', [ins.insertId]);
        res.status(201).json({ success: true, item: rows[0] });
    } catch (err) {
        next(err);
    }
});

app.put('/api/fmea/:id', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const fmeaId = validator.validateId(req.params.id, 'FMEA ID');
        const ex = await db.query('SELECT * FROM fmea_items WHERE id = ? AND library_id = ?', [fmeaId, libraryId]);
        if (!ex.length) throw new NotFoundError('FMEA entry not found.');
        const cur = ex[0];
        const clean = validator.validateFmeaInput({ ...cur, ...req.body }, true);

        const s = clean.severity ?? cur.severity;
        const o = clean.occurrence ?? cur.occurrence;
        const d = clean.detection ?? cur.detection;
        const rpn = s * o * d;

        const ns = clean.new_severity !== null ? clean.new_severity : cur.new_severity;
        const no = clean.new_occurrence !== null ? clean.new_occurrence : cur.new_occurrence;
        const nd = clean.new_detection !== null ? clean.new_detection : cur.new_detection;
        const revisedRpn = (ns && no && nd) ? (ns * no * nd) : null;

        await db.query(`
            UPDATE fmea_items
            SET failure_mode = ?, effect = ?, cause = ?, affected_module = ?, process_name = ?,
                severity = ?, occurrence = ?, detection = ?, rpn = ?,
                mitigation = ?, new_severity = ?, new_occurrence = ?, new_detection = ?, revised_rpn = ?, status = ?
            WHERE id = ? AND library_id = ?
        `, [
            clean.failure_mode ?? cur.failure_mode, clean.effect ?? cur.effect, clean.cause ?? cur.cause,
            clean.affected_module ?? cur.affected_module, clean.process_name ?? cur.process_name,
            s, o, d, rpn,
            clean.mitigation !== undefined ? clean.mitigation : cur.mitigation,
            ns, no, nd, revisedRpn, clean.status ?? cur.status,
            fmeaId, libraryId
        ]);

        await logAudit(req, { action: 'FMEA_UPDATE', entityType: 'fmea', entityId: fmeaId, details: { rpn, revisedRpn, status: clean.status } });
        const rows = await db.query('SELECT * FROM fmea_items WHERE id = ?', [fmeaId]);
        res.json({ success: true, item: rows[0] });
    } catch (err) {
        next(err);
    }
});

app.delete('/api/fmea/:id', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const fmeaId = validator.validateId(req.params.id, 'FMEA ID');
        const del = await db.query('DELETE FROM fmea_items WHERE id = ? AND library_id = ?', [fmeaId, libraryId]);
        if (del.affectedRows === 0) throw new NotFoundError('FMEA entry not found.');
        await logAudit(req, { action: 'FMEA_DELETE', entityType: 'fmea', entityId: fmeaId });
        res.json({ success: true, message: 'FMEA entry removed.' });
    } catch (err) {
        next(err);
    }
});

// --- E. LIBRARY SETTINGS & BACKUP ---
app.get('/api/settings', authenticateLibrarian, async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const rows = await db.query('SELECT * FROM library_settings WHERE library_id = ?', [libraryId]);
        res.json({
            success: true,
            settings: rows[0] || {
                library_id: libraryId,
                default_loan_days: DEFAULT_LOAN_DAYS,
                daily_fine_rate: 5,
                grace_period_days: 0,
                max_books_per_student: 3,
                max_renewals: 2
            }
        });
    } catch (err) {
        next(err);
    }
});

app.put('/api/settings', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner', 'librarian'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const s = validator.validateSettingsInput(req.body);
        const ex = await db.query('SELECT id FROM library_settings WHERE library_id = ?', [libraryId]);
        if (ex.length) {
            await db.query(`
                UPDATE library_settings
                SET default_loan_days = ?, daily_fine_rate = ?, grace_period_days = ?, max_books_per_student = ?, max_renewals = ?
                WHERE library_id = ?
            `, [s.default_loan_days, s.daily_fine_rate, s.grace_period_days, s.max_books_per_student, s.max_renewals, libraryId]);
        } else {
            await db.query(`
                INSERT INTO library_settings (library_id, default_loan_days, daily_fine_rate, grace_period_days, max_books_per_student, max_renewals)
                VALUES (?, ?, ?, ?, ?, ?)
            `, [libraryId, s.default_loan_days, s.daily_fine_rate, s.grace_period_days, s.max_books_per_student, s.max_renewals]);
        }
        await logAudit(req, { action: 'SETTINGS_UPDATE', entityType: 'settings', entityId: libraryId, details: s });
        res.json({ success: true, message: 'Library policy settings saved.', settings: { library_id: libraryId, ...s } });
    } catch (err) {
        next(err);
    }
});

// --- F. STAFF / USER MANAGEMENT (LIBRARY OWNER & SUPER ADMIN) ---
app.get('/api/users', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner'), async (req, res, next) => {
    try {
        const isSuper = req.user.normalizedRole === 'super_admin';
        const rows = isSuper
            ? await db.query(`
                SELECT l.id, l.library_id, l.name, l.email, l.phone, l.role, l.is_active, l.last_login_at, l.created_at, lib.name as library_name
                FROM librarians l JOIN libraries lib ON l.library_id = lib.id
                ORDER BY l.id DESC
            `)
            : await db.query(`
                SELECT l.id, l.library_id, l.name, l.email, l.phone, l.role, l.is_active, l.last_login_at, l.created_at, lib.name as library_name
                FROM librarians l JOIN libraries lib ON l.library_id = lib.id
                WHERE l.library_id = ?
                ORDER BY l.id DESC
            `, [req.user.libraryId]);

        res.json({ success: true, users: rows.map(u => ({ ...u, role: normalizeRole(u.role) })) });
    } catch (err) {
        next(err);
    }
});

app.post('/api/users', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner'), async (req, res, next) => {
    try {
        const { name, email, password, phone, role } = req.body;
        const targetRole = normalizeRole(role || 'librarian');
        if (!['library_owner', 'librarian', 'student'].includes(targetRole)) {
            throw new BadRequestError('Role must be library_owner, librarian, or student.');
        }
        if (!name || name.trim().length < 2) throw new ValidationError('Full name is required.');
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) throw new ValidationError('Valid email address is required.');
        if (!password || password.length < 6) throw new ValidationError('Password must be at least 6 characters.');

        const cleanEmail = email.trim().toLowerCase();
        const ex = await db.query('SELECT id FROM librarians WHERE LOWER(email) = ?', [cleanEmail]);
        if (ex.length) throw new ConflictError('A user with this email already exists.');

        const hash = await bcrypt.hash(password, 10);
        const libraryId = req.user.libraryId;
        const ins = await db.query(
            'INSERT INTO librarians (library_id, name, email, password_hash, phone, role, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)',
            [libraryId, name.trim(), cleanEmail, hash, phone?.trim() || null, targetRole]
        );
        await logAudit(req, { action: 'USER_CREATE', entityType: 'librarian', entityId: ins.insertId, details: { email: cleanEmail, role: targetRole } });
        res.status(201).json({ success: true, message: `User "${name.trim()}" created as ${targetRole}.` });
    } catch (err) {
        next(err);
    }
});

app.patch('/api/users/:id/status', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner'), async (req, res, next) => {
    try {
        const userId = validator.validateId(req.params.id, 'User ID');
        const active = req.body.is_active ? 1 : 0;
        if (userId === req.user.librarianId && active === 0) {
            throw new ConflictError('You cannot deactivate your own active session account.');
        }
        const whereSql = req.user.normalizedRole === 'super_admin'
            ? 'UPDATE librarians SET is_active = ? WHERE id = ?'
            : 'UPDATE librarians SET is_active = ? WHERE id = ? AND library_id = ?';
        const params = req.user.normalizedRole === 'super_admin' ? [active, userId] : [active, userId, req.user.libraryId];
        const upd = await db.query(whereSql, params);
        if (upd.affectedRows === 0) throw new NotFoundError('User not found.');
        await logAudit(req, { action: 'USER_STATUS_CHANGE', entityType: 'librarian', entityId: userId, details: { is_active: active } });
        res.json({ success: true, message: `User ${active ? 'activated' : 'deactivated'}.` });
    } catch (err) {
        next(err);
    }
});

// --- G. SUPER ADMIN PLATFORM CONSOLE & BACKUP ---
app.get('/api/admin/overview', authenticateLibrarian, authorizeRoles('super_admin'), async (req, res, next) => {
    try {
        const libs = await db.query(`
            SELECT l.*,
                (SELECT COUNT(*) FROM librarians u WHERE u.library_id = l.id) as user_count,
                (SELECT COUNT(*) FROM books b WHERE b.library_id = l.id) as book_count,
                (SELECT COUNT(*) FROM students s WHERE s.library_id = l.id) as student_count
            FROM libraries l
            ORDER BY l.id DESC
        `);
        const totalUsers = await db.query('SELECT COUNT(*) as count FROM librarians');
        const totalBooks = await db.query('SELECT COUNT(*) as count FROM books');
        const activeLoans = await db.query('SELECT COUNT(*) as count FROM issues WHERE return_date IS NULL');
        const recentAudit = await db.query('SELECT a.*, lib.name as library_name FROM audit_logs a LEFT JOIN libraries lib ON a.library_id = lib.id ORDER BY a.id DESC LIMIT 15');

        res.json({
            success: true,
            kpis: {
                totalLibraries: libs.length,
                activeLibraries: libs.filter(l => (l.status || 'active') === 'active').length,
                totalUsers: totalUsers[0]?.count || 0,
                totalBooks: totalBooks[0]?.count || 0,
                activeLoans: activeLoans[0]?.count || 0
            },
            libraries: libs,
            recentActivity: recentAudit
        });
    } catch (err) {
        next(err);
    }
});

app.patch('/api/admin/libraries/:id/status', authenticateLibrarian, authorizeRoles('super_admin'), async (req, res, next) => {
    try {
        const libId = validator.validateId(req.params.id, 'Library ID');
        const status = (req.body.status || '').toLowerCase();
        if (!['active', 'suspended'].includes(status)) throw new BadRequestError('Status must be active or suspended.');
        const upd = await db.query('UPDATE libraries SET status = ? WHERE id = ?', [status, libId]);
        if (upd.affectedRows === 0) throw new NotFoundError('Library not found.');
        await logAudit(req, { action: 'LIBRARY_STATUS_CHANGE', entityType: 'library', entityId: libId, details: { status } });
        res.json({ success: true, message: `Library #${libId} status changed to ${status}.` });
    } catch (err) {
        next(err);
    }
});

app.get('/api/admin/backup', authenticateLibrarian, authorizeRoles('super_admin', 'library_owner'), async (req, res, next) => {
    try {
        const libraryId = req.user.libraryId;
        const [books, students, issues, reservations, fines, bugs, fmea, audits, settings] = await Promise.all([
            db.query('SELECT * FROM books WHERE library_id = ?', [libraryId]),
            db.query('SELECT * FROM students WHERE library_id = ?', [libraryId]),
            db.query('SELECT * FROM issues WHERE library_id = ?', [libraryId]),
            db.query('SELECT * FROM reservations WHERE library_id = ?', [libraryId]),
            db.query('SELECT * FROM fines WHERE library_id = ?', [libraryId]),
            db.query('SELECT * FROM bugs WHERE library_id = ?', [libraryId]),
            db.query('SELECT * FROM fmea_items WHERE library_id = ?', [libraryId]),
            db.query('SELECT * FROM audit_logs WHERE library_id = ? ORDER BY id DESC LIMIT 500', [libraryId]),
            db.query('SELECT * FROM library_settings WHERE library_id = ?', [libraryId])
        ]);
        await logAudit(req, { action: 'BACKUP_EXPORTED', entityType: 'library', entityId: libraryId });
        res.json({
            exportedAt: new Date().toISOString(),
            libraryId,
            libraryName: req.user.libraryName,
            data: { books, students, issues, reservations, fines, bugs, fmea, audits, settings }
        });
    } catch (err) {
        next(err);
    }
});

// =====================================================================
// CENTRALIZED ERROR HANDLING MIDDLEWARE (TQM Q09)
// =====================================================================

// 404 Handler for undefined API routes
app.use(notFoundHandler);

// Centralized App Error & Exception Handler
app.use(errorHandler);

// Start Server
async function startServer() {
    try {
        await db.initDatabase();
        app.listen(PORT, () => {
            console.log(`=======================================================`);
            console.log(`  HS LIBRARY — MULTI-LIBRARY MANAGEMENT SYSTEM RUNNING`);
            console.log(`  URL: http://localhost:${PORT}`);
            console.log(`  API: http://localhost:${PORT}/api/health`);
            console.log(`=======================================================`);
        });
    } catch (err) {
        console.error('Failed to start server:', err);
        process.exit(1);
    }
}

if (require.main === module) {
    startServer();
}

module.exports = app;
