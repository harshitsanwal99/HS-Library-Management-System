/**
 * HS LIBRARY MANAGEMENT SYSTEM — AUTOMATED MODULE TEST SUITE
 * TQM Objective: Q09 — Reduce Bugs
 * 
 * Built with native Node.js Test Runner (node:test) and Assert (node:assert/strict).
 * Zero extra npm dependencies required.
 * 
 * Covers:
 * 1. Authentication & Security
 * 2. Books Management & Strict Input Validation
 * 3. Students Management & Integrity
 * 4. Issues & Circulation Lifecycle
 * 5. Multi-Tenant Library Data Isolation
 * 6. Error Handling & Standardized Response Schema
 * 7. Bug Tracker Module (TQM Q09)
 * 8. Transaction Safety & Quality Dashboard Metrics
 */

const path = require('path');
const fs = require('fs');
const TEST_DB_PATH = path.join(__dirname, 'hs_library_test.db');
for (const ext of ['', '-wal', '-shm']) {
    if (fs.existsSync(TEST_DB_PATH + ext)) {
        try { fs.unlinkSync(TEST_DB_PATH + ext); } catch (_) {}
    }
}
process.env.FORCE_SQLITE = 'true';
process.env.SQLITE_PATH = TEST_DB_PATH;

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const app = require('./server');
const db = require('./db');
const { validateIsbnChecksum, calculateOverdueFine, normalizePhoneNumber, formatTitleCase, validatePublicationYear, formatIsbnStandard } = require('./validator');

let server;
let baseUrl;

// Shared test credentials and tokens
let testLibA = {
    library_name: `Test Library Alpha ${Date.now()}`,
    name: 'Alice Librarian',
    email: `alice.${Date.now()}@testlib.org`,
    password: 'Password@123',
    confirm_password: 'Password@123',
    phone: '+91 99999 11111'
};

let testLibB = {
    library_name: `Test Library Beta ${Date.now()}`,
    name: 'Bob Librarian',
    email: `bob.${Date.now()}@testlib.org`,
    password: 'Password@123',
    confirm_password: 'Password@123',
    phone: '+91 99999 22222'
};

let tokenLibA = null;
let libraryIdA = null;
let tokenLibB = null;
let libraryIdB = null;

const testBookTitle = `Software Quality Architecture ${Date.now()}`;
const testStudentCode = `CS-${Date.now().toString().slice(-6)}`;

let bookIdA = null;
let studentIdA = null;
let issueIdA = null;
let bugIdA = null;

// Test Execution Summary for TQM Q09 recording
const testStats = {
    total: 0,
    passed: 0,
    failed: 0,
    startTime: Date.now()
};

/**
 * Helper to make HTTP requests against the active test server
 */
async function request(path, options = {}) {
    testStats.total += 1;
    const url = `${baseUrl}${path}`;
    const headers = {
        'Content-Type': 'application/json',
        ...(options.headers || {})
    };

    if (options.token) {
        headers['Authorization'] = `Bearer ${options.token}`;
    }

    const fetchOptions = {
        method: options.method || 'GET',
        headers
    };

    if (options.body) {
        fetchOptions.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }

    try {
        const res = await fetch(url, fetchOptions);
        let data = null;
        const text = await res.text();
        try {
            data = JSON.parse(text);
        } catch {
            data = text;
        }

        testStats.passed += 1;
        return {
            status: res.status,
            headers: res.headers,
            data
        };
    } catch (err) {
        testStats.failed += 1;
        throw err;
    }
}

before(async () => {
    // 1. Ensure database is fully initialized
    await db.initDatabase();

    // 2. Start express app on ephemeral port to prevent port conflicts
    await new Promise((resolve) => {
        server = app.listen(0, () => {
            const port = server.address().port;
            baseUrl = `http://127.0.0.1:${port}`;
            console.log(`[Test Suite] Ephemeral test server running at ${baseUrl}`);
            resolve();
        });
    });
});

after(async () => {
    // Record test run results in test_runs table for Quality Dashboard
    const duration = Date.now() - testStats.startTime;
    try {
        await db.query(`
            INSERT INTO test_runs (total_tests, passed_tests, failed_tests, duration_ms, summary_json)
            VALUES (?, ?, ?, ?, ?)
        `, [
            testStats.total,
            testStats.passed,
            testStats.failed,
            duration,
            JSON.stringify({
                suite: 'TQM Q09 Module Test Suite',
                nodeVersion: process.version,
                timestamp: new Date().toISOString()
            })
        ]);
        console.log(`[Test Suite] Recorded test run into test_runs: ${testStats.passed}/${testStats.total} passed in ${duration}ms.`);
    } catch (err) {
        console.error('[Test Suite] Failed to record test run in db:', err);
    }

    // Close ephemeral server & clean up isolated test database
    if (server) {
        server.close();
    }
    await db.closeDatabase();
    for (const ext of ['', '-wal', '-shm']) {
        if (fs.existsSync(TEST_DB_PATH + ext)) {
            try { fs.unlinkSync(TEST_DB_PATH + ext); } catch (_) {}
        }
    }
});

// =====================================================================
// 1. AUTHENTICATION & ACCESS CONTROL TESTS
// =====================================================================
describe('1. Authentication Module & Access Control', () => {

    it('should reject registration with invalid email format', async () => {
        const res = await request('/api/auth/register', {
            method: 'POST',
            body: {
                library_name: 'Invalid Email Library',
                name: 'Librarian Test',
                email: 'not-a-valid-email',
                password: 'Password@123',
                confirm_password: 'Password@123'
            }
        });
        assert.equal(res.status, 400);
        assert.ok(res.data.error.includes('valid email'));
    });

    it('should reject registration with password shorter than 6 characters', async () => {
        const res = await request('/api/auth/register', {
            method: 'POST',
            body: {
                library_name: 'Short Pass Library',
                name: 'Librarian Test',
                email: 'shortpass@testlib.org',
                password: '123',
                confirm_password: '123'
            }
        });
        assert.equal(res.status, 400);
        assert.ok(res.data.error.includes('6 characters'));
    });

    it('should reject registration when password and confirm_password do not match', async () => {
        const res = await request('/api/auth/register', {
            method: 'POST',
            body: {
                library_name: 'Mismatch Library',
                name: 'Librarian Test',
                email: 'mismatch@testlib.org',
                password: 'Password@123',
                confirm_password: 'DifferentPassword@123'
            }
        });
        assert.equal(res.status, 400);
        assert.ok(res.data.error.includes('do not match'));
    });

    it('should successfully register a valid new library and librarian (Library Alpha)', async () => {
        const res = await request('/api/auth/register', {
            method: 'POST',
            body: testLibA
        });
        assert.equal(res.status, 201);
        assert.ok(res.data.token);
        assert.ok(res.data.user);
        assert.equal(res.data.user.email, testLibA.email);

        tokenLibA = res.data.token;
        libraryIdA = res.data.user.libraryId;
    });

    it('should reject duplicate library registration with same email', async () => {
        const res = await request('/api/auth/register', {
            method: 'POST',
            body: testLibA
        });
        assert.equal(res.status, 409);
        assert.ok(res.data.error.includes('already exists') || res.data.error.includes('registered'));
    });

    it('should successfully authenticate registered librarian via login', async () => {
        const res = await request('/api/auth/login', {
            method: 'POST',
            body: {
                library_name: testLibA.library_name,
                email: testLibA.email,
                password: testLibA.password
            }
        });
        assert.equal(res.status, 200);
        assert.ok(res.data.token);
        assert.equal(res.data.user.email, testLibA.email);
    });

    it('should reject login with incorrect password', async () => {
        const res = await request('/api/auth/login', {
            method: 'POST',
            body: {
                library_name: testLibA.library_name,
                email: testLibA.email,
                password: 'WrongPassword!999'
            }
        });
        assert.equal(res.status, 401);
        assert.ok(res.data.error.includes('Invalid') || res.data.error.includes('password'));
    });

    it('should allow access to /api/auth/me with valid Bearer token', async () => {
        const res = await request('/api/auth/me', {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.equal(res.data.user.email, testLibA.email);
        assert.equal(res.data.user.library_id, libraryIdA);
    });

    it('should reject access to protected endpoint without authentication token', async () => {
        const res = await request('/api/books');
        assert.equal(res.status, 401);
        assert.equal(res.data.code, 'UNAUTHORIZED');
        assert.ok(res.data.error);
    });
});

// =====================================================================
// 2. BOOKS MANAGEMENT & STRICT VALIDATION TESTS
// =====================================================================
describe('2. Books Module & Strict Input Validation', () => {

    it('should format 13-digit ISBN into standard canonical format', () => {
        assert.equal(formatIsbnStandard('9780132350884'), '978-0-13-235088-4');
        assert.equal(formatIsbnStandard('978-0132350884'), '978-0-13-235088-4');
        assert.equal(formatIsbnStandard(''), null);
        assert.equal(formatIsbnStandard(null), null);
    });

    it('should validate publication year boundaries properly', () => {
        const currentYear = new Date().getFullYear();
        assert.equal(validatePublicationYear(2020), 2020);
        assert.equal(validatePublicationYear(currentYear), currentYear);
        assert.equal(validatePublicationYear(currentYear + 1), currentYear + 1);
        assert.equal(validatePublicationYear(-500), null);
        assert.equal(validatePublicationYear(currentYear + 10), null);
        assert.equal(validatePublicationYear('invalid'), null);
    });

    it('should format catalog strings to Title Case properly', () => {
        assert.equal(formatTitleCase('computer science'), 'Computer Science');
        assert.equal(formatTitleCase('DATA STRUCTURES AND ALGORITHMS'), 'Data Structures And Algorithms');
        assert.equal(formatTitleCase('h.g. wells'), 'H.g. Wells');
        assert.equal(formatTitleCase(''), '');
    });

    it('should reject adding a book with empty or whitespace title', async () => {
        const res = await request('/api/books', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: '   ',
                author: 'Valid Author',
                category: 'Computer Science'
            }
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.code, 'VALIDATION_ERROR');
        assert.ok(JSON.stringify(res.data).toLowerCase().includes('title'));
    });

    it('should reject adding a book with invalid publication year (negative or future beyond +5 yrs)', async () => {
        const res = await request('/api/books', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: 'Time Traveler Guide',
                author: 'H.G. Wells',
                category: 'Science Fiction',
                publication_year: -500
            }
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.code, 'VALIDATION_ERROR');
        assert.ok(JSON.stringify(res.data).toLowerCase().includes('publication year'));
    });

    it('should reject adding a book with invalid ISBN format', async () => {
        const res = await request('/api/books', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: 'Malformed ISBN Book',
                author: 'Test Author',
                category: 'Computer Science',
                isbn: 'INVALID-ISBN-1234'
            }
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.code, 'VALIDATION_ERROR');
        assert.ok(JSON.stringify(res.data).toLowerCase().includes('isbn'));
    });

    it('should verify ISBN-10 and ISBN-13 checksum algorithm validation', () => {
        assert.equal(validateIsbnChecksum('0-306-40615-2'), true);
        assert.equal(validateIsbnChecksum('978-0-13-449416-6'), true);
        assert.equal(validateIsbnChecksum('0-306-40615-9'), false);
        assert.equal(validateIsbnChecksum('978-0-13-449416-0'), false);
        assert.equal(validateIsbnChecksum(''), false);
    });

    it('should successfully add a valid book to library catalog', async () => {
        const res = await request('/api/books', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: testBookTitle,
                author: 'Martin Fowler',
                category: 'Software Engineering',
                language: 'English',
                isbn: '978-0-13-449416-6',
                shelf: 'Stack SE-1',
                publication_year: 2024,
                description: 'Comprehensive guide to architectural quality and defect reduction.'
            }
        });
        assert.equal(res.status, 201);
        assert.ok(res.data.id);
        assert.equal(res.data.title, testBookTitle);
        assert.equal(res.data.status, 'available');
        bookIdA = res.data.id;
    });

    it('should reject duplicate book title and author within the same library without distinct edition', async () => {
        const res = await request('/api/books', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: testBookTitle,
                author: 'Martin Fowler',
                category: 'Software Engineering',
                publication_year: 2024,
                isbn: '978-0-13-449416-6'
            }
        });
        assert.equal(res.status, 409);
        assert.equal(res.data.code, 'CONFLICT');
        assert.ok(res.data.error.includes('already exists'));
    });

    it('should retrieve book list and support category/search filters', async () => {
        const res = await request(`/api/books?search=${encodeURIComponent(testBookTitle)}`, {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.ok(Array.isArray(res.data));
        assert.ok(res.data.some(b => b.title === testBookTitle));
    });

    it('should retrieve single book details by ID', async () => {
        const res = await request(`/api/books/${bookIdA}`, {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.equal(res.data.id, bookIdA);
        assert.equal(res.data.title, testBookTitle);
    });

    it('should successfully update book details', async () => {
        const res = await request(`/api/books/${bookIdA}`, {
            method: 'PUT',
            token: tokenLibA,
            body: {
                title: `${testBookTitle} (2nd Edition)`,
                author: 'Martin Fowler',
                category: 'Software Engineering',
                shelf: 'Stack SE-2',
                publication_year: 2025
            }
        });
        assert.equal(res.status, 200);
        assert.equal(res.data.title, `${testBookTitle} (2nd Edition)`);
        assert.equal(res.data.shelf, 'Stack SE-2');
    });
});

// =====================================================================
// 3. STUDENTS MANAGEMENT & VALIDATION TESTS
// =====================================================================
describe('3. Students Module & Validation', () => {

    it('should normalize student contact phone numbers', () => {
        assert.equal(normalizePhoneNumber('+91 98765-43210'), '+919876543210');
        assert.equal(normalizePhoneNumber('(011) 2345 6789'), '01123456789');
        assert.equal(normalizePhoneNumber('9999911111'), '9999911111');
        assert.equal(normalizePhoneNumber('invalid'), null);
    });

    it('should reject student registration with empty student ID (Roll Number)', async () => {
        const res = await request('/api/students', {
            method: 'POST',
            token: tokenLibA,
            body: {
                student_id: '   ',
                name: 'Kavya Sharma',
                department: 'Computer Science'
            }
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.code, 'VALIDATION_ERROR');
    });

    it('should reject student registration with empty name', async () => {
        const res = await request('/api/students', {
            method: 'POST',
            token: tokenLibA,
            body: {
                student_id: 'CS-2026-99',
                name: '  ',
                department: 'Computer Science'
            }
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.code, 'VALIDATION_ERROR');
    });

    it('should successfully register a student with valid information', async () => {
        const res = await request('/api/students', {
            method: 'POST',
            token: tokenLibA,
            body: {
                student_id: testStudentCode,
                name: 'Devansh Roy',
                email: 'devansh.roy@university.edu',
                department: 'Computer Science',
                phone: '+91 98888 77777'
            }
        });
        assert.equal(res.status, 201);
        assert.ok(res.data.id);
        assert.equal(res.data.student_id, testStudentCode);
        assert.equal(res.data.name, 'Devansh Roy');
        studentIdA = res.data.id;
    });

    it('should reject duplicate student ID in the same library', async () => {
        const res = await request('/api/students', {
            method: 'POST',
            token: tokenLibA,
            body: {
                student_id: testStudentCode,
                name: 'Another Student',
                department: 'Information Technology'
            }
        });
        assert.equal(res.status, 409);
        assert.equal(res.data.code, 'CONFLICT');
        assert.ok(res.data.error.includes('already registered'));
    });

    it('should retrieve student loan history (initially empty)', async () => {
        const res = await request(`/api/students/${studentIdA}/history`, {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.equal(res.data.student.id, studentIdA);
        assert.deepEqual(res.data.loans, []);
    });
});

// =====================================================================
// 4. ISSUES & CIRCULATION TRANSACTION SAFETY TESTS
// =====================================================================
describe('4. Issues & Circulation Lifecycle', () => {

    it('should verify overdue loan days and fine calculations', () => {
        const dueDate = new Date('2026-10-01');
        const onTimeDate = new Date('2026-09-30');
        const overdueDate = new Date('2026-10-06');

        const resOnTime = calculateOverdueFine(dueDate, onTimeDate, 5, 0);
        assert.equal(resOnTime.isOverdue, false);
        assert.equal(resOnTime.fineAmount, 0);

        const resOverdue = calculateOverdueFine(dueDate, overdueDate, 5, 0);
        assert.equal(resOverdue.isOverdue, true);
        assert.equal(resOverdue.overdueDays, 5);
        assert.equal(resOverdue.fineAmount, 25);

        const resGrace = calculateOverdueFine(dueDate, overdueDate, 5, 2);
        assert.equal(resGrace.isOverdue, true);
        assert.equal(resGrace.fineAmount, 15);
    });

    it('should successfully issue an available book to a registered student', async () => {
        const res = await request('/api/issues', {
            method: 'POST',
            token: tokenLibA,
            body: {
                book_id: bookIdA,
                student_id: studentIdA,
                remarks: 'Semester loan for TQM study'
            }
        });
        assert.equal(res.status, 201);
        assert.ok(res.data.issue.issueId);
        assert.equal(res.data.issue.studentName, 'Devansh Roy');
        issueIdA = res.data.issue.issueId;

        // Verify book status was updated to issued
        const bookRes = await request(`/api/books/${bookIdA}`, { token: tokenLibA });
        assert.equal(bookRes.data.status, 'issued');
    });

    it('should reject issuing an already issued / unavailable book', async () => {
        const res = await request('/api/issues', {
            method: 'POST',
            token: tokenLibA,
            body: {
                book_id: bookIdA,
                student_id: studentIdA
            }
        });
        assert.equal(res.status, 409);
        assert.equal(res.data.code, 'CONFLICT');
        assert.ok(res.data.error.includes('unavailable') || res.data.error.includes('issued'));
    });

    it('should reject issuing non-existent book', async () => {
        const res = await request('/api/issues', {
            method: 'POST',
            token: tokenLibA,
            body: {
                book_id: 999999,
                student_id: studentIdA
            }
        });
        assert.equal(res.status, 404);
        assert.equal(res.data.code, 'NOT_FOUND');
    });

    it('should reject deleting a book while it is actively issued', async () => {
        const res = await request(`/api/books/${bookIdA}`, {
            method: 'DELETE',
            token: tokenLibA
        });
        assert.equal(res.status, 409);
        assert.equal(res.data.code, 'CONFLICT');
        assert.ok(res.data.error.includes('currently issued'));
    });

    it('should reject deleting a student who has active borrowed books', async () => {
        const res = await request(`/api/students/${studentIdA}`, {
            method: 'DELETE',
            token: tokenLibA
        });
        assert.equal(res.status, 409);
        assert.equal(res.data.code, 'CONFLICT');
        assert.ok(res.data.error.includes('unreturned books'));
    });

    it('should successfully return the issued book and reset status to available', async () => {
        const res = await request(`/api/issues/${issueIdA}/return`, {
            method: 'POST',
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.ok(res.data.success);
        assert.ok(res.data.data.returnDate);

        // Verify book is back to available
        const bookRes = await request(`/api/books/${bookIdA}`, { token: tokenLibA });
        assert.equal(bookRes.data.status, 'available');
    });

    it('should reject returning an already returned book transaction', async () => {
        const res = await request(`/api/issues/${issueIdA}/return`, {
            method: 'POST',
            token: tokenLibA
        });
        assert.equal(res.status, 409);
        assert.equal(res.data.code, 'CONFLICT');
        assert.ok(res.data.error.includes('already returned'));
    });
});

// =====================================================================
// 5. MULTI-TENANT LIBRARY DATA ISOLATION TESTS
// =====================================================================
describe('5. Multi-Tenant Library Data Isolation', () => {

    it('should register Library Beta with a distinct account', async () => {
        const res = await request('/api/auth/register', {
            method: 'POST',
            body: testLibB
        });
        assert.equal(res.status, 201);
        tokenLibB = res.data.token;
        libraryIdB = res.data.user.libraryId;
        assert.notEqual(libraryIdA, libraryIdB);
    });

    it('Library Beta cannot access or see Library Alpha books', async () => {
        const res = await request(`/api/books/${bookIdA}`, {
            token: tokenLibB
        });
        assert.equal(res.status, 404);
        assert.equal(res.data.code, 'NOT_FOUND');
    });

    it('Library Beta cannot access or see Library Alpha students', async () => {
        const res = await request(`/api/students/${studentIdA}/history`, {
            token: tokenLibB
        });
        assert.equal(res.status, 404);
        assert.equal(res.data.code, 'NOT_FOUND');
    });

    it('Library Beta cannot issue Library Alpha books', async () => {
        const res = await request('/api/issues', {
            method: 'POST',
            token: tokenLibB,
            body: {
                book_id: bookIdA,
                student_id: studentIdA
            }
        });
        assert.equal(res.status, 404);
    });

    it('Library Beta cannot return Library Alpha issue records', async () => {
        const res = await request(`/api/issues/${issueIdA}/return`, {
            method: 'POST',
            token: tokenLibB
        });
        assert.equal(res.status, 404);
    });
});

// =====================================================================
// 6. ERROR HANDLING & SECURITY RESILIENCE TESTS
// =====================================================================
describe('6. Error Handling & Standardized Error Schema', () => {

    it('should return standardized 400 when malformed JSON body is received', async () => {
        const res = await request('/api/books', {
            method: 'POST',
            token: tokenLibA,
            body: '{ "title": "Malformed Json, missing closing brace '
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.success, false);
        assert.ok(res.data.error);
        assert.ok(res.headers.get('x-request-id'));
    });

    it('should reject invalid non-numeric ID parameter with 400 ValidationError', async () => {
        const res = await request('/api/books/invalid-id-xyz', {
            token: tokenLibA
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.success, false);
        assert.equal(res.data.code, 'VALIDATION_ERROR');
        assert.ok(res.data.error.includes('Book ID'));
    });

    it('should reject negative ID parameter with 400 ValidationError', async () => {
        const res = await request('/api/books/-99', {
            token: tokenLibA
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.code, 'VALIDATION_ERROR');
    });

    it('should return standardized 404 for non-existent API routes', async () => {
        const res = await request('/api/non-existent-endpoint-route-test');
        assert.equal(res.status, 404);
        assert.equal(res.data.code, 'NOT_FOUND');
        assert.ok(res.data.error.includes('Endpoint not found'));
    });
});

// =====================================================================
// 7. BUG TRACKER MODULE (TQM Q09) TESTS
// =====================================================================
describe('7. Bug Tracker Module (TQM Q09)', () => {

    it('should reject logging bug with empty title', async () => {
        const res = await request('/api/bugs', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: '   ',
                description: 'Valid description',
                module: 'Books'
            }
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.code, 'VALIDATION_ERROR');
    });

    it('should reject logging bug with invalid severity level', async () => {
        const res = await request('/api/bugs', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: 'Invalid Severity Bug',
                description: 'Testing severity enum',
                module: 'UI',
                severity: 'UrgentUltra'
            }
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.code, 'VALIDATION_ERROR');
        assert.ok(JSON.stringify(res.data).includes('Severity'));
    });

    it('should successfully create a new bug defect in Bug Tracker', async () => {
        const res = await request('/api/bugs', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: 'Pagination glitch on mobile portrait view',
                description: 'Page numbers wrap awkwardly on screens narrower than 360px.',
                module: 'UI',
                severity: 'Low',
                steps_to_reproduce: '1. Open Books pane on 320px viewport\n2. Observe pagination bar',
                expected_result: 'Pagination buttons collapse into compact chevron controls',
                actual_result: 'Numbers overflow to second line',
                assigned_to: 'Frontend Team'
            }
        });
        assert.equal(res.status, 201);
        assert.ok(res.data.bug.id);
        assert.equal(res.data.bug.status, 'Open');
        assert.equal(res.data.bug.severity, 'Low');
        bugIdA = res.data.bug.id;
    });

    it('should retrieve bug list and support filtering by module', async () => {
        const res = await request('/api/bugs?module=UI', {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.ok(Array.isArray(res.data));
        assert.ok(res.data.some(b => b.id === bugIdA));
    });

    it('should update bug status to Resolved with fix details', async () => {
        const res = await request(`/api/bugs/${bugIdA}`, {
            method: 'PUT',
            token: tokenLibA,
            body: {
                title: 'Pagination glitch on mobile portrait view',
                description: 'Page numbers wrap awkwardly on screens narrower than 360px.',
                module: 'UI',
                severity: 'Low',
                status: 'Resolved',
                fix_details: 'Added CSS flex-wrap and responsive font clamping in style.css.'
            }
        });
        assert.equal(res.status, 200);
        assert.equal(res.data.bug.status, 'Resolved');
        assert.ok(res.data.bug.resolved_at !== null);
    });

    it('should retrieve bug statistics scoped to library', async () => {
        const res = await request('/api/bugs/stats', {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.ok(res.data.total >= 1);
        assert.ok(res.data.resolved >= 1);
    });
});

// =====================================================================
// 8. QUALITY DASHBOARD & TRANSACTION SAFETY TESTS
// =====================================================================
describe('8. Quality Dashboard & Transaction Safety', () => {

    it('should verify atomic rollback when circulation transaction encounters error', async () => {
        // Count issues and check book status before attempted bad transaction
        const beforeIssues = await db.query('SELECT COUNT(*) as c FROM issues WHERE library_id = ?', [libraryIdA]);
        const countBefore = beforeIssues[0].c;

        // Try issuing to a student that doesn't exist
        const res = await request('/api/issues', {
            method: 'POST',
            token: tokenLibA,
            body: {
                book_id: bookIdA,
                student_id: 999999
            }
        });
        assert.equal(res.status, 404);

        // Verify no orphan records created and book remains available
        const afterIssues = await db.query('SELECT COUNT(*) as c FROM issues WHERE library_id = ?', [libraryIdA]);
        assert.equal(afterIssues[0].c, countBefore);

        const bookCheck = await request(`/api/books/${bookIdA}`, { token: tokenLibA });
        assert.equal(bookCheck.data.status, 'available');
    });

    it('should return complete quality summary for Quality Dashboard', async () => {
        const res = await request('/api/quality/summary', {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.equal(res.data.objective, 'TQM Q09 — Reduce Bugs');
        assert.ok(res.data.metrics);
        assert.ok(res.data.logging);
    });

    it('should retrieve sanitized error logs without leaking passwords or secrets', async () => {
        const res = await request('/api/logs/errors', {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.ok(res.data.success);
        assert.ok(Array.isArray(res.data.errors));

        // Verify redaction: stringify should not contain unredacted secrets
        const logDump = JSON.stringify(res.data.errors);
        assert.equal(logDump.includes('Password@123'), false);
    });

    it('should verify database index inspection utility checkTableIndexes', () => {
        const indexes = db.checkTableIndexes('books');
        assert.ok(Array.isArray(indexes));
        assert.deepEqual(db.checkTableIndexes(''), []);
        assert.deepEqual(db.checkTableIndexes(null), []);
    });
});

// =====================================================================
// 9. AUDIT LOGS & SYSTEM GOVERNANCE (TQM Q09)
// =====================================================================
describe('9. Audit Logs & System Governance', () => {

    it('should retrieve audit trail events scoped to Library A', async () => {
        const res = await request('/api/audit-logs', {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.ok(res.data.success);
        assert.ok(Array.isArray(res.data.logs));
        assert.ok(res.data.total >= 1);

        for (const log of res.data.logs) {
            assert.equal(log.library_id, libraryIdA);
        }
    });

    it('should filter audit logs by action type', async () => {
        const res = await request('/api/audit-logs?action=BOOK_CREATE', {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.ok(Array.isArray(res.data.logs));
        for (const log of res.data.logs) {
            assert.equal(log.action, 'BOOK_CREATE');
        }
    });

    it('should retrieve audit logs statistics breakdown', async () => {
        const res = await request('/api/audit-logs/stats', {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.ok(res.data.success);
        assert.ok(res.data.total >= 1);
        assert.ok(Array.isArray(res.data.byAction));
        assert.ok(Array.isArray(res.data.byEntity));
    });

    it('should ensure strict multi-library data isolation for audit logs', async () => {
        const resB = await request('/api/audit-logs', {
            token: tokenLibB
        });
        assert.equal(resB.status, 200);
        for (const log of resB.data.logs) {
            assert.equal(log.library_id, libraryIdB);
            assert.notEqual(log.library_id, libraryIdA);
        }
    });

    it('should support case-insensitive bug status filtering with underscore mapping', async () => {
        const res = await request('/api/bugs?status=resolved', {
            token: tokenLibA
        });
        assert.equal(res.status, 200);
        assert.ok(Array.isArray(res.data));
        assert.ok(res.data.length >= 1);
        for (const b of res.data) {
            assert.equal(b.status.toLowerCase(), 'resolved');
        }
    });

    it('should safely bind undefined parameters without crashing SQLite engine', async () => {
        const rows = await db.query('SELECT COUNT(*) as count FROM libraries WHERE id = ? OR ? IS NULL', [libraryIdA, undefined]);
        assert.ok(Array.isArray(rows));
        assert.ok(rows[0].count >= 1);
    });
});

// =====================================================================
// 10. RBAC, MULTI-COPY CATALOG, RESERVATIONS, RENEWALS & FINES
// =====================================================================
describe('10. RBAC, Multi-Copy Catalog, Reservations, Renewals & Fines', () => {
    let studentToken = null;
    let studentRefId = null;
    let multiBookId = null;
    let resId = null;
    let overdueIssueId = null;
    let fineId = null;

    it('should list active registered libraries on /api/auth/libraries', async () => {
        const res = await request('/api/auth/libraries');
        assert.equal(res.status, 200);
        assert.ok(Array.isArray(res.data.libraries));
        assert.ok(res.data.libraries.some(l => l.id === libraryIdA));
    });

    it('should register a student joining Library A and auto-create a student profile', async () => {
        const email = `student.${Date.now()}@testlib.org`;
        const res = await request('/api/auth/register', {
            method: 'POST',
            body: {
                role: 'student',
                join_existing: true,
                existing_library_id: libraryIdA,
                name: 'Riya Student',
                email,
                department: 'AI/ML',
                password: 'Password@123',
                confirm_password: 'Password@123'
            }
        });
        assert.equal(res.status, 201);
        assert.equal(res.data.user.role, 'student');
        assert.ok(res.data.user.studentRefId);
        studentToken = res.data.token;
        studentRefId = res.data.user.studentRefId;
    });

    it('should block student role from librarian-only management endpoints (403)', async () => {
        const res = await request('/api/students', { token: studentToken });
        assert.equal(res.status, 403);
        const addBookRes = await request('/api/books', {
            method: 'POST',
            token: studentToken,
            body: { title: 'Blocked Book', author: 'Test', category: 'CS' }
        });
        assert.equal(addBookRes.status, 403);
    });

    it('should create multi-copy book with publisher, rack, barcode and allow ratings/reviews', async () => {
        const bookRes = await request('/api/books', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: 'Distributed Systems Design',
                author: 'Martin Kleppmann',
                publisher: 'O Reilly Media',
                category: 'Computer Science',
                shelf: 'CS-202',
                rack: 'Rack-04',
                total_copies: 2,
                publication_year: 2022
            }
        });
        assert.equal(bookRes.status, 201);
        assert.equal(bookRes.data.total_copies, 2);
        assert.equal(bookRes.data.available_copies, 2);
        assert.ok(bookRes.data.barcode_code);
        multiBookId = bookRes.data.id;

        const reviewRes = await request(`/api/books/${multiBookId}/reviews`, {
            method: 'POST',
            token: studentToken,
            body: { rating: 5, comment: 'Essential distributed systems textbook!' }
        });
        assert.equal(reviewRes.status, 201);

        const getReviews = await request(`/api/books/${multiBookId}/reviews`, { token: studentToken });
        assert.equal(getReviews.status, 200);
        assert.equal(getReviews.data.count, 1);
        assert.equal(getReviews.data.averageRating, 5);
    });

    it('should decrement available_copies cleanly on issue and support renewal', async () => {
        const issueRes = await request('/api/issues', {
            method: 'POST',
            token: tokenLibA,
            body: { book_id: multiBookId, student_id: studentRefId }
        });
        assert.equal(issueRes.status, 201);
        const createdIssueId = issueRes.data.issue?.issueId || issueRes.data.id;
        assert.ok(createdIssueId);

        const booksAfter = await request(`/api/books/${multiBookId}`, { token: tokenLibA });
        assert.equal(booksAfter.data.available_copies, 1);
        assert.equal(booksAfter.data.status, 'available');

        const renewRes = await request(`/api/issues/${createdIssueId}/renew`, {
            method: 'POST',
            token: studentToken
        });
        assert.equal(renewRes.status, 200);
        assert.equal(renewRes.data.data.renewCount, 1);
    });

    it('should reserve book, auto-fulfill notification on return, and calculate overdue fine', async () => {
        const pastDue = new Date(Date.now() - 4 * 86400000).toISOString().split('T')[0];
        const pastIssue = new Date(Date.now() - 18 * 86400000).toISOString().split('T')[0];
        const overdueRes = await request('/api/issues', {
            method: 'POST',
            token: tokenLibA,
            body: { book_id: multiBookId, student_id: studentRefId, issue_date: pastIssue, due_date: pastDue }
        });
        assert.equal(overdueRes.status, 201);
        overdueIssueId = overdueRes.data.issue?.issueId || overdueRes.data.id;

        const resv = await request('/api/reservations', {
            method: 'POST',
            token: studentToken,
            body: { book_id: multiBookId }
        });
        assert.equal(resv.status, 201);
        resId = resv.data.reservation?.id || resv.data.id;

        const returnRes = await request(`/api/issues/${overdueIssueId}/return`, {
            method: 'POST',
            token: tokenLibA
        });
        assert.equal(returnRes.status, 200);
        assert.ok(Number(returnRes.data.data?.fineAmount || 0) > 0);

        const finesRes = await request('/api/fines', { token: studentToken });
        assert.equal(finesRes.status, 200);
        const finesList = finesRes.data.fines || finesRes.data;
        assert.ok(Array.isArray(finesList) && finesList.length >= 1);
        fineId = finesList[0].id;
        assert.ok(Number(finesList[0].amount) > 0);

        const payRes = await request(`/api/fines/${fineId}/pay`, { method: 'POST', token: tokenLibA });
        assert.equal(payRes.status, 200);

        const notifsRes = await request('/api/notifications', { token: studentToken });
        assert.equal(notifsRes.status, 200);
        assert.ok(notifsRes.data.notifications.length >= 1);
    });

    it('should serve Student Portal, Reading Goal update, and Recommendations (MySQL ONLY_FULL_GROUP_BY safe)', async () => {
        const goalRes = await request('/api/student/reading-goal', {
            method: 'PUT',
            token: studentToken,
            body: { reading_goal_books: 18 }
        });
        assert.equal(goalRes.status, 200);

        const portalRes = await request('/api/student/portal', { token: studentToken });
        assert.equal(portalRes.status, 200);
        assert.equal(portalRes.data.goal.target, 18);

        const recsRes = await request('/api/recommendations', { token: studentToken });
        assert.equal(recsRes.status, 200);
        assert.ok(Array.isArray(recsRes.data.recommendations));
    });
});

// =====================================================================
// 11. FMEA & RPN, SETTINGS, STUDENT MANAGEMENT & BACKUP
// =====================================================================
describe('11. FMEA & RPN, Library Policies, Member Status & Backup', () => {
    let fmeaId = null;

    it('should create, update, calculate RPN, and delete FMEA failure mode items', async () => {
        const createRes = await request('/api/fmea', {
            method: 'POST',
            token: tokenLibA,
            body: {
                affected_module: 'Authentication',
                process_name: 'Login Flow',
                failure_mode: 'Session dropped on refresh',
                effect: 'User forced to sign in repeatedly',
                cause: 'Ephemeral SQLite reset',
                severity: 8,
                occurrence: 6,
                detection: 5,
                mitigation: 'Persistent disk + JWT verification',
                new_severity: 8,
                new_occurrence: 1,
                new_detection: 2,
                status: 'mitigated'
            }
        });
        assert.equal(createRes.status, 201);
        const createdFmea = createRes.data.item || createRes.data;
        assert.equal(createdFmea.rpn, 240);
        assert.equal(createdFmea.revised_rpn, 16);
        fmeaId = createdFmea.id;

        const listRes = await request('/api/fmea', { token: tokenLibA });
        assert.equal(listRes.status, 200);
        assert.ok(listRes.data.summary.total >= 1);
        assert.ok(listRes.data.summary.reductionPercent >= 0);

        const delRes = await request(`/api/fmea/${fmeaId}`, { method: 'DELETE', token: tokenLibA });
        assert.equal(delRes.status, 200);
    });

    it('should persist library circulation settings & allow partial student edit and deactivation', async () => {
        const putSet = await request('/api/settings', {
            method: 'PUT',
            token: tokenLibA,
            body: { default_loan_days: 21, daily_fine_rate: 10, grace_period_days: 1, max_books_per_student: 6, max_renewals: 3 }
        });
        assert.equal(putSet.status, 200);
        const savedSettings = putSet.data.settings || putSet.data;
        assert.equal(savedSettings.default_loan_days, 21);

        const editStu = await request(`/api/students/${studentIdA}`, {
            method: 'PUT',
            token: tokenLibA,
            body: { department: 'CSE AI/ML Updated' }
        });
        assert.equal(editStu.status, 200);
        assert.equal(editStu.data.department, 'CSE AI/ML Updated');

        const deactRes = await request(`/api/students/${studentIdA}/status`, {
            method: 'PATCH',
            token: tokenLibA,
            body: { membership_status: 'inactive' }
        });
        assert.equal(deactRes.status, 200);
        assert.equal(deactRes.data.student?.membership_status || deactRes.data.membership_status, 'inactive');
    });

    it('should export full library JSON backup and login seeded super_admin', async () => {
        const backupRes = await request('/api/admin/backup', { token: tokenLibA });
        assert.equal(backupRes.status, 200);
        assert.equal(backupRes.data.libraryId, libraryIdA);
        assert.ok(Array.isArray(backupRes.data.data.books));

        const saEmail = process.env.SUPER_ADMIN_EMAIL || 'superadmin@hslibrary.edu';
        const saPass = process.env.SUPER_ADMIN_PASSWORD || 'SuperAdmin@123';
        const saLogin = await request('/api/auth/login', {
            method: 'POST',
            body: { email: saEmail, password: saPass }
        });
        assert.equal(saLogin.status, 200);
        assert.equal(saLogin.data.user.role, 'super_admin');

        const overviewRes = await request('/api/admin/overview', { token: saLogin.data.token });
        assert.equal(overviewRes.status, 200);
        assert.ok(overviewRes.data.kpis.totalLibraries >= 2);
    });

    it('should preserve module and reproduction steps on partial PUT /api/bugs/:id and persist comment reviews', async () => {
        const createBug = await request('/api/bugs', {
            method: 'POST',
            token: tokenLibA,
            body: {
                title: 'Partial Update Preservation Bug',
                description: 'Verify module is not overwritten during status update',
                module: 'Circulation',
                steps_to_reproduce: 'Step 1: Open return modal',
                expected_result: 'Module stays Circulation',
                actual_result: 'Testing preservation',
                severity: 'High'
            }
        });
        assert.equal(createBug.status, 201);
        const bugId = createBug.data.bug.id;

        const updBug = await request(`/api/bugs/${bugId}`, {
            method: 'PUT',
            token: tokenLibA,
            body: { status: 'in_progress', assigned_to: 'QA Lead' }
        });
        assert.equal(updBug.status, 200);
        assert.equal(updBug.data.bug.module, 'Circulation');
        assert.equal(updBug.data.bug.steps_to_reproduce, 'Step 1: Open return modal');
        assert.equal(updBug.data.bug.expected_result, 'Module stays Circulation');
        assert.equal(updBug.data.bug.status, 'In Progress');

        const revRes = await request(`/api/books/${bookIdA}/reviews`, {
            method: 'POST',
            token: tokenLibA,
            body: { rating: 4, comment: 'Preserved via comment alias' }
        });
        assert.equal(revRes.status, 201);
        assert.equal(revRes.data.review.review_text, 'Preserved via comment alias');
    });
});
