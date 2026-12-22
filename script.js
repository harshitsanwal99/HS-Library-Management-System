/**
 * =============================================================================
 * HS LIBRARY — MULTI-LIBRARY CLIENT CONTROLLER
 * Full-stack single-page application controller with librarian authentication,
 * strict data isolation, reactive DOM rendering, toast alerts, and CSV exports.
 * =============================================================================
 */

// Application State
const state = {
    token: localStorage.getItem('hslibrary_token') || sessionStorage.getItem('hslibrary_token') || null,
    currentUser: JSON.parse(localStorage.getItem('hslibrary_user') || sessionStorage.getItem('hslibrary_user') || 'null'),
    currentTab: 'dashboard',
    theme: localStorage.getItem('hslibrary_theme') || 'light',
    booksViewMode: localStorage.getItem('hslibrary_books_view') || 'gallery',
    loanDays: parseInt(localStorage.getItem('hslibrary_loan_days') || '14', 10),
    books: [],
    students: [],
    issues: [],
    bugs: [],
    auditLogs: [],
    qualitySummary: null,
    errorLogs: [],
    stats: null,
    reports: null,
    dbInfo: null,
    activeResetToken: null,
    activeResetEmail: null
};

// API Base URL
// Intelligent API Base URL (auto-connects to backend on port 5000 if opened via Live Server or file://)
const API_BASE = (typeof window !== 'undefined' && (
    window.location.protocol === 'file:' ||
    (window.location.hostname === 'localhost' && window.location.port && window.location.port !== '5000') ||
    (window.location.hostname === '127.0.0.1' && window.location.port && window.location.port !== '5000')
)) ? 'http://localhost:5000/api' : '/api';

// Initialize Application
document.addEventListener('DOMContentLoaded', async () => {
    initTheme();
    initCurrentDate();
    initAuthUI();
    initNavigation();
    initModals();
    initShortcuts();
    initFormHandlers();
    initCoverUploadWidgets();
    initExtendedPlatformFeatures();

    // Check system health
    await checkSystemHealth();

    // Check hash route for password reset token
    const handledHash = await checkHashRoute();

    // Verify session or show login if not on reset hash
    if (!handledHash) {
        if (state.token) {
            const verified = await verifyCurrentSession();
            if (verified) {
                enterDashboard();
            } else {
                showAuthScreen('signin');
            }
        } else {
            showAuthScreen('signin');
        }
    }

    if (window.lucide) {
        window.lucide.createIcons();
    }
});

// Reactively respond to hash navigation (e.g. #reset-password?token=...)
window.addEventListener('hashchange', checkHashRoute);

// =============================================================================
// 1. AUTHENTICATED FETCH HELPER
// =============================================================================

async function fetchApi(endpoint, options = {}) {
    const headers = options.headers || {};
    if (!headers['Content-Type'] && !(options.body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
    }

    if (state.token) {
        headers['Authorization'] = `Bearer ${state.token}`;
    }

    const response = await fetch(`${API_BASE}${endpoint}`, {
        ...options,
        headers
    });

    if (response.status === 401) {
        console.warn('Received 401 Unauthorized from backend. Clearing session.');
        handleLogout(false);
        showToast('Your session has expired. Please sign in again.', 'warning');
        throw new Error('Authentication required');
    }

    return response;
}

// =============================================================================
// 2. AUTHENTICATION & SESSION MANAGEMENT
// =============================================================================

function initAuthUI() {
    // 1. Remember Me & Autofill Initialization
    const rememberedEmail = localStorage.getItem('hslibrary_remembered_email');
    const loginEmailInput = document.getElementById('loginEmail');
    const loginRememberMe = document.getElementById('loginRememberMe');
    if (rememberedEmail && loginEmailInput) {
        loginEmailInput.value = rememberedEmail;
        if (loginRememberMe) loginRememberMe.checked = true;
    }

    // 2. Auth Pane Switching
    const tabSignInBtn = document.getElementById('tabSignInBtn');
    const tabRegisterBtn = document.getElementById('tabRegisterBtn');
    const linkSwitchRegister = document.getElementById('linkSwitchRegister');
    const linkSwitchSignIn = document.getElementById('linkSwitchSignIn');
    const linkForgotPassword = document.getElementById('linkForgotPassword');
    const linkForgotBackToLogin = document.getElementById('linkForgotBackToLogin');
    const linkResetBackToLogin = document.getElementById('linkResetBackToLogin');

    if (tabSignInBtn) tabSignInBtn.addEventListener('click', () => showAuthPane('signin'));
    if (tabRegisterBtn) tabRegisterBtn.addEventListener('click', () => showAuthPane('register'));
    if (linkSwitchRegister) linkSwitchRegister.addEventListener('click', (e) => { e.preventDefault(); showAuthPane('register'); });
    if (linkSwitchSignIn) linkSwitchSignIn.addEventListener('click', (e) => { e.preventDefault(); showAuthPane('signin'); });
    if (linkForgotPassword) linkForgotPassword.addEventListener('click', (e) => { e.preventDefault(); showAuthPane('forgot'); });
    if (linkForgotBackToLogin) linkForgotBackToLogin.addEventListener('click', (e) => { e.preventDefault(); showAuthPane('signin'); });
    if (linkResetBackToLogin) linkResetBackToLogin.addEventListener('click', (e) => { e.preventDefault(); showAuthPane('signin'); });

    // 3. Password Show/Hide Toggles
    initPasswordToggle('loginPassword', 'toggleLoginPasswordBtn', 'loginEyeIcon');
    initPasswordToggle('regPassword', 'toggleRegPasswordBtn', 'regEyeIcon');
    initPasswordToggle('resetNewPassword', 'toggleResetNewPasswordBtn', 'resetNewEyeIcon');
    initPasswordToggle('resetConfirmPassword', 'toggleResetConfirmPasswordBtn', 'resetConfirmEyeIcon');

    // 4. Live Password Strength Validation on Reset
    const resetNewPassInput = document.getElementById('resetNewPassword');
    if (resetNewPassInput) {
        resetNewPassInput.addEventListener('input', () => {
            const val = resetNewPassInput.value;
            updatePasswordRule('ruleLength', val.length >= 8);
            updatePasswordRule('ruleUpper', /[A-Z]/.test(val));
            updatePasswordRule('ruleLower', /[a-z]/.test(val));
            updatePasswordRule('ruleNumber', /[0-9]/.test(val));
        });
    }

    // 5. Login Form Submit & Auth Error Helpers
    const loginForm = document.getElementById('loginForm');
    if (loginForm) {
        loginForm.addEventListener('submit', handleLoginSubmit);
    }

    // Registration Role Switcher (Library Owner creates new branch; Librarian/Student join existing)
    const regRoleSelect = document.getElementById('regRoleSelect');
    const syncRegRoleFields = () => {
        const role = regRoleSelect ? regRoleSelect.value : 'library_owner';
        const newLibGrp = document.getElementById('regNewLibraryGroup');
        const joinLibGrp = document.getElementById('regJoinLibraryGroup');
        const stuFieldsGrp = document.getElementById('regStudentFieldsGroup');
        const createNew = role === 'library_owner';
        if (newLibGrp) newLibGrp.classList.toggle('hidden', !createNew);
        if (joinLibGrp) joinLibGrp.classList.toggle('hidden', createNew);
        if (stuFieldsGrp) stuFieldsGrp.classList.toggle('hidden', role !== 'student');
    };
    if (regRoleSelect) {
        regRoleSelect.addEventListener('change', () => {
            syncRegRoleFields();
            if (regRoleSelect.value !== 'library_owner') loadAuthLibraries();
        });
        syncRegRoleFields();
    }
    if (tabRegisterBtn) {
        tabRegisterBtn.addEventListener('click', () => loadAuthLibraries());
    }
    if (linkSwitchRegister) {
        linkSwitchRegister.addEventListener('click', () => loadAuthLibraries());
    }

    // 6. Register Form Submit
    const registerForm = document.getElementById('registerForm');
    if (registerForm) {
        registerForm.addEventListener('submit', handleRegisterSubmit);
    }

    // 7. Forgot Password Form Submit & Proceed to Reset
    const forgotForm = document.getElementById('forgotPasswordForm');
    if (forgotForm) {
        forgotForm.addEventListener('submit', handleForgotPasswordSubmit);
    }
    const proceedResetBtn = document.getElementById('proceedResetBtn') || document.getElementById('devOpenResetBtn');
    if (proceedResetBtn) {
        proceedResetBtn.addEventListener('click', handleProceedToReset);
    }

    // 8. Reset Password Form Submit
    const resetForm = document.getElementById('resetPasswordForm');
    if (resetForm) {
        resetForm.addEventListener('submit', handleResetPasswordSubmit);
    }

    // Logout Buttons
    const headerLogout = document.getElementById('headerLogoutBtn');
    const sidebarLogout = document.getElementById('sidebarLogoutBtn');
    const settingLogout = document.getElementById('settingLogoutBtn');
    if (headerLogout) headerLogout.addEventListener('click', () => handleLogout(true));
    if (sidebarLogout) sidebarLogout.addEventListener('click', () => handleLogout(true));
    if (settingLogout) settingLogout.addEventListener('click', () => handleLogout(true));
}

function showAuthPane(paneName) {
    const authTabs = document.querySelector('.auth-tabs');
    const tabSignInBtn = document.getElementById('tabSignInBtn');
    const tabRegisterBtn = document.getElementById('tabRegisterBtn');
    const authSignInPane = document.getElementById('authSignInPane');
    const authRegisterPane = document.getElementById('authRegisterPane');
    const authForgotPane = document.getElementById('authForgotPane');
    const authResetPane = document.getElementById('authResetPane');

    // Hide all tab panes
    [authSignInPane, authRegisterPane, authForgotPane, authResetPane].forEach(p => {
        if (p) p.classList.remove('active');
    });

    if (paneName === 'register') {
        if (authTabs) authTabs.style.display = 'grid';
        if (tabSignInBtn) tabSignInBtn.classList.remove('active');
        if (tabRegisterBtn) tabRegisterBtn.classList.add('active');
        if (authRegisterPane) authRegisterPane.classList.add('active');
    } else if (paneName === 'forgot') {
        if (authTabs) authTabs.style.display = 'none';
        if (authForgotPane) authForgotPane.classList.add('active');
        const forgotEmail = document.getElementById('forgotEmail');
        if (forgotEmail) setTimeout(() => forgotEmail.focus(), 50);
    } else if (paneName === 'reset') {
        if (authTabs) authTabs.style.display = 'none';
        if (authResetPane) authResetPane.classList.add('active');
        const resetPass = document.getElementById('resetNewPassword');
        if (resetPass) setTimeout(() => resetPass.focus(), 50);
    } else { // default 'signin'
        if (authTabs) authTabs.style.display = 'grid';
        if (tabRegisterBtn) tabRegisterBtn.classList.remove('active');
        if (tabSignInBtn) tabSignInBtn.classList.add('active');
        if (authSignInPane) authSignInPane.classList.add('active');
    }

    if (window.lucide) window.lucide.createIcons();
}

function updatePasswordRule(elemId, isValid) {
    const el = document.getElementById(elemId);
    if (el) {
        el.classList.toggle('valid', isValid);
    }
}

async function checkHashRoute() {
    const hash = window.location.hash;
    if (hash && hash.startsWith('#reset-password')) {
        const queryIndex = hash.indexOf('?');
        if (queryIndex !== -1) {
            const params = new URLSearchParams(hash.substring(queryIndex + 1));
            const token = params.get('token');
            if (token) {
                await openResetPasswordView(token);
                return true;
            }
        }
    }
    return false;
}

async function openResetPasswordView(token) {
    showAuthScreen('reset');
    const tokenInput = document.getElementById('resetTokenInput');
    if (tokenInput) tokenInput.value = token;

    try {
        const res = await fetch(`${API_BASE}/auth/verify-reset-token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token })
        });
        const data = await res.json();
        if (!res.ok || !data.valid) {
            throw new Error(data.error || 'Password reset link is invalid or has expired.');
        }

        const desc = document.getElementById('resetPaneDesc');
        if (desc && data.email) {
            desc.textContent = `Set a new secure password for ${data.email}.`;
        }
    } catch (err) {
        showToast(err.message, 'danger', 5000);
        showAuthPane('forgot');
    }
}

async function handleForgotPasswordSubmit(e) {
    e.preventDefault();
    const emailInput = document.getElementById('forgotEmail');
    const email = emailInput ? emailInput.value.trim() : '';
    const emailErr = document.getElementById('forgotEmailError');
    if (emailErr) emailErr.textContent = '';

    if (!email || !email.includes('@')) {
        if (emailErr) emailErr.textContent = 'Please enter a valid librarian email.';
        return;
    }

    const submitBtn = document.getElementById('forgotSubmitBtn');
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span>Processing request...</span>';

    try {
        const res = await fetch(`${API_BASE}/auth/forgot-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to process password reset request');

        const token = data.resetToken || data.devToken;
        if (token) {
            state.activeResetToken = token;
            state.activeResetEmail = email;
        }

        showToast(data.message || 'If that email is registered, recovery instructions have been prepared.', 'success', 5000);
    } catch (err) {
        showToast(err.message, 'danger');
    } finally {
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i data-lucide="send"></i><span>Generate Reset Link</span>';
        if (window.lucide) window.lucide.createIcons();
    }
}

async function handleProceedToReset(e) {
    if (e) e.preventDefault();

    const emailInput = document.getElementById('forgotEmail');
    const email = emailInput ? emailInput.value.trim() : '';
    const emailErr = document.getElementById('forgotEmailError');
    if (emailErr) emailErr.textContent = '';

    // If an active reset token is already cached for this email in memory, proceed directly
    if (state.activeResetToken && (!email || state.activeResetEmail === email)) {
        await openResetPasswordView(state.activeResetToken);
        return;
    }

    // If not cached, validate email field
    if (!email || !email.includes('@')) {
        if (emailErr) emailErr.textContent = 'Please enter a valid librarian email.';
        showToast('Please enter your registered librarian email first.', 'warning');
        if (emailInput) emailInput.focus();
        return;
    }

    const proceedBtn = document.getElementById('proceedResetBtn') || document.getElementById('devOpenResetBtn');
    if (proceedBtn) {
        proceedBtn.disabled = true;
        proceedBtn.innerHTML = '<span>Verifying reset request...</span>';
    }

    try {
        const res = await fetch(`${API_BASE}/auth/forgot-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to process password reset request');

        const token = data.resetToken || data.devToken;
        if (token) {
            state.activeResetToken = token;
            state.activeResetEmail = email;
            await openResetPasswordView(token);
        } else {
            showToast(data.message || 'If that email is registered, recovery instructions have been prepared.', 'info', 5000);
        }
    } catch (err) {
        showToast(err.message, 'danger');
    } finally {
        if (proceedBtn) {
            proceedBtn.disabled = false;
            proceedBtn.innerHTML = '<i data-lucide="arrow-right"></i><span>Proceed to Reset Password</span>';
            if (window.lucide) window.lucide.createIcons();
        }
    }
}

async function handleResetPasswordSubmit(e) {
    e.preventDefault();
    const tokenInput = document.getElementById('resetTokenInput');
    const newPassInput = document.getElementById('resetNewPassword');
    const confirmPassInput = document.getElementById('resetConfirmPassword');
    const errorSpan = document.getElementById('resetPasswordError');
    if (errorSpan) errorSpan.textContent = '';

    const token = tokenInput ? tokenInput.value : '';
    const newPassword = newPassInput ? newPassInput.value : '';
    const confirmPassword = confirmPassInput ? confirmPassInput.value : '';

    if (!token) {
        showToast('Reset token is missing. Please request a new reset link.', 'danger');
        showAuthPane('forgot');
        return;
    }

    if (newPassword.length < 8 || !/[A-Z]/.test(newPassword) || !/[a-z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
        if (errorSpan) errorSpan.textContent = 'Password must meet all complexity requirements.';
        return;
    }

    if (newPassword !== confirmPassword) {
        if (errorSpan) errorSpan.textContent = 'Passwords do not match.';
        return;
    }

    const submitBtn = document.getElementById('resetSubmitBtn');
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span>Saving new password...</span>';

    try {
        const res = await fetch(`${API_BASE}/auth/reset-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token, newPassword, confirmPassword })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to reset password');

        showToast('Password reset successfully! Please sign in with your new password.', 'success', 5000);

        state.activeResetToken = null;
        state.activeResetEmail = null;

        // Reset form & clear route
        document.getElementById('resetPasswordForm')?.reset();
        history.replaceState(null, '', window.location.pathname);
        showAuthPane('signin');

        // Autofill email in signin and focus password
        if (data.email) {
            const loginEmailInput = document.getElementById('loginEmail');
            if (loginEmailInput) loginEmailInput.value = data.email;
        }
        const passInput = document.getElementById('loginPassword');
        if (passInput) passInput.focus();
    } catch (err) {
        showToast(err.message, 'danger');
        if (errorSpan) errorSpan.textContent = err.message;
    } finally {
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i data-lucide="check-circle-2"></i><span>Save New Password & Sign In</span>';
        if (window.lucide) window.lucide.createIcons();
    }
}

function initPasswordToggle(inputId, toggleBtnId, iconId) {
    const input = document.getElementById(inputId);
    const btn = document.getElementById(toggleBtnId);
    const icon = document.getElementById(iconId);

    if (btn && input && icon) {
        btn.addEventListener('click', () => {
            const isPassword = input.type === 'password';
            input.type = isPassword ? 'text' : 'password';
            icon.setAttribute('data-lucide', isPassword ? 'eye-off' : 'eye');
            if (window.lucide) window.lucide.createIcons();
        });
    }
}

function setAuthAlert(elementId, message = '', type = 'error') {
    const el = document.getElementById(elementId);
    if (!el) return;
    if (!message) {
        el.className = 'auth-alert';
        el.textContent = '';
        return;
    }
    el.className = `auth-alert visible ${type}`;
    el.textContent = message;
}

async function loadAuthLibraries() {
    const sel = document.getElementById('regExistingLibrarySelect');
    if (!sel) return;
    try {
        const res = await fetch(`${API_BASE}/auth/libraries`);
        const data = await res.json();
        const libs = data.libraries || [];
        if (libs.length === 0) {
            sel.innerHTML = '<option value="">No registered libraries found</option>';
            return;
        }
        sel.innerHTML = libs.map(l => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('');
    } catch (err) {
        sel.innerHTML = '<option value="">Unable to load libraries</option>';
    }
}

async function handleLoginSubmit(e) {
    e.preventDefault();
    setAuthAlert('loginAlert', '');
    const libName = document.getElementById('loginLibraryName').value.trim();
    const email = document.getElementById('loginEmail').value.trim();
    const password = document.getElementById('loginPassword').value;
    const rememberMe = document.getElementById('loginRememberMe')?.checked || false;

    if (!email || !password) {
        setAuthAlert('loginAlert', 'Please provide both your email address and password.', 'error');
        showToast('Please provide both your email address and password.', 'warning');
        return;
    }

    const submitBtn = document.getElementById('loginSubmitBtn');
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span>Verifying credentials...</span>';

    try {
        const res = await fetch(`${API_BASE}/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                library_name: libName,
                email,
                password,
                rememberMe
            })
        });

        const data = await res.json();
        if (!res.ok) {
            throw new Error(data.error || 'Authentication failed. Please verify credentials.');
        }

        // Store session
        state.token = data.token;
        state.currentUser = data.user;

        if (rememberMe) {
            localStorage.setItem('hslibrary_token', data.token);
            localStorage.setItem('hslibrary_user', JSON.stringify(data.user));
            localStorage.setItem('hslibrary_remembered_email', email);
            sessionStorage.removeItem('hslibrary_token');
            sessionStorage.removeItem('hslibrary_user');
        } else {
            sessionStorage.setItem('hslibrary_token', data.token);
            sessionStorage.setItem('hslibrary_user', JSON.stringify(data.user));
            localStorage.removeItem('hslibrary_remembered_email');
            localStorage.removeItem('hslibrary_token');
            localStorage.removeItem('hslibrary_user');
        }

        enterDashboard();
        showToast(`Welcome back, ${data.user.name}! Connected to ${data.user.libraryName}.`, 'success');
    } catch (err) {
        setAuthAlert('loginAlert', err.message, 'error');
        showToast(err.message, 'danger');
    } finally {
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i data-lucide="log-in"></i><span>Sign In to Library</span>';
        if (window.lucide) window.lucide.createIcons();
    }
}

async function handleRegisterSubmit(e) {
    e.preventDefault();
    setAuthAlert('registerAlert', '');
    const role = document.getElementById('regRoleSelect')?.value || 'library_owner';
    const libName = document.getElementById('regLibraryName')?.value.trim() || '';
    const existingLibId = document.getElementById('regExistingLibrarySelect')?.value || '';
    const librarianName = document.getElementById('regLibrarianName').value.trim();
    const email = document.getElementById('regEmail').value.trim();
    const phone = document.getElementById('regPhone').value.trim();
    const studentId = document.getElementById('regStudentId')?.value.trim() || '';
    const department = document.getElementById('regDepartment')?.value.trim() || 'General';
    const password = document.getElementById('regPassword').value;
    const confirmPassword = document.getElementById('regConfirmPassword').value;

    if (role === 'library_owner' && (!libName || libName.length < 2)) {
        setAuthAlert('registerAlert', 'Library name must be at least 2 characters long.', 'error');
        return;
    }
    if (role !== 'library_owner' && !existingLibId) {
        setAuthAlert('registerAlert', 'Please select an existing registered library to join.', 'error');
        return;
    }
    if (!librarianName || librarianName.length < 2) {
        setAuthAlert('registerAlert', 'Full name is required (min. 2 characters).', 'error');
        return;
    }
    if (!email || !email.includes('@')) {
        setAuthAlert('registerAlert', 'Please provide a valid email address.', 'error');
        return;
    }
    if (!password || password.length < 8) {
        setAuthAlert('registerAlert', 'Password must be at least 8 characters long.', 'error');
        return;
    }
    if (password !== confirmPassword) {
        setAuthAlert('registerAlert', 'Password and confirmation password do not match.', 'error');
        return;
    }

    const submitBtn = document.getElementById('registerSubmitBtn');
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span>Creating account...</span>';

    try {
        const res = await fetch(`${API_BASE}/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                role,
                join_existing: role !== 'library_owner',
                library_name: role === 'library_owner' ? libName : undefined,
                existing_library_id: role !== 'library_owner' ? existingLibId : undefined,
                student_id: role === 'student' ? studentId : undefined,
                department: role === 'student' ? department : undefined,
                name: librarianName,
                email,
                phone,
                password,
                confirm_password: confirmPassword
            })
        });

        const data = await res.json();
        if (!res.ok) {
            throw new Error(data.error || 'Registration failed. Please check inputs.');
        }

        state.token = data.token;
        state.currentUser = data.user;
        localStorage.setItem('hslibrary_token', data.token);
        localStorage.setItem('hslibrary_user', JSON.stringify(data.user));

        enterDashboard();
        showToast(`Welcome, ${data.user.name}! Connected to ${data.user.libraryName}.`, 'success');
    } catch (err) {
        setAuthAlert('registerAlert', err.message, 'error');
        showToast(err.message, 'danger');
    } finally {
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i data-lucide="building-2"></i><span>Create Account</span>';
        if (window.lucide) window.lucide.createIcons();
    }
}

async function verifyCurrentSession() {
    try {
        const res = await fetchApi('/auth/me');
        if (!res.ok) return false;
        const data = await res.json();
        state.currentUser = {
            id: data.user.id,
            name: data.user.name,
            email: data.user.email,
            phone: data.user.phone,
            role: data.user.role,
            libraryId: data.user.library_id,
            libraryName: data.user.library_name
        };
        return true;
    } catch (err) {
        return false;
    }
}

function enterDashboard() {
    const authScreen = document.getElementById('authScreen');
    const appLayout = document.getElementById('appLayout');

    if (authScreen) authScreen.style.display = 'none';
    if (appLayout) appLayout.style.display = 'flex';

    updateUserDisplay();
    const role = applyRoleUI();
    const landingTab = role === 'student' ? 'student-portal' : (role === 'super_admin' ? 'superadmin' : 'dashboard');
    switchTab(landingTab);
    loadNotifications().catch(() => {});
    if (role !== 'student') {
        loadQualitySummary().catch(() => {});
        loadLibrarySettings().catch(() => {});
    }
    if (window.lucide) window.lucide.createIcons();
}

function showAuthScreen(tab = 'signin') {
    const authScreen = document.getElementById('authScreen');
    const appLayout = document.getElementById('appLayout');

    if (authScreen) authScreen.style.display = 'flex';
    if (appLayout) appLayout.style.display = 'none';

    showAuthPane(tab);
}

function handleLogout(showNotification = true) {
    if (state.token) {
        fetch(`${API_BASE}/auth/logout`, { method: 'POST' }).catch(() => {});
    }

    state.token = null;
    state.currentUser = null;
    localStorage.removeItem('hslibrary_token');
    localStorage.removeItem('hslibrary_user');
    sessionStorage.removeItem('hslibrary_token');
    sessionStorage.removeItem('hslibrary_user');

    const loginPass = document.getElementById('loginPassword');
    if (loginPass) loginPass.value = '';
    setAuthAlert('loginAlert', '');
    setAuthAlert('registerAlert', '');

    showAuthScreen('signin');
    if (showNotification) {
        showToast('You have signed out of your library portal.', 'info');
    }
}

function updateUserDisplay() {
    if (!state.currentUser) return;

    const libName = state.currentUser.libraryName || 'HS Library';
    const librarianName = state.currentUser.name || 'User';
    const email = state.currentUser.email || 'user@hslibrary.edu';
    const role = getNormalizedRole();
    const roleLabels = {
        super_admin: 'Super Admin',
        library_owner: 'Library Owner',
        librarian: 'Staff Librarian',
        student: 'Student Member'
    };
    const roleDisplay = roleLabels[role] || 'Librarian';

    // Header & Sidebar
    const headerLib = document.getElementById('headerLibraryName');
    const sidebarBadge = document.getElementById('sidebarLibraryBadge');
    const sidebarUser = document.getElementById('sidebarUserName');
    const sidebarRole = document.getElementById('sidebarUserRole');
    const avatarText = document.getElementById('userAvatarText');

    if (headerLib) headerLib.textContent = libName;
    if (sidebarBadge) sidebarBadge.textContent = libName;
    if (sidebarUser) sidebarUser.textContent = librarianName;
    if (sidebarRole) sidebarRole.textContent = roleDisplay;

    // Initials for avatar
    if (avatarText) {
        const parts = librarianName.split(' ');
        const initials = parts.length > 1
            ? `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase()
            : librarianName.slice(0, 2).toUpperCase();
        avatarText.textContent = initials;
    }

    // Settings Profile Display
    const settingLib = document.getElementById('settingDisplayLibName');
    const settingEmail = document.getElementById('settingDisplayLibrarianEmail');
    const settingRole = document.getElementById('settingDisplayLibrarianRole');
    if (settingLib) settingLib.textContent = libName;
    if (settingEmail) settingEmail.textContent = email;
    if (settingRole) settingRole.textContent = roleDisplay;

    // Welcome Banner Title
    const welcomeTitle = document.getElementById('welcomeTitle');
    const welcomeTag = document.getElementById('welcomeLibraryTag');
    if (welcomeTitle) welcomeTitle.textContent = `Welcome to ${libName}`;
    if (welcomeTag) welcomeTag.textContent = `${libName} • Circulation Portal`;
}

// =============================================================================
// 3. THEME & UTILITIES INITIALIZATION
// =============================================================================

function initTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    updateThemeIcon();

    const themeToggleBtn = document.getElementById('themeToggleBtn');
    if (themeToggleBtn) {
        themeToggleBtn.addEventListener('click', toggleTheme);
    }

    const lightRadio = document.getElementById('themeRadioLight');
    const darkRadio = document.getElementById('themeRadioDark');
    if (lightRadio && darkRadio) {
        if (state.theme === 'dark') darkRadio.checked = true;
        else lightRadio.checked = true;

        lightRadio.addEventListener('change', () => setTheme('light'));
        darkRadio.addEventListener('change', () => setTheme('dark'));
    }

    const loanDaysSelect = document.getElementById('settingLoanDays');
    if (loanDaysSelect) {
        loanDaysSelect.value = state.loanDays.toString();
        loanDaysSelect.addEventListener('change', (e) => {
            state.loanDays = parseInt(e.target.value, 10);
            localStorage.setItem('hslibrary_loan_days', state.loanDays);
            showToast(`Default checkout window updated to ${state.loanDays} days`, 'info');
        });
    }
}

function setTheme(theme) {
    state.theme = theme;
    localStorage.setItem('hslibrary_theme', theme);
    document.documentElement.setAttribute('data-theme', theme);
    updateThemeIcon();
}

function toggleTheme() {
    const nextTheme = state.theme === 'light' ? 'dark' : 'light';
    setTheme(nextTheme);
    const lightRadio = document.getElementById('themeRadioLight');
    const darkRadio = document.getElementById('themeRadioDark');
    if (lightRadio && darkRadio) {
        if (nextTheme === 'dark') darkRadio.checked = true;
        else lightRadio.checked = true;
    }
    showToast(`Switched to ${nextTheme} mode`, 'info', 2000);
}

function updateThemeIcon() {
    const icon = document.getElementById('themeIcon');
    if (icon) {
        icon.setAttribute('data-lucide', state.theme === 'dark' ? 'sun' : 'moon');
        if (window.lucide) window.lucide.createIcons();
    }
}

function initCurrentDate() {
    const dateEl = document.getElementById('dateText');
    if (dateEl) {
        const options = { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' };
        dateEl.textContent = new Date().toLocaleDateString('en-US', options);
    }
}

// =============================================================================
// 4. NAVIGATION & TABS
// =============================================================================

function initNavigation() {
    const navItems = document.querySelectorAll('.sidebar-nav .nav-item');
    navItems.forEach(btn => {
        btn.addEventListener('click', () => {
            const tabId = btn.getAttribute('data-tab');
            switchTab(tabId);
            closeMobileSidebar();
        });
    });

    const mobileToggle = document.getElementById('mobileMenuToggle');
    const closeBtn = document.getElementById('sidebarCloseBtn');
    const backdrop = document.getElementById('sidebarBackdrop');

    if (mobileToggle) mobileToggle.addEventListener('click', openMobileSidebar);
    if (closeBtn) closeBtn.addEventListener('click', closeMobileSidebar);
    if (backdrop) backdrop.addEventListener('click', closeMobileSidebar);

    const headerQuickBtn = document.getElementById('headerQuickIssueBtn');
    if (headerQuickBtn) {
        headerQuickBtn.addEventListener('click', () => switchTab('circulation'));
    }

    const dashAddBookBtn = document.getElementById('dashAddBookBtn');
    if (dashAddBookBtn) {
        dashAddBookBtn.addEventListener('click', () => openModal('addBookModal'));
    }
    const dashIssueBtn = document.getElementById('dashIssueBtn');
    if (dashIssueBtn) {
        dashIssueBtn.addEventListener('click', () => switchTab('circulation'));
    }
    const dashViewOverdueBtn = document.getElementById('dashViewOverdueBtn');
    if (dashViewOverdueBtn) {
        dashViewOverdueBtn.addEventListener('click', () => {
            switchTab('history');
            const statusFilter = document.getElementById('historyStatusFilter');
            if (statusFilter) {
                statusFilter.value = 'overdue';
                loadIssuesData();
            }
        });
    }

    const overdueCard = document.getElementById('overdueStatCard');
    if (overdueCard) {
        overdueCard.addEventListener('click', () => {
            switchTab('history');
            const statusFilter = document.getElementById('historyStatusFilter');
            if (statusFilter) {
                statusFilter.value = 'overdue';
                loadIssuesData();
            }
        });
        overdueCard.style.cursor = 'pointer';
    }

    const viewAllActivityBtn = document.getElementById('viewAllActivityBtn');
    if (viewAllActivityBtn) {
        viewAllActivityBtn.addEventListener('click', () => switchTab('history'));
    }

    // Audit Log Listeners
    const btnExportAudits = document.getElementById('btnExportAuditsCsv');
    if (btnExportAudits) btnExportAudits.addEventListener('click', exportAuditsToCsv);

    const btnRefreshAudits = document.getElementById('btnRefreshAudits');
    if (btnRefreshAudits) btnRefreshAudits.addEventListener('click', () => {
        loadAuditLogsData();
        loadAuditStats();
    });

    const qaAuditSearch = document.getElementById('qaAuditSearchInput');
    if (qaAuditSearch) qaAuditSearch.addEventListener('input', debounce(loadAuditLogsData, 250));

    const qaAuditAction = document.getElementById('qaAuditFilterAction');
    if (qaAuditAction) qaAuditAction.addEventListener('change', loadAuditLogsData);

    const qaAuditEntity = document.getElementById('qaAuditFilterEntity');
    if (qaAuditEntity) qaAuditEntity.addEventListener('change', loadAuditLogsData);

    const btnResetAudits = document.getElementById('btnResetAuditFilters');
    if (btnResetAudits) {
        btnResetAudits.addEventListener('click', () => {
            if (qaAuditSearch) qaAuditSearch.value = '';
            if (qaAuditAction) qaAuditAction.value = '';
            if (qaAuditEntity) qaAuditEntity.value = '';
            loadAuditLogsData();
        });
    }
}

function switchTab(tabId) {
    if (!tabId) return;
    if (!isTabAllowedForRole(tabId)) {
        tabId = getNormalizedRole() === 'student' ? 'student-portal' : 'dashboard';
    }
    state.currentTab = tabId;

    document.querySelectorAll('.sidebar-nav .nav-item').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-tab') === tabId);
    });

    document.querySelectorAll('.tab-pane').forEach(pane => {
        pane.classList.toggle('active', pane.id === `pane-${tabId}`);
    });

    const breadcrumb = document.getElementById('currentBreadcrumb');
    if (breadcrumb) {
        const titleMap = {
            dashboard: 'Dashboard',
            'student-portal': 'My Student Portal',
            superadmin: 'Super Admin Console',
            books: 'Books Catalog',
            students: 'Students & Members',
            circulation: 'Issue & Return Desk',
            reservations: 'Reservations Queue',
            fines: 'Fine Management',
            history: 'Transaction History',
            reports: 'Reports & Analytics',
            about: 'About System',
            settings: 'System Settings',
            bugs: 'Quality Assurance & Defect Tracker',
            fmea: 'FMEA & Risk Priority Number',
            audits: 'Audit Trail & Compliance Logs',
            users: 'Staff & User Directory'
        };
        breadcrumb.textContent = titleMap[tabId] || 'HS Library';
    }

    // Scoped Data Sync
    switch (tabId) {
        case 'dashboard':
            loadStatsData();
            break;
        case 'student-portal':
            loadStudentPortal();
            break;
        case 'superadmin':
            loadSuperAdminOverview();
            break;
        case 'books':
            loadBooksData();
            break;
        case 'students':
            loadStudentsData();
            break;
        case 'circulation':
            loadCirculationTerminal();
            break;
        case 'reservations':
            loadReservationsData();
            break;
        case 'fines':
            loadFinesData();
            break;
        case 'history':
            loadIssuesData();
            break;
        case 'reports':
            loadReportsData();
            break;
        case 'settings':
            checkSystemHealth();
            loadLibrarySettings();
            break;
        case 'bugs':
            loadQualitySummary();
            loadBugsData();
            loadErrorLogs();
            break;
        case 'fmea':
            loadFmeaData();
            break;
        case 'audits':
            loadAuditLogsData();
            loadAuditStats();
            break;
        case 'users':
            loadUsersData();
            break;
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function openMobileSidebar() {
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebarBackdrop');
    if (sidebar) sidebar.classList.add('open');
    if (backdrop) backdrop.classList.add('active');
}

function closeMobileSidebar() {
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebarBackdrop');
    if (sidebar) sidebar.classList.remove('open');
    if (backdrop) backdrop.classList.remove('active');
}

// =============================================================================
// 5. SCOPED DATA FETCHERS & HEALTH
// =============================================================================

async function checkSystemHealth() {
    try {
        const res = await fetch(`${API_BASE}/health`);
        if (!res.ok) throw new Error('Health check failed');
        const data = await res.json();
        state.dbInfo = data;

        const statusText = document.getElementById('dbStatusText');
        if (statusText) {
            statusText.textContent = data.database.isFallback
                ? `Active • Relational DB`
                : `MySQL • ${data.database.name}`;
        }

        const diagEngine = document.getElementById('diagEngine');
        const diagHost = document.getElementById('diagHost');
        const diagDbName = document.getElementById('diagDbName');
        const diagStatus = document.getElementById('diagStatus');
        const diagUptime = document.getElementById('diagUptime');
        const diagMessage = document.getElementById('diagMessage');

        if (diagEngine) diagEngine.textContent = data.database.engine === 'mysql' ? 'MySQL 8.0+ (InnoDB Multi-Tenant)' : 'Embedded SQLite Relational Store (Multi-Tenant)';
        if (diagHost) diagHost.textContent = `${data.database.host}:${data.database.port}`;
        if (diagDbName) diagDbName.textContent = `${data.database.name} (${data.database.totalLibraries || 1} Registered Libraries)`;
        if (diagStatus) {
            diagStatus.textContent = data.database.connected ? 'Operational' : 'Offline';
            diagStatus.className = data.database.connected ? 'diag-value badge badge-success' : 'diag-value badge badge-danger';
        }
        if (diagUptime) diagUptime.textContent = `${Math.floor(data.uptime)} seconds`;
        if (diagMessage) diagMessage.textContent = data.database.message;

        return data;
    } catch (err) {
        console.error('System health check error:', err);
        return null;
    }
}

// -----------------------------------------------------------------------------
// DASHBOARD STATS (Strictly Scoped)
// -----------------------------------------------------------------------------

async function loadStatsData() {
    if (!state.token) return;
    try {
        const res = await fetchApi('/stats');
        if (!res.ok) throw new Error('Failed to fetch stats');
        const data = await res.json();
        state.stats = data;

        document.getElementById('statTotalBooks').textContent = data.totalBooks.toLocaleString();
        document.getElementById('statAvailableBooks').textContent = data.availableBooks.toLocaleString();
        document.getElementById('statIssuedBooks').textContent = data.issuedBooks.toLocaleString();
        document.getElementById('statTotalStudents').textContent = data.totalStudents.toLocaleString();
        document.getElementById('statOverdueBooks').textContent = data.overdueBooks.toLocaleString();

        document.getElementById('statCategoriesSub').textContent = `Across ${data.categoryCounts.length} categories`;
        const availPct = data.totalBooks > 0 ? Math.round((data.availableBooks / data.totalBooks) * 100) : 0;
        document.getElementById('statAvailableSub').textContent = `${availPct}% available on shelf`;
        document.getElementById('statIssuedSub').textContent = `${data.activeBorrowers} active borrower(s)`;
        document.getElementById('statStudentsSub').textContent = `${data.totalStudents} enrolled student(s)`;
        document.getElementById('statOverdueSub').textContent = data.overdueBooks > 0 ? `${data.overdueBooks} volume(s) overdue` : 'Zero overdue loans';

        const navBooks = document.getElementById('navBooksCount');
        const navStudents = document.getElementById('navStudentsCount');
        if (navBooks) navBooks.textContent = data.totalBooks;
        if (navStudents) navStudents.textContent = data.totalStudents;

        renderCategoryBars(data.categoryCounts, data.totalBooks);
        renderUtilizationMeter(data.availableBooks, data.issuedBooks, data.totalBooks);
        renderRecentActivity(data.recentActivity);

        if (window.lucide) window.lucide.createIcons();
    } catch (err) {
        console.error('Error loading stats:', err);
    }
}

function renderCategoryBars(categories, totalBooks) {
    const container = document.getElementById('categoryBarsContainer');
    if (!container) return;

    if (!categories || categories.length === 0) {
        container.innerHTML = '<p class="text-secondary" style="font-size:0.85rem; padding:1rem 0;">No catalog categories recorded yet for your library.</p>';
        return;
    }

    const html = categories.slice(0, 5).map(cat => {
        const percent = totalBooks > 0 ? Math.round((cat.count / totalBooks) * 100) : 0;
        return `
            <div class="cat-bar-row">
                <div class="cat-bar-header">
                    <span class="cat-bar-name">${escapeHtml(cat.category)}</span>
                    <span class="cat-bar-count">${cat.count} titles (${percent}%)</span>
                </div>
                <div class="cat-bar-track">
                    <div class="cat-bar-fill" style="width: ${percent}%;"></div>
                </div>
            </div>
        `;
    }).join('');

    container.innerHTML = html;
}

function renderUtilizationMeter(available, issued, total) {
    const meterPercent = document.getElementById('meterPercent');
    const meterCircle = document.getElementById('meterCircle');
    const legendAvailable = document.getElementById('legendAvailable');
    const legendIssued = document.getElementById('legendIssued');

    const issuedPct = total > 0 ? Math.round((issued / total) * 100) : 0;

    if (meterPercent) meterPercent.textContent = `${issuedPct}%`;
    if (legendAvailable) legendAvailable.textContent = `${available} (${total > 0 ? Math.round((available / total) * 100) : 0}%)`;
    if (legendIssued) legendIssued.textContent = `${issued} (${issuedPct}%)`;

    if (meterCircle) {
        meterCircle.style.background = `conic-gradient(var(--primary) 0% ${issuedPct}%, var(--bg-muted) ${issuedPct}% 100%)`;
    }
}

function renderRecentActivity(activities) {
    const tbody = document.getElementById('recentActivityTbody');
    if (!tbody) return;

    if (!activities || activities.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="text-secondary" style="text-align:center; padding: 2rem;">No recent circulation transactions recorded in your library.</td></tr>`;
        return;
    }

    const html = activities.map(item => {
        let badgeHtml = '';
        let isReturnable = false;
        const isOverdue = !item.return_date && new Date(item.due_date) < new Date(new Date().toDateString());

        if (item.return_date) {
            badgeHtml = `<span class="badge badge-success"><i data-lucide="check"></i> Returned</span>`;
        } else if (isOverdue) {
            badgeHtml = `<span class="badge badge-danger"><i data-lucide="alert-circle"></i> Overdue</span>`;
            isReturnable = true;
        } else {
            badgeHtml = `<span class="badge badge-warning"><i data-lucide="clock"></i> Active Loan</span>`;
            isReturnable = true;
        }

        const actionBtn = isReturnable ? `
            <button class="btn btn-outline btn-xs" onclick="confirmReturnBook(${item.id}, '${escapeQuote(item.book_title)}')">
                <i data-lucide="corner-down-left"></i>
                <span>Return</span>
            </button>
        ` : `<span class="text-secondary" style="font-size:0.8rem;">Completed</span>`;

        return `
            <tr>
                <td><strong>#${item.id}</strong></td>
                <td><strong>${escapeHtml(item.book_title)}</strong></td>
                <td>${escapeHtml(item.student_name)} <span class="text-secondary" style="font-size:0.75rem;">(${escapeHtml(item.student_code)})</span></td>
                <td>${formatDate(item.issue_date)}</td>
                <td>${formatDate(item.due_date)}</td>
                <td>${badgeHtml}</td>
                <td>${actionBtn}</td>
            </tr>
        `;
    }).join('');

    tbody.innerHTML = html;
}

// -----------------------------------------------------------------------------
// BOOKS DISCOVERY & CATALOG MANAGEMENT (Strictly Scoped)
// -----------------------------------------------------------------------------

const STANDARD_BOOK_CATEGORIES = [
    'English Novels',
    'Hindi Novels',
    'English Storybooks',
    'Hindi Storybooks',
    "Children's Stories",
    'Moral Stories',
    'Fantasy & Adventure',
    'Mystery & Thriller',
    'Romance',
    'Classic Literature'
];

async function loadBooksData() {
    if (!state.token) return;
    try {
        const searchInput = document.getElementById('booksSearchInput');
        const languageFilter = document.getElementById('booksLanguageFilter');
        const categoryFilter = document.getElementById('booksCategoryFilter');
        const statusFilter = document.getElementById('booksStatusFilter');
        const sortFilter = document.getElementById('booksSortFilter');

        const params = new URLSearchParams();
        if (searchInput && searchInput.value.trim()) params.append('search', searchInput.value.trim());
        if (languageFilter && languageFilter.value !== 'All') params.append('language', languageFilter.value);
        if (categoryFilter && categoryFilter.value !== 'All') params.append('category', categoryFilter.value);
        if (statusFilter && statusFilter.value !== 'All') params.append('status', statusFilter.value);
        if (sortFilter) params.append('sort', sortFilter.value);

        const res = await fetchApi(`/books?${params.toString()}`);
        if (!res.ok) throw new Error('Failed to load books');
        const books = await res.json();
        state.books = books;

        // Render both views
        renderBooksGallery(books);
        renderBooksTable(books);
        updateBooksViewUI();
        populateCategoryFilter(books);
        updateActiveFilterChips();

        const countPill = document.getElementById('booksCountPill');
        if (countPill) countPill.textContent = `Showing ${books.length} book${books.length === 1 ? '' : 's'}`;

        if (window.lucide) window.lucide.createIcons();
    } catch (err) {
        console.error('Error loading books:', err);
    }
}

function updateBooksViewUI() {
    const galleryView = document.getElementById('booksGalleryView');
    const tableView = document.getElementById('booksTableView');
    const galleryBtn = document.getElementById('viewModeGalleryBtn');
    const tableBtn = document.getElementById('viewModeTableBtn');

    const mode = state.booksViewMode || 'gallery';

    if (galleryBtn) galleryBtn.classList.toggle('active', mode === 'gallery');
    if (tableBtn) tableBtn.classList.toggle('active', mode === 'table');

    if (mode === 'gallery') {
        if (galleryView) galleryView.classList.remove('hidden');
        if (tableView) tableView.classList.add('hidden');
    } else {
        if (galleryView) galleryView.classList.add('hidden');
        if (tableView) tableView.classList.remove('hidden');
    }

    if (window.lucide) window.lucide.createIcons();
}

function switchBooksView(mode) {
    state.booksViewMode = mode;
    localStorage.setItem('hslibrary_books_view', mode);
    updateBooksViewUI();
}

// Deterministic, elegant library volume fallback cover
function generateFallbackCover(title, author, language = 'English', category = '') {
    const isHindi = language === 'Hindi' || /[\u0900-\u097F]/.test(title);
    let hash = 0;
    const cleanTitle = title || 'Library Book';
    for (let i = 0; i < cleanTitle.length; i++) {
        hash = cleanTitle.charCodeAt(i) + ((hash << 5) - hash);
    }
        const palettes = [
            { bg: 'linear-gradient(145deg, #0F294A 0%, #091B33 100%)', accent: '#CCFBF1', text: '#FFFFFF', tag: 'HS NAVY' },
            { bg: 'linear-gradient(145deg, #0D9488 0%, #0F5E57 100%)', accent: '#E0F2FE', text: '#FFFFFF', tag: 'HS TEAL' },
            { bg: 'linear-gradient(145deg, #1E3A5F 0%, #0F172A 100%)', accent: '#BAE6FD', text: '#FFFFFF', tag: 'HS FOLIO' },
            { bg: 'linear-gradient(145deg, #334155 0%, #0F172A 100%)', accent: '#E2E8F0', text: '#FFFFFF', tag: 'HS ARCHIVE' }
        ];
    const theme = palettes[Math.abs(hash) % palettes.length];

    return `
        <div class="book-fallback-cover" style="background: ${theme.bg};">
            <div class="fallback-spine-line"></div>
            <div class="fallback-top-ornament">
                <i data-lucide="bookmark" style="width:12px;height:12px;"></i>
                <span>${escapeHtml(theme.tag)} • ${escapeHtml(isHindi ? 'हिंदी' : 'EDITION')}</span>
            </div>
            <div class="fallback-main-content">
                <i data-lucide="book" class="fallback-icon" style="color: ${theme.accent};"></i>
                <div class="fallback-title">${escapeHtml(cleanTitle)}</div>
                <div class="fallback-author">${escapeHtml(author || 'HS Library')}</div>
            </div>
            <div class="fallback-bottom-tag" style="color: ${theme.accent};">
                ${escapeHtml(category || 'Catalog Volume')}
            </div>
        </div>
    `;
}

window.handleCoverError = function(imgEl, title, author, language, category) {
    if (!imgEl || !imgEl.parentElement) return;
    const parent = imgEl.parentElement;
    imgEl.onerror = null;
    parent.innerHTML = generateFallbackCover(title, author, language, category);
    if (window.lucide) window.lucide.createIcons();
};

function renderBooksGallery(books) {
    const grid = document.getElementById('booksGrid');
    const emptyState = document.getElementById('booksEmptyState');
    if (!grid) return;

    if (!books || books.length === 0) {
        grid.innerHTML = '';
        if (emptyState) emptyState.classList.remove('hidden');
        return;
    }

    if (emptyState) emptyState.classList.add('hidden');

    const isStaff = getNormalizedRole() !== 'student';
    const html = books.map(book => {
        const availCopies = book.available_copies !== undefined ? Number(book.available_copies) : (book.status === 'available' ? 1 : 0);
        const totalCopies = book.total_copies !== undefined ? Number(book.total_copies) : 1;
        const isAvailable = book.status === 'available' || availCopies > 0;
        const isHindi = book.language === 'Hindi';
        const langBadge = isHindi
            ? `<span class="badge badge-lang-hindi" title="Hindi Literature"><i data-lucide="languages"></i> हिंदी</span>`
            : `<span class="badge badge-lang-english" title="English Volume"><i data-lucide="globe"></i> English</span>`;

        const statusBadge = isAvailable
            ? `<span class="badge badge-success"><i data-lucide="check-circle-2"></i> ${availCopies}/${totalCopies} Avail</span>`
            : `<span class="badge badge-warning" title="Borrowed by ${escapeHtml(book.borrower_name || 'Student')}"><i data-lucide="user"></i> Issued</span>`;

        let staffActionBtn = '';
        if (isStaff) {
            staffActionBtn = isAvailable
                ? `<button class="btn btn-primary" title="Issue volume to student" onclick="quickIssueFromCatalog(${book.id})"><i data-lucide="arrow-right-left"></i><span>Issue</span></button>`
                : (book.active_issue_id ? `<button class="btn btn-outline" title="Return volume to shelf" onclick="confirmReturnBook(${book.active_issue_id}, '${escapeQuote(book.title)}')"><i data-lucide="corner-down-left"></i><span>Return</span></button>` : '');
        } else {
            staffActionBtn = `<button class="btn btn-outline" title="Reserve this book" onclick="quickReserveBook(${book.id})"><i data-lucide="bookmark-plus"></i><span>Reserve</span></button>`;
        }

        const coverHtml = book.cover_image
            ? `<img src="${escapeHtml(book.cover_image)}" alt="${escapeHtml(book.title)}" class="book-cover-img" loading="lazy" onerror="handleCoverError(this, '${escapeQuote(book.title)}', '${escapeQuote(book.author)}', '${escapeQuote(book.language || 'English')}', '${escapeQuote(book.category || '')}')">`
            : generateFallbackCover(book.title, book.author, book.language, book.category);

        return `
            <div class="book-card" data-book-id="${book.id}">
                <div class="book-cover-container" onclick="openBookDetailsModal(${book.id})">
                    <div class="book-floating-badges">
                        ${langBadge}
                        ${statusBadge}
                    </div>
                    ${coverHtml}
                    <div class="book-cover-overlay">
                        <button class="btn btn-white btn-xs" onclick="event.stopPropagation(); openBookDetailsModal(${book.id})">
                            <i data-lucide="eye"></i>
                            <span>View Details</span>
                        </button>
                    </div>
                </div>

                <div class="book-card-body">
                    <div class="book-card-header">
                        <span class="book-card-cat" title="${escapeHtml(book.category)}">${escapeHtml(book.category)}</span>
                        <span class="book-card-year">${book.publication_year || ''}</span>
                    </div>
                    <h4 class="book-card-title" title="${escapeHtml(book.title)}" onclick="openBookDetailsModal(${book.id})">${escapeHtml(book.title)}</h4>
                    <p class="book-card-author" title="${escapeHtml(book.author)}">by ${escapeHtml(book.author)}</p>
                    <div class="book-card-shelf">
                        <i data-lucide="map-pin"></i>
                        <span>${escapeHtml(book.shelf || 'Stack A-1')}${book.rack ? ` &bull; ${escapeHtml(book.rack)}` : ''}</span>
                    </div>
                </div>

                <div class="book-card-footer">
                    <button class="btn btn-outline" title="View complete volume details" onclick="openBookDetailsModal(${book.id})">
                        <i data-lucide="book-open"></i>
                        <span>Details</span>
                    </button>
                    ${staffActionBtn}
                    ${isStaff ? `
                    <button class="btn btn-outline btn-icon-only" title="Edit Metadata" onclick="openEditBookModal(${book.id})">
                        <i data-lucide="edit-3"></i>
                    </button>
                    <button class="btn btn-outline btn-icon-only" title="Delete from Catalog" onclick="confirmDeleteBook(${book.id}, '${escapeQuote(book.title)}')">
                        <i data-lucide="trash-2"></i>
                    </button>` : ''}
                </div>
            </div>
        `;
    }).join('');

    grid.innerHTML = html;
}

function renderBooksTable(books) {
    const tbody = document.getElementById('booksTbody');
    const emptyState = document.getElementById('booksEmptyState');
    if (!tbody) return;

    if (!books || books.length === 0) {
        tbody.innerHTML = '';
        if (emptyState) emptyState.classList.remove('hidden');
        return;
    }

    if (emptyState) emptyState.classList.add('hidden');

    const isStaffTable = getNormalizedRole() !== 'student';
    const html = books.map(book => {
        const availCopies = book.available_copies !== undefined ? Number(book.available_copies) : (book.status === 'available' ? 1 : 0);
        const totalCopies = book.total_copies !== undefined ? Number(book.total_copies) : 1;
        const isAvailable = book.status === 'available' || availCopies > 0;
        const isHindi = book.language === 'Hindi';
        const langBadge = isHindi
            ? `<span class="badge badge-lang-hindi"><i data-lucide="languages"></i> हिंदी</span>`
            : `<span class="badge badge-lang-english"><i data-lucide="globe"></i> English</span>`;

        const statusBadge = isAvailable
            ? `<span class="badge badge-success"><i data-lucide="check-circle-2"></i> ${availCopies}/${totalCopies} Available</span>`
            : `<span class="badge badge-warning" title="Borrowed by ${escapeHtml(book.borrower_name || 'Student')}"><i data-lucide="user"></i> Issued</span>`;

        const returnOrIssueAction = !isStaffTable
            ? `<button class="action-icon-btn" title="Reserve Book" onclick="quickReserveBook(${book.id})"><i data-lucide="bookmark-plus"></i></button>`
            : (isAvailable
                ? `<button class="action-icon-btn" title="Quick Issue" onclick="quickIssueFromCatalog(${book.id})"><i data-lucide="arrow-right-left"></i></button>`
                : (book.active_issue_id ? `<button class="action-icon-btn" title="Return Book" onclick="confirmReturnBook(${book.active_issue_id}, '${escapeQuote(book.title)}')"><i data-lucide="corner-down-left"></i></button>` : ''));

        const coverThumb = book.cover_image
            ? `<img src="${escapeHtml(book.cover_image)}" alt="" class="table-book-cover" onerror="this.outerHTML='<div class=\\'table-fallback-cover\\'><i data-lucide=\\'book\\'></i></div>'; if(window.lucide)window.lucide.createIcons();">`
            : `<div class="table-fallback-cover"><i data-lucide="book"></i></div>`;

        return `
            <tr>
                <td>${coverThumb}</td>
                <td><span class="badge badge-neutral">#${book.id}</span></td>
                <td>
                    <div style="display:flex; flex-direction:column; cursor:pointer;" onclick="openBookDetailsModal(${book.id})">
                        <strong style="color:var(--text-primary);">${escapeHtml(book.title)}</strong>
                        <span class="text-secondary" style="font-size:0.75rem;">ISBN: ${escapeHtml(book.isbn || 'N/A')}</span>
                    </div>
                </td>
                <td>${escapeHtml(book.author)}</td>
                <td>${langBadge}</td>
                <td><span class="badge badge-primary">${escapeHtml(book.category)}</span></td>
                <td><span class="badge badge-neutral">${escapeHtml(book.shelf || 'Stack A-1')}</span></td>
                <td>${book.publication_year || '—'}</td>
                <td>${statusBadge}</td>
                <td>
                    <div class="action-buttons">
                        <button class="action-icon-btn" title="View Book Details" onclick="openBookDetailsModal(${book.id})"><i data-lucide="book-open"></i></button>
                        ${returnOrIssueAction}
                        ${isStaffTable ? `
                        <button class="action-icon-btn" title="Edit Metadata" onclick="openEditBookModal(${book.id})"><i data-lucide="edit-3"></i></button>
                        <button class="action-icon-btn delete-btn" title="Delete from Catalog" onclick="confirmDeleteBook(${book.id}, '${escapeQuote(book.title)}')"><i data-lucide="trash-2"></i></button>` : ''}
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    tbody.innerHTML = html;
}

function updateActiveFilterChips() {
    const chipsContainer = document.getElementById('activeFilterChips');
    if (!chipsContainer) return;

    const searchInput = document.getElementById('booksSearchInput');
    const langFilter = document.getElementById('booksLanguageFilter');
    const catFilter = document.getElementById('booksCategoryFilter');
    const statusFilter = document.getElementById('booksStatusFilter');

    const chips = [];

    if (searchInput && searchInput.value.trim()) {
        chips.push({
            label: `Search: "${searchInput.value.trim()}"`,
            clear: () => { searchInput.value = ''; loadBooksData(); }
        });
    }

    if (langFilter && langFilter.value !== 'All') {
        chips.push({
            label: `Language: ${langFilter.value}`,
            clear: () => { langFilter.value = 'All'; loadBooksData(); }
        });
    }

    if (catFilter && catFilter.value !== 'All') {
        chips.push({
            label: `Category: ${catFilter.value}`,
            clear: () => { catFilter.value = 'All'; loadBooksData(); }
        });
    }

    if (statusFilter && statusFilter.value !== 'All') {
        chips.push({
            label: `Status: ${statusFilter.value === 'available' ? 'Available Only' : 'Issued Only'}`,
            clear: () => { statusFilter.value = 'All'; loadBooksData(); }
        });
    }

    if (chips.length === 0) {
        chipsContainer.innerHTML = '';
        return;
    }

    chipsContainer.innerHTML = chips.map((chip, idx) => `
        <span class="filter-chip">
            <strong>${escapeHtml(chip.label)}</strong>
            <button class="filter-chip-remove" onclick="window.__clearChip(${idx})" title="Remove filter" aria-label="Remove filter">
                <i data-lucide="x"></i>
            </button>
        </span>
    `).join('');

    window.__activeChips = chips;
    if (window.lucide) window.lucide.createIcons();
}

window.__clearChip = function(idx) {
    if (window.__activeChips && window.__activeChips[idx]) {
        window.__activeChips[idx].clear();
    }
};

function populateCategoryFilter(books) {
    const filterSelect = document.getElementById('booksCategoryFilter');
    if (!filterSelect) return;

    const currentVal = filterSelect.value;
    const categories = new Set(STANDARD_BOOK_CATEGORIES);
    state.books.forEach(b => {
        if (b.category) categories.add(b.category);
    });

    filterSelect.innerHTML = '<option value="All">All Categories</option>';
    Array.from(categories).forEach(cat => {
        const opt = document.createElement('option');
        opt.value = cat;
        opt.textContent = cat;
        if (cat === currentVal) opt.selected = true;
        filterSelect.appendChild(opt);
    });
}

window.openBookDetailsModal = async function(bookId) {
    let book = state.books.find(b => b.id === bookId);

    try {
        const res = await fetchApi(`/books/${bookId}`);
        if (res.ok) {
            book = await res.json();
        }
    } catch (err) {
        console.warn('Could not fetch book details from API, using state cache:', err);
    }

    if (!book) return;

    // Populate Fields
    state.activeDetailBookId = book.id;
    document.getElementById('detailBookTitle').textContent = book.title;
    document.getElementById('detailBookAuthor').textContent = `by ${book.author}`;
    document.getElementById('detailBookCategory').textContent = book.category;
    document.getElementById('detailBookLanguage').textContent = book.language || 'English';
    document.getElementById('detailBookIsbn').textContent = book.isbn || 'Not registered';
    const publisherEl = document.getElementById('detailBookPublisher');
    if (publisherEl) publisherEl.textContent = book.publisher || '—';
    document.getElementById('detailBookShelf').textContent = `${book.shelf || 'Stack A-1'}${book.rack ? ` (${book.rack})` : ''}`;
    document.getElementById('detailBookYear').textContent = book.publication_year || '—';
    const availCopies = book.available_copies !== undefined ? Number(book.available_copies) : (book.status === 'available' ? 1 : 0);
    const totalCopies = book.total_copies !== undefined ? Number(book.total_copies) : 1;
    const copiesEl = document.getElementById('detailBookCopies');
    if (copiesEl) copiesEl.textContent = `${availCopies} available of ${totalCopies}`;
    renderBookBarcodeSvg(book.barcode_code || `HSL-B${String(book.id).padStart(4, '0')}`);
    loadBookReviews(book.id);

    const isAvailable = book.status === 'available' || availCopies > 0;
    const statusEl = document.getElementById('detailBookStatus');
    if (statusEl) {
        statusEl.innerHTML = isAvailable
            ? `<span class="badge badge-success"><i data-lucide="check-circle-2"></i> Available on Shelf</span>`
            : `<span class="badge badge-warning"><i data-lucide="clock"></i> Currently Issued</span>`;
    }

    // Cover
    const coverContainer = document.getElementById('bookDetailsCover');
    if (coverContainer) {
        if (book.cover_image) {
            coverContainer.innerHTML = `<img src="${escapeHtml(book.cover_image)}" alt="${escapeHtml(book.title)}" onerror="handleCoverError(this, '${escapeQuote(book.title)}', '${escapeQuote(book.author)}', '${escapeQuote(book.language || 'English')}', '${escapeQuote(book.category || '')}')">`;
        } else {
            coverContainer.innerHTML = generateFallbackCover(book.title, book.author, book.language, book.category);
        }
    }

    // Badges
    const badgesContainer = document.getElementById('bookDetailsBadges');
    if (badgesContainer) {
        const isHindi = book.language === 'Hindi';
        const langBadge = isHindi
            ? `<span class="badge badge-lang-hindi"><i data-lucide="languages"></i> हिंदी Edition</span>`
            : `<span class="badge badge-lang-english"><i data-lucide="globe"></i> English Edition</span>`;
        badgesContainer.innerHTML = `${langBadge} <span class="badge badge-neutral">ID #${book.id}</span>`;
    }

    // Description / Synopsis
    const descEl = document.getElementById('detailBookDescription');
    if (descEl) {
        descEl.textContent = book.description && book.description.trim()
            ? book.description
            : 'No extended synopsis or volume overview is recorded in the catalog for this book.';
    }

    // Active Loan Info
    const loanCard = document.getElementById('detailLoanInfoCard');
    const loanBody = document.getElementById('detailLoanInfoBody');
    if (loanCard && loanBody) {
        if (!isAvailable && (book.activeLoan || book.borrower_name)) {
            loanCard.classList.remove('hidden');
            const borrowerName = book.activeLoan ? book.activeLoan.student_name : book.borrower_name;
            const borrowerCode = book.activeLoan ? book.activeLoan.student_code : (book.student_code || '');
            const dueDate = book.activeLoan ? formatDate(book.activeLoan.due_date) : '';
            const issueDate = book.activeLoan ? formatDate(book.activeLoan.issue_date) : '';
            const isOverdue = book.activeLoan?.is_overdue;

            loanBody.innerHTML = `
                <div><strong>Borrower:</strong> ${escapeHtml(borrowerName)} (${escapeHtml(borrowerCode)})</div>
                ${issueDate ? `<div><strong>Checked out:</strong> ${issueDate}</div>` : ''}
                ${dueDate ? `<div><strong>Due Date:</strong> ${dueDate} ${isOverdue ? '<span class="badge badge-danger">OVERDUE</span>' : ''}</div>` : ''}
            `;
        } else {
            loanCard.classList.add('hidden');
        }
    }

    // Action buttons in modal footer
    const editBtn = document.getElementById('detailEditBookBtn');
    if (editBtn) {
        editBtn.onclick = () => {
            closeModal('bookDetailsModal');
            openEditBookModal(book.id);
        };
    }

    const reserveBtn = document.getElementById('detailReserveBookBtn');
    if (reserveBtn) {
        reserveBtn.onclick = async () => {
            closeModal('bookDetailsModal');
            await quickReserveBook(book.id);
        };
    }

    const issueBtn = document.getElementById('detailIssueBookBtn');
    if (issueBtn) {
        if (isAvailable) {
            issueBtn.innerHTML = '<i data-lucide="arrow-right-left"></i><span>Issue This Book</span>';
            issueBtn.className = 'btn btn-primary';
            issueBtn.disabled = false;
            issueBtn.onclick = () => {
                closeModal('bookDetailsModal');
                quickIssueFromCatalog(book.id);
            };
        } else {
            const activeIssueId = book.activeLoan?.id || book.active_issue_id;
            if (activeIssueId) {
                issueBtn.innerHTML = '<i data-lucide="corner-down-left"></i><span>Return This Book</span>';
                issueBtn.className = 'btn btn-outline';
                issueBtn.disabled = false;
                issueBtn.onclick = () => {
                    closeModal('bookDetailsModal');
                    confirmReturnBook(activeIssueId, book.title);
                };
            } else {
                issueBtn.innerHTML = '<i data-lucide="clock"></i><span>Currently Issued</span>';
                issueBtn.className = 'btn btn-outline';
                issueBtn.disabled = true;
            }
        }
    }

    openModal('bookDetailsModal');
    if (window.lucide) window.lucide.createIcons();
};

// -----------------------------------------------------------------------------
// STUDENTS DIRECTORY (Strictly Scoped)
// -----------------------------------------------------------------------------

async function loadStudentsData() {
    if (!state.token) return;
    try {
        const searchInput = document.getElementById('studentsSearchInput');
        const sortFilter = document.getElementById('studentsSortFilter');

        const params = new URLSearchParams();
        if (searchInput && searchInput.value.trim()) params.append('search', searchInput.value.trim());
        if (sortFilter) params.append('sort', sortFilter.value);

        const res = await fetchApi(`/students?${params.toString()}`);
        if (!res.ok) throw new Error('Failed to load students');
        const students = await res.json();
        state.students = students;

        renderStudentsTable(students);

        const countPill = document.getElementById('studentsCountPill');
        if (countPill) countPill.textContent = `Showing ${students.length} student${students.length === 1 ? '' : 's'}`;

        if (window.lucide) window.lucide.createIcons();
    } catch (err) {
        console.error('Error loading students:', err);
    }
}

function renderStudentsTable(students) {
    const tbody = document.getElementById('studentsTbody');
    const emptyState = document.getElementById('studentsEmptyState');
    if (!tbody) return;

    if (!students || students.length === 0) {
        tbody.innerHTML = '';
        if (emptyState) emptyState.classList.remove('hidden');
        return;
    }

    if (emptyState) emptyState.classList.add('hidden');

    const html = students.map(s => {
        const activeBorrowsBadge = s.active_borrowed_count > 0
            ? `<span class="badge badge-warning">${s.active_borrowed_count} active loan(s)</span>`
            : `<span class="badge badge-neutral">0 active</span>`;
        const isInactive = (s.membership_status || 'active') === 'inactive';
        const statusTag = isInactive
            ? `<span class="badge badge-danger" style="font-size:0.7rem;">Inactive</span>`
            : `<span class="badge badge-success" style="font-size:0.7rem;">Active</span>`;

        return `
            <tr>
                <td><span class="badge badge-primary">${escapeHtml(s.student_id)}</span></td>
                <td>
                    <div style="display:flex; flex-direction:column; gap:2px;">
                        <div class="flex-align-gap"><strong>${escapeHtml(s.name)}</strong> ${statusTag}</div>
                        <span class="text-secondary" style="font-size:0.75rem;">Registered: ${formatDate(s.created_at)}</span>
                    </div>
                </td>
                <td>${escapeHtml(s.department || 'General')}</td>
                <td>${escapeHtml(s.email || '—')}</td>
                <td>${escapeHtml(s.phone || '—')}</td>
                <td>${activeBorrowsBadge}</td>
                <td><span class="badge badge-neutral">${s.total_borrowed_count || 0} total</span></td>
                <td>
                    <div class="action-buttons">
                        <button class="action-icon-btn" title="View Borrowing History" onclick="viewStudentHistory(${s.id})"><i data-lucide="history"></i></button>
                        <button class="action-icon-btn" title="Edit Student" onclick="openEditStudentModal(${s.id})"><i data-lucide="edit-3"></i></button>
                        <button class="action-icon-btn" title="${isInactive ? 'Activate' : 'Deactivate'} Member" onclick="toggleStudentStatus(${s.id}, '${isInactive ? 'active' : 'inactive'}')"><i data-lucide="${isInactive ? 'user-check' : 'user-minus'}"></i></button>
                        <button class="action-icon-btn delete-btn" title="Delete Student" onclick="confirmDeleteStudent(${s.id}, '${escapeQuote(s.name)}')"><i data-lucide="trash-2"></i></button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    tbody.innerHTML = html;
}

// -----------------------------------------------------------------------------
// CIRCULATION DESK (Strictly Scoped)
// -----------------------------------------------------------------------------

async function loadCirculationTerminal() {
    if (!state.token) return;
    await Promise.all([
        loadBooksData(),
        loadStudentsData(),
        loadActiveLoans()
    ]);

    const studentSelect = document.getElementById('issueStudentSelect');
    if (studentSelect) {
        studentSelect.innerHTML = '<option value="">-- Choose Borrower --</option>';
        state.students.forEach(s => {
            const opt = document.createElement('option');
            opt.value = s.id;
            opt.textContent = `${s.name} (${s.student_id}) — ${s.active_borrowed_count} active`;
            studentSelect.appendChild(opt);
        });
    }

    const bookSelect = document.getElementById('issueBookSelect');
    if (bookSelect) {
        bookSelect.innerHTML = '<option value="">-- Choose Volume from Shelf --</option>';
        const availableBooks = state.books.filter(b => b.status === 'available');
        availableBooks.forEach(b => {
            const opt = document.createElement('option');
            opt.value = b.id;
            opt.textContent = `[#${b.id}] ${b.title} — ${b.author} (${b.category})`;
            bookSelect.appendChild(opt);
        });
    }

    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    const dueDate = new Date(today.getTime() + state.loanDays * 86400000);
    const dueStr = dueDate.toISOString().split('T')[0];

    const issueDateInput = document.getElementById('issueDateInput');
    const dueDateInput = document.getElementById('issueDueDateInput');
    if (issueDateInput && !issueDateInput.value) issueDateInput.value = todayStr;
    if (dueDateInput && !dueDateInput.value) dueDateInput.value = dueStr;
}

async function loadActiveLoans() {
    if (!state.token) return;
    try {
        const searchInput = document.getElementById('activeLoansSearch');
        const query = searchInput ? searchInput.value.trim() : '';

        const params = new URLSearchParams({ status: 'issued' });
        if (query) params.append('search', query);

        const res = await fetchApi(`/issues?${params.toString()}`);
        if (!res.ok) throw new Error('Failed to load active loans');
        const loans = await res.json();

        renderActiveLoansTable(loans);
    } catch (err) {
        console.error('Error loading active loans:', err);
    }
}

function renderActiveLoansTable(loans) {
    const tbody = document.getElementById('activeLoansTbody');
    const emptyState = document.getElementById('activeLoansEmptyState');
    if (!tbody) return;

    if (!loans || loans.length === 0) {
        tbody.innerHTML = '';
        if (emptyState) emptyState.classList.remove('hidden');
        return;
    }

    if (emptyState) emptyState.classList.add('hidden');

    const html = loans.map(item => {
        const isOverdue = item.is_overdue || (new Date(item.due_date) < new Date(new Date().toDateString()));
        const statusBadge = isOverdue
            ? `<span class="badge badge-danger"><i data-lucide="alert-circle"></i> Overdue</span>`
            : `<span class="badge badge-warning"><i data-lucide="clock"></i> Active Loan</span>`;

        return `
            <tr>
                <td><strong>#${item.id}</strong></td>
                <td>
                    <div style="display:flex; flex-direction:column;">
                        <strong>${escapeHtml(item.book_title)}</strong>
                        <span class="text-secondary" style="font-size:0.75rem;">${escapeHtml(item.book_category)}</span>
                    </div>
                </td>
                <td>
                    <div style="display:flex; flex-direction:column;">
                        <span>${escapeHtml(item.student_name)}</span>
                        <span class="text-secondary" style="font-size:0.72rem;">${escapeHtml(item.student_code)}</span>
                    </div>
                </td>
                <td>${formatDate(item.due_date)}</td>
                <td>${statusBadge}</td>
                <td>
                    <div class="flex-align-gap">
                        <button class="btn btn-outline btn-xs" onclick="renewLoan(${item.id})" title="Extend due date">
                            <i data-lucide="calendar-plus"></i>
                            <span>Renew</span>
                        </button>
                        <button class="btn btn-outline btn-xs" onclick="confirmReturnBook(${item.id}, '${escapeQuote(item.book_title)}')">
                            <i data-lucide="corner-down-left"></i>
                            <span>Return</span>
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    tbody.innerHTML = html;
    if (window.lucide) window.lucide.createIcons();
}

// -----------------------------------------------------------------------------
// TRANSACTION HISTORY & AUDIT (Strictly Scoped)
// -----------------------------------------------------------------------------

async function loadIssuesData() {
    if (!state.token) return;
    try {
        const searchInput = document.getElementById('historySearchInput');
        const statusFilter = document.getElementById('historyStatusFilter');

        const params = new URLSearchParams();
        if (statusFilter && statusFilter.value !== 'all') params.append('status', statusFilter.value);
        if (searchInput && searchInput.value.trim()) params.append('search', searchInput.value.trim());

        const res = await fetchApi(`/issues?${params.toString()}`);
        if (!res.ok) throw new Error('Failed to load transaction history');
        const issues = await res.json();
        state.issues = issues;

        renderHistoryTable(issues);

        const total = issues.length;
        const active = issues.filter(i => !i.return_date).length;
        const returned = issues.filter(i => i.return_date).length;
        const overdue = issues.filter(i => !i.return_date && new Date(i.due_date) < new Date(new Date().toDateString())).length;

        document.getElementById('histTotalCount').textContent = total;
        document.getElementById('histActiveCount').textContent = active;
        document.getElementById('histReturnedCount').textContent = returned;
        document.getElementById('histOverdueCount').textContent = overdue;

        if (window.lucide) window.lucide.createIcons();
    } catch (err) {
        console.error('Error loading issues data:', err);
    }
}

function renderHistoryTable(issues) {
    const tbody = document.getElementById('historyTbody');
    const emptyState = document.getElementById('historyEmptyState');
    if (!tbody) return;

    if (!issues || issues.length === 0) {
        tbody.innerHTML = '';
        if (emptyState) emptyState.classList.remove('hidden');
        return;
    }

    if (emptyState) emptyState.classList.add('hidden');

    const html = issues.map(item => {
        let statusBadge = '';
        const isOverdue = !item.return_date && new Date(item.due_date) < new Date(new Date().toDateString());

        if (item.return_date) {
            statusBadge = `<span class="badge badge-success"><i data-lucide="check"></i> Returned</span>`;
        } else if (isOverdue) {
            statusBadge = `<span class="badge badge-danger"><i data-lucide="alert-triangle"></i> Overdue</span>`;
        } else {
            statusBadge = `<span class="badge badge-warning"><i data-lucide="clock"></i> Active Loan</span>`;
        }

        const actionBtn = !item.return_date ? `
            <button class="btn btn-outline btn-xs" onclick="confirmReturnBook(${item.id}, '${escapeQuote(item.book_title)}')">
                <i data-lucide="corner-down-left"></i>
                <span>Return</span>
            </button>
        ` : `<span class="text-secondary" style="font-size:0.75rem;">Archived</span>`;

        return `
            <tr>
                <td><strong>#${item.id}</strong></td>
                <td>
                    <div style="display:flex; flex-direction:column;">
                        <strong>${escapeHtml(item.book_title)}</strong>
                        <span class="text-secondary" style="font-size:0.75rem;">by ${escapeHtml(item.book_author)}</span>
                    </div>
                </td>
                <td>
                    <div style="display:flex; flex-direction:column;">
                        <span>${escapeHtml(item.student_name)}</span>
                        <span class="text-secondary" style="font-size:0.75rem;">ID: ${escapeHtml(item.student_code)}</span>
                    </div>
                </td>
                <td>${formatDate(item.issue_date)}</td>
                <td>${formatDate(item.due_date)}</td>
                <td>${item.return_date ? formatDate(item.return_date) : '<span class="badge badge-warning">Active</span>'}</td>
                <td>${statusBadge}</td>
                <td><span class="text-secondary" style="font-size:0.8rem;">${escapeHtml(item.remarks || '—')}</span></td>
                <td>${actionBtn}</td>
            </tr>
        `;
    }).join('');

    tbody.innerHTML = html;
}

// -----------------------------------------------------------------------------
// REPORTS & ANALYTICS (Strictly Scoped)
// -----------------------------------------------------------------------------

async function loadReportsData() {
    if (!state.token) return;
    try {
        const res = await fetchApi('/reports');
        if (!res.ok) throw new Error('Failed to load reports');
        const data = await res.json();
        state.reports = data;

        const totalBooks = state.stats?.totalBooks || 0;
        const totalTransactions = state.stats?.totalTransactions || 0;
        const turnover = totalBooks > 0 ? (totalTransactions / totalBooks).toFixed(2) : '0.00';
        document.getElementById('kpiTurnover').textContent = `${turnover}x`;

        const compliance = data.compliance;
        const onTimePct = compliance.totalReturned > 0
            ? Math.round((compliance.onTime / compliance.totalReturned) * 100)
            : 100;
        document.getElementById('kpiCompliance').textContent = `${onTimePct}%`;

        const totalStudents = state.stats?.totalStudents || 1;
        const activeBorrowers = state.stats?.activeBorrowers || 0;
        const borrowerRatio = Math.round((activeBorrowers / totalStudents) * 100);
        document.getElementById('kpiBorrowerRatio').textContent = `${borrowerRatio}%`;

        renderTopBooksTable(data.mostBorrowed);
        renderTopStudentsTable(data.mostActiveStudents);
        renderCategoryBreakdownTable(data.categoryBreakdown, totalBooks);

        if (window.lucide) window.lucide.createIcons();
    } catch (err) {
        console.error('Error loading reports:', err);
    }
}

function renderTopBooksTable(books) {
    const tbody = document.getElementById('topBooksTbody');
    if (!tbody) return;

    if (!books || books.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-secondary" style="text-align:center; padding:1.5rem;">No historical loans recorded yet in your library.</td></tr>';
        return;
    }

    const html = books.map((b, i) => `
        <tr>
            <td><strong>#${i + 1}</strong></td>
            <td><strong>${escapeHtml(b.title)}</strong> <span class="text-secondary" style="font-size:0.75rem;">by ${escapeHtml(b.author)}</span></td>
            <td><span class="badge badge-primary">${escapeHtml(b.category)}</span></td>
            <td><strong>${b.borrow_count}</strong> checkout(s)</td>
        </tr>
    `).join('');

    tbody.innerHTML = html;
}

function renderTopStudentsTable(students) {
    const tbody = document.getElementById('topStudentsTbody');
    if (!tbody) return;

    if (!students || students.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-secondary" style="text-align:center; padding:1.5rem;">No student loan history recorded yet in your library.</td></tr>';
        return;
    }

    const html = students.map((s, i) => `
        <tr>
            <td><strong>#${i + 1}</strong></td>
            <td><strong>${escapeHtml(s.name)}</strong></td>
            <td><span class="badge badge-neutral">${escapeHtml(s.student_id)}</span></td>
            <td>${escapeHtml(s.department || 'General')}</td>
            <td><strong>${s.borrow_count}</strong> borrow(s)</td>
        </tr>
    `).join('');

    tbody.innerHTML = html;
}

function renderCategoryBreakdownTable(categories, totalBooks) {
    const tbody = document.getElementById('categoryBreakdownTbody');
    if (!tbody) return;

    if (!categories || categories.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-secondary" style="text-align:center; padding:1.5rem;">No category data available in your library.</td></tr>';
        return;
    }

    const html = categories.map(cat => {
        const pct = totalBooks > 0 ? Math.round((cat.count / totalBooks) * 100) : 0;
        return `
            <tr>
                <td><strong>${escapeHtml(cat.category)}</strong></td>
                <td><strong>${cat.count}</strong> titles</td>
                <td>${pct}% of collection</td>
                <td>
                    <div class="cat-bar-track" style="width:160px;">
                        <div class="cat-bar-fill" style="width: ${pct}%;"></div>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    tbody.innerHTML = html;
}

// =============================================================================
// 6. FORM SUBMISSIONS & BOOK COVER UPLOADS
// =============================================================================

const coverUploadState = {
    add: {
        file: null,
        objectUrl: null
    },
    edit: {
        file: null,
        objectUrl: null,
        removed: false
    }
};

function formatFileSize(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function validateCoverFile(file) {
    if (!file) return { valid: false, error: 'No file selected.' };
    const allowedExtensions = ['.jpg', '.jpeg', '.png', '.webp'];
    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];

    const ext = '.' + file.name.split('.').pop().toLowerCase();
    const mimeValid = allowedMimes.includes(file.type);
    const extValid = allowedExtensions.includes(ext);

    if (!mimeValid && !extValid) {
        return { valid: false, error: 'Unsupported format. Please upload JPG, JPEG, PNG, or WEBP.' };
    }

    const maxSize = 5 * 1024 * 1024; // 5 MB
    if (file.size > maxSize) {
        return { valid: false, error: `File is too large (${formatFileSize(file.size)}). Maximum upload size is 5 MB.` };
    }

    return { valid: true };
}

async function uploadCoverImage(file) {
    const formData = new FormData();
    formData.append('coverImage', file);

    const res = await fetchApi('/upload/cover', {
        method: 'POST',
        body: formData
    });

    const data = await res.json();
    if (!res.ok) {
        throw new Error(data.error || 'Failed to upload cover image');
    }
    return data.cover_image;
}

function resetAddCoverWidget() {
    coverUploadState.add.file = null;
    if (coverUploadState.add.objectUrl) {
        URL.revokeObjectURL(coverUploadState.add.objectUrl);
        coverUploadState.add.objectUrl = null;
    }
    const fileInput = document.getElementById('bookCoverFileInput');
    if (fileInput) fileInput.value = '';
    const previewImg = document.getElementById('bookCoverPreviewImg');
    if (previewImg) previewImg.src = '';
    const previewCard = document.getElementById('bookCoverPreviewCard');
    if (previewCard) previewCard.classList.add('hidden');
    const dropzone = document.getElementById('bookCoverDropzone');
    if (dropzone) dropzone.classList.remove('hidden');
}

function resetEditCoverWidget() {
    coverUploadState.edit.file = null;
    coverUploadState.edit.removed = false;
    if (coverUploadState.edit.objectUrl) {
        URL.revokeObjectURL(coverUploadState.edit.objectUrl);
        coverUploadState.edit.objectUrl = null;
    }
    const fileInput = document.getElementById('editBookCoverFileInput');
    if (fileInput) fileInput.value = '';
    const previewImg = document.getElementById('editBookCoverPreviewImg');
    if (previewImg) previewImg.src = '';
    const previewCard = document.getElementById('editBookCoverPreviewCard');
    if (previewCard) previewCard.classList.add('hidden');
    const dropzone = document.getElementById('editBookCoverDropzone');
    if (dropzone) dropzone.classList.remove('hidden');
}

function initCoverUploadWidgets() {
    // A. ADD BOOK COVER WIDGET
    const addDropzone = document.getElementById('bookCoverDropzone');
    const addFileInput = document.getElementById('bookCoverFileInput');
    const addRemoveBtn = document.getElementById('removeBookCoverBtn');
    const addToggleUrlBtn = document.getElementById('toggleAddCoverUrlBtn');
    const addUrlField = document.getElementById('addCoverUrlField');

    function handleAddFileSelect(file) {
        const val = validateCoverFile(file);
        if (!val.valid) {
            showToast(val.error, 'warning');
            if (addFileInput) addFileInput.value = '';
            return;
        }

        coverUploadState.add.file = file;
        if (coverUploadState.add.objectUrl) URL.revokeObjectURL(coverUploadState.add.objectUrl);
        coverUploadState.add.objectUrl = URL.createObjectURL(file);

        const previewImg = document.getElementById('bookCoverPreviewImg');
        const fileName = document.getElementById('bookCoverFileName');
        const fileSize = document.getElementById('bookCoverFileSize');
        const previewCard = document.getElementById('bookCoverPreviewCard');

        if (previewImg) previewImg.src = coverUploadState.add.objectUrl;
        if (fileName) fileName.textContent = file.name;
        if (fileSize) fileSize.textContent = formatFileSize(file.size);

        if (addDropzone) addDropzone.classList.add('hidden');
        if (previewCard) previewCard.classList.remove('hidden');

        const urlInput = document.getElementById('bookCoverInput');
        if (urlInput) urlInput.value = '';
        if (window.lucide) window.lucide.createIcons();
    }

    if (addDropzone && addFileInput) {
        addDropzone.addEventListener('click', () => addFileInput.click());
        addDropzone.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                addFileInput.click();
            }
        });

        addDropzone.addEventListener('dragover', (e) => {
            e.preventDefault();
            addDropzone.classList.add('dragover');
        });
        addDropzone.addEventListener('dragleave', () => addDropzone.classList.remove('dragover'));
        addDropzone.addEventListener('drop', (e) => {
            e.preventDefault();
            addDropzone.classList.remove('dragover');
            if (e.dataTransfer?.files?.length) {
                handleAddFileSelect(e.dataTransfer.files[0]);
            }
        });

        addFileInput.addEventListener('change', (e) => {
            if (e.target.files?.length) {
                handleAddFileSelect(e.target.files[0]);
            }
        });
    }

    if (addRemoveBtn) {
        addRemoveBtn.addEventListener('click', resetAddCoverWidget);
    }

    if (addToggleUrlBtn && addUrlField) {
        addToggleUrlBtn.addEventListener('click', () => {
            addUrlField.classList.toggle('hidden');
            const urlInput = document.getElementById('bookCoverInput');
            if (!addUrlField.classList.contains('hidden') && urlInput) {
                urlInput.focus();
            }
        });
    }

    // B. EDIT BOOK COVER WIDGET
    const editDropzone = document.getElementById('editBookCoverDropzone');
    const editFileInput = document.getElementById('editBookCoverFileInput');
    const editRemoveBtn = document.getElementById('editRemoveBookCoverBtn');
    const editToggleUrlBtn = document.getElementById('toggleEditCoverUrlBtn');
    const editUrlField = document.getElementById('editCoverUrlField');

    function handleEditFileSelect(file) {
        const val = validateCoverFile(file);
        if (!val.valid) {
            showToast(val.error, 'warning');
            if (editFileInput) editFileInput.value = '';
            return;
        }

        coverUploadState.edit.file = file;
        coverUploadState.edit.removed = false;
        if (coverUploadState.edit.objectUrl) URL.revokeObjectURL(coverUploadState.edit.objectUrl);
        coverUploadState.edit.objectUrl = URL.createObjectURL(file);

        const previewImg = document.getElementById('editBookCoverPreviewImg');
        const fileName = document.getElementById('editBookCoverFileName');
        const fileSize = document.getElementById('editBookCoverFileSize');
        const previewCard = document.getElementById('editBookCoverPreviewCard');

        if (previewImg) previewImg.src = coverUploadState.edit.objectUrl;
        if (fileName) fileName.textContent = file.name;
        if (fileSize) fileSize.textContent = formatFileSize(file.size);

        if (editDropzone) editDropzone.classList.add('hidden');
        if (previewCard) previewCard.classList.remove('hidden');

        const urlInput = document.getElementById('editBookCoverInput');
        if (urlInput) urlInput.value = '';
        if (window.lucide) window.lucide.createIcons();
    }

    if (editDropzone && editFileInput) {
        editDropzone.addEventListener('click', () => editFileInput.click());
        editDropzone.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                editFileInput.click();
            }
        });

        editDropzone.addEventListener('dragover', (e) => {
            e.preventDefault();
            editDropzone.classList.add('dragover');
        });
        editDropzone.addEventListener('dragleave', () => editDropzone.classList.remove('dragover'));
        editDropzone.addEventListener('drop', (e) => {
            e.preventDefault();
            editDropzone.classList.remove('dragover');
            if (e.dataTransfer?.files?.length) {
                handleEditFileSelect(e.dataTransfer.files[0]);
            }
        });

        editFileInput.addEventListener('change', (e) => {
            if (e.target.files?.length) {
                handleEditFileSelect(e.target.files[0]);
            }
        });
    }

    if (editRemoveBtn) {
        editRemoveBtn.addEventListener('click', () => {
            coverUploadState.edit.file = null;
            coverUploadState.edit.removed = true;
            if (coverUploadState.edit.objectUrl) {
                URL.revokeObjectURL(coverUploadState.edit.objectUrl);
                coverUploadState.edit.objectUrl = null;
            }
            if (editFileInput) editFileInput.value = '';
            const urlInput = document.getElementById('editBookCoverInput');
            if (urlInput) urlInput.value = '';
            const previewCard = document.getElementById('editBookCoverPreviewCard');
            if (previewCard) previewCard.classList.add('hidden');
            if (editDropzone) editDropzone.classList.remove('hidden');
        });
    }

    if (editToggleUrlBtn && editUrlField) {
        editToggleUrlBtn.addEventListener('click', () => {
            editUrlField.classList.toggle('hidden');
            const urlInput = document.getElementById('editBookCoverInput');
            if (!editUrlField.classList.contains('hidden') && urlInput) {
                urlInput.focus();
            }
        });
    }
}

function initFormHandlers() {
    // Add Book
    const addBookForm = document.getElementById('addBookForm');
    if (addBookForm) {
        addBookForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const titleInput = document.getElementById('bookTitleInput');
            const authorInput = document.getElementById('bookAuthorInput');
            const categoryInput = document.getElementById('bookCategoryInput');
            const languageInput = document.getElementById('bookLanguageInput');
            const isbnInput = document.getElementById('bookIsbnInput');
            const publisherInput = document.getElementById('bookPublisherInput');
            const coverInput = document.getElementById('bookCoverInput');
            const shelfInput = document.getElementById('bookShelfInput');
            const rackInput = document.getElementById('bookRackInput');
            const yearInput = document.getElementById('bookYearInput');
            const copiesInput = document.getElementById('bookCopiesInput');
            const barcodeInput = document.getElementById('bookBarcodeInput');
            const descInput = document.getElementById('bookDescInput');

            document.getElementById('bookTitleError').textContent = '';
            document.getElementById('bookAuthorError').textContent = '';
            document.getElementById('bookCategoryError').textContent = '';

            let hasError = false;
            if (!titleInput.value.trim()) {
                document.getElementById('bookTitleError').textContent = 'Please enter a book title.';
                hasError = true;
            }
            if (!authorInput.value.trim()) {
                document.getElementById('bookAuthorError').textContent = 'Please enter the author name.';
                hasError = true;
            }
            if (!categoryInput.value.trim()) {
                document.getElementById('bookCategoryError').textContent = 'Please specify a category.';
                hasError = true;
            }
            if (hasError) return;

            const submitBtn = document.getElementById('saveBookSubmitBtn');
            submitBtn.disabled = true;

            try {
                // Determine cover image: file upload > URL input > null
                let finalCoverUrl = null;
                if (coverUploadState.add.file) {
                    submitBtn.innerHTML = '<span>Uploading cover image...</span>';
                    finalCoverUrl = await uploadCoverImage(coverUploadState.add.file);
                } else if (coverInput && coverInput.value.trim()) {
                    finalCoverUrl = coverInput.value.trim();
                }

                submitBtn.innerHTML = '<span>Saving book to catalog...</span>';
                const res = await fetchApi('/books', {
                    method: 'POST',
                    body: JSON.stringify({
                        title: titleInput.value.trim(),
                        author: authorInput.value.trim(),
                        category: categoryInput.value.trim(),
                        language: languageInput ? languageInput.value : 'English',
                        isbn: isbnInput ? isbnInput.value.trim() : '',
                        publisher: publisherInput ? publisherInput.value.trim() : '',
                        cover_image: finalCoverUrl,
                        shelf: shelfInput ? shelfInput.value.trim() : 'Main Stack A-1',
                        rack: rackInput ? rackInput.value.trim() : 'Rack-01',
                        total_copies: copiesInput ? Number(copiesInput.value || 1) : 1,
                        barcode_code: barcodeInput && barcodeInput.value.trim() ? barcodeInput.value.trim() : undefined,
                        publication_year: yearInput ? yearInput.value : 2023,
                        description: descInput && descInput.value.trim() ? descInput.value.trim() : null
                    })
                });

                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to save book');

                showToast(`Book "${data.title}" added to your catalog!`, 'success');
                addBookForm.reset();
                resetAddCoverWidget();
                closeModal('addBookModal');
                await Promise.all([loadBooksData(), loadStatsData()]);
            } catch (err) {
                showToast(err.message, 'danger');
            } finally {
                submitBtn.disabled = false;
                submitBtn.innerHTML = '<i data-lucide="check"></i><span>Save Book to Catalog</span>';
                if (window.lucide) window.lucide.createIcons();
            }
        });
    }

    // Edit Book
    const editBookForm = document.getElementById('editBookForm');
    if (editBookForm) {
        editBookForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const id = document.getElementById('editBookId').value;
            const title = document.getElementById('editBookTitleInput').value.trim();
            const author = document.getElementById('editBookAuthorInput').value.trim();
            const category = document.getElementById('editBookCategoryInput').value.trim();
            const language = document.getElementById('editBookLanguageInput')?.value || 'English';
            const isbn = document.getElementById('editBookIsbnInput')?.value.trim() || '';
            const publisher = document.getElementById('editBookPublisherInput')?.value.trim() || '';
            const coverInput = document.getElementById('editBookCoverInput');
            const shelf = document.getElementById('editBookShelfInput')?.value.trim() || '';
            const rack = document.getElementById('editBookRackInput')?.value.trim() || '';
            const totalCopies = document.getElementById('editBookCopiesInput')?.value || 1;
            const availableCopies = document.getElementById('editBookAvailableCopiesInput')?.value;
            const year = document.getElementById('editBookYearInput')?.value || 2023;
            const barcodeCode = document.getElementById('editBookBarcodeInput')?.value.trim() || '';
            const desc = document.getElementById('editBookDescInput')?.value.trim() || null;

            if (!title || !author || !category) {
                showToast('Title, author, and category are required.', 'warning');
                return;
            }

            const submitBtn = document.getElementById('updateBookSubmitBtn');
            submitBtn.disabled = true;

            try {
                // Determine cover image: new file upload > removed > URL input > existing
                let finalCoverUrl = undefined;
                if (coverUploadState.edit.file) {
                    submitBtn.innerHTML = '<span>Uploading new cover image...</span>';
                    finalCoverUrl = await uploadCoverImage(coverUploadState.edit.file);
                } else if (coverUploadState.edit.removed) {
                    finalCoverUrl = null;
                } else if (coverInput && coverInput.value.trim()) {
                    finalCoverUrl = coverInput.value.trim();
                }

                submitBtn.innerHTML = '<span>Updating volume...</span>';
                const payload = {
                    title,
                    author,
                    category,
                    language,
                    isbn,
                    publisher,
                    shelf,
                    rack,
                    total_copies: Number(totalCopies || 1),
                    available_copies: availableCopies !== '' && availableCopies !== undefined ? Number(availableCopies) : undefined,
                    barcode_code: barcodeCode || undefined,
                    publication_year: year,
                    description: desc
                };
                if (finalCoverUrl !== undefined) {
                    payload.cover_image = finalCoverUrl;
                }

                const res = await fetchApi(`/books/${id}`, {
                    method: 'PUT',
                    body: JSON.stringify(payload)
                });

                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to update book');

                showToast(`Book "${data.title}" updated successfully!`, 'success');
                resetEditCoverWidget();
                closeModal('editBookModal');
                await loadBooksData();
            } catch (err) {
                showToast(err.message, 'danger');
            } finally {
                submitBtn.disabled = false;
                submitBtn.innerHTML = '<i data-lucide="save"></i><span>Update Book</span>';
                if (window.lucide) window.lucide.createIcons();
            }
        });
    }

    // Register Student
    const addStudentForm = document.getElementById('addStudentForm');
    if (addStudentForm) {
        addStudentForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const idInput = document.getElementById('studentIdInput');
            const nameInput = document.getElementById('studentNameInput');
            const emailInput = document.getElementById('studentEmailInput');
            const phoneInput = document.getElementById('studentPhoneInput');
            const deptInput = document.getElementById('studentDeptInput');

            document.getElementById('studentIdError').textContent = '';
            document.getElementById('studentNameError').textContent = '';

            let hasError = false;
            if (!idInput.value.trim()) {
                document.getElementById('studentIdError').textContent = 'Student ID is required.';
                hasError = true;
            }
            if (!nameInput.value.trim()) {
                document.getElementById('studentNameError').textContent = 'Student name is required.';
                hasError = true;
            }
            if (hasError) return;

            const submitBtn = document.getElementById('saveStudentSubmitBtn');
            submitBtn.disabled = true;

            try {
                const res = await fetchApi('/students', {
                    method: 'POST',
                    body: JSON.stringify({
                        student_id: idInput.value.trim(),
                        name: nameInput.value.trim(),
                        email: emailInput.value.trim(),
                        phone: phoneInput.value.trim(),
                        department: deptInput.value.trim()
                    })
                });

                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to register student');

                showToast(`Student "${data.name}" (${data.student_id}) enrolled!`, 'success');
                addStudentForm.reset();
                closeModal('addStudentModal');
                await Promise.all([loadStudentsData(), loadStatsData()]);
            } catch (err) {
                showToast(err.message, 'danger');
            } finally {
                submitBtn.disabled = false;
            }
        });
    }

    // Issue Book
    const issueBookForm = document.getElementById('issueBookForm');
    if (issueBookForm) {
        issueBookForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const studentSelect = document.getElementById('issueStudentSelect');
            const bookSelect = document.getElementById('issueBookSelect');
            const issueDateInput = document.getElementById('issueDateInput');
            const dueDateInput = document.getElementById('issueDueDateInput');
            const remarksInput = document.getElementById('issueRemarksInput');

            if (!studentSelect.value) {
                showToast('Please select a student borrower.', 'warning');
                return;
            }
            if (!bookSelect.value) {
                showToast('Please select an available volume from your shelf.', 'warning');
                return;
            }

            const submitBtn = document.getElementById('submitIssueBtn');
            submitBtn.disabled = true;

            try {
                const res = await fetchApi('/issues', {
                    method: 'POST',
                    body: JSON.stringify({
                        student_id: studentSelect.value,
                        book_id: bookSelect.value,
                        issue_date: issueDateInput.value,
                        due_date: dueDateInput.value,
                        remarks: remarksInput.value.trim()
                    })
                });

                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to issue book');

                showToast(data.message || 'Book issued successfully!', 'success');
                issueBookForm.reset();
                await Promise.all([
                    loadCirculationTerminal(),
                    loadStatsData()
                ]);
            } catch (err) {
                showToast(err.message, 'danger');
            } finally {
                submitBtn.disabled = false;
            }
        });
    }

    // Report Bug Form
    const reportBugForm = document.getElementById('reportBugForm');
    if (reportBugForm) {
        reportBugForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const titleInput = document.getElementById('reportBugTitle');
            const moduleInput = document.getElementById('reportBugModule');
            const severityInput = document.getElementById('reportBugSeverity');
            const reporterInput = document.getElementById('reportBugReporter');
            const stepsInput = document.getElementById('reportBugSteps');
            const expectedInput = document.getElementById('reportBugExpected');
            const actualInput = document.getElementById('reportBugActual');

            const title = titleInput?.value.trim();
            if (!title) {
                showToast('Defect title is required.', 'warning');
                if (titleInput) titleInput.focus();
                return;
            }

            const submitBtn = document.getElementById('btnSubmitReportBug');
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.innerHTML = '<span>Registering defect...</span>';
            }

            try {
                const res = await fetchApi('/bugs', {
                    method: 'POST',
                    body: JSON.stringify({
                        title: title,
                        module: moduleInput?.value || 'other',
                        severity: severityInput?.value || 'medium',
                        reported_by: reporterInput?.value.trim() || state.currentUser?.name || 'QA Tester',
                        steps_to_reproduce: stepsInput?.value.trim() || null,
                        expected_behavior: expectedInput?.value.trim() || null,
                        actual_behavior: actualInput?.value.trim() || null
                    })
                });

                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to log defect');

                const bugCode = data.bug ? `BUG-${data.bug.id}` : (data.bug_id || 'Defect');
                showToast(`Defect [${bugCode}] registered successfully!`, 'success');
                reportBugForm.reset();
                closeModal('reportBugModal');
                await Promise.all([loadBugsData(), loadQualitySummary()]);
            } catch (err) {
                showToast(err.message, 'danger');
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.innerHTML = '<i data-lucide="plus-circle"></i><span>Register Defect</span>';
                    if (window.lucide) window.lucide.createIcons();
                }
            }
        });
    }

    // Edit Bug Form
    const editBugForm = document.getElementById('editBugForm');
    if (editBugForm) {
        editBugForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const id = document.getElementById('editBugId')?.value;
            if (!id) return;

            const status = document.getElementById('editBugStatus')?.value;
            const severity = document.getElementById('editBugSeverity')?.value;
            const assignedTo = document.getElementById('editBugAssignedTo')?.value.trim();
            const fixDetails = document.getElementById('editBugFixDetails')?.value.trim();

            const submitBtn = document.getElementById('btnSaveEditBug');
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.innerHTML = '<span>Saving changes...</span>';
            }

            try {
                const res = await fetchApi(`/bugs/${id}`, {
                    method: 'PUT',
                    body: JSON.stringify({
                        status,
                        severity,
                        assigned_to: assignedTo,
                        fix_details: fixDetails
                    })
                });

                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to update defect');

                const bugCode = data.bug ? `BUG-${data.bug.id}` : (data.bug_id || 'Defect');
                showToast(`Defect [${bugCode}] updated!`, 'success');
                closeModal('editBugModal');
                await Promise.all([loadBugsData(), loadQualitySummary()]);
            } catch (err) {
                showToast(err.message, 'danger');
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.innerHTML = '<i data-lucide="check"></i><span>Save Changes</span>';
                    if (window.lucide) window.lucide.createIcons();
                }
            }
        });
    }

    // Delete Bug Button
    const btnDeleteBug = document.getElementById('btnDeleteBug');
    if (btnDeleteBug) {
        btnDeleteBug.addEventListener('click', async () => {
            const id = document.getElementById('editBugId')?.value;
            if (!id) return;

            if (!confirm('Are you sure you want to permanently delete this defect record?')) {
                return;
            }

            btnDeleteBug.disabled = true;
            try {
                const res = await fetchApi(`/bugs/${id}`, { method: 'DELETE' });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to delete defect');

                showToast('Defect deleted from registry.', 'info');
                closeModal('editBugModal');
                await Promise.all([loadBugsData(), loadQualitySummary()]);
            } catch (err) {
                showToast(err.message, 'danger');
            } finally {
                btnDeleteBug.disabled = false;
            }
        });
    }

    initFilterListeners();
}

function initFilterListeners() {
    // Books Search & Filters
    const booksSearch = document.getElementById('booksSearchInput');
    const clearBooksBtn = document.getElementById('clearBooksSearch');
    if (booksSearch) {
        booksSearch.addEventListener('input', debounce(() => {
            loadBooksData();
            if (clearBooksBtn) clearBooksBtn.classList.toggle('visible', booksSearch.value.length > 0);
        }, 250));
    }
    if (clearBooksBtn) {
        clearBooksBtn.addEventListener('click', () => {
            if (booksSearch) booksSearch.value = '';
            clearBooksBtn.classList.remove('visible');
            loadBooksData();
        });
    }

    const langFilter = document.getElementById('booksLanguageFilter');
    const catFilter = document.getElementById('booksCategoryFilter');
    const statusFilter = document.getElementById('booksStatusFilter');
    const sortFilter = document.getElementById('booksSortFilter');
    if (langFilter) langFilter.addEventListener('change', loadBooksData);
    if (catFilter) catFilter.addEventListener('change', loadBooksData);
    if (statusFilter) statusFilter.addEventListener('change', loadBooksData);
    if (sortFilter) sortFilter.addEventListener('change', loadBooksData);

    const viewGalleryBtn = document.getElementById('viewModeGalleryBtn');
    const viewTableBtn = document.getElementById('viewModeTableBtn');
    if (viewGalleryBtn) viewGalleryBtn.addEventListener('click', () => switchBooksView('gallery'));
    if (viewTableBtn) viewTableBtn.addEventListener('click', () => switchBooksView('table'));

    const refBooks = document.getElementById('refreshBooksBtn');
    if (refBooks) refBooks.addEventListener('click', () => { loadBooksData(); showToast('Books catalog synced', 'info'); });

    // Students Search
    const studentsSearch = document.getElementById('studentsSearchInput');
    const clearStudentsBtn = document.getElementById('clearStudentsSearch');
    if (studentsSearch) {
        studentsSearch.addEventListener('input', debounce(() => {
            loadStudentsData();
            if (clearStudentsBtn) clearStudentsBtn.classList.toggle('visible', studentsSearch.value.length > 0);
        }, 250));
    }
    if (clearStudentsBtn) {
        clearStudentsBtn.addEventListener('click', () => {
            if (studentsSearch) studentsSearch.value = '';
            clearStudentsBtn.classList.remove('visible');
            loadStudentsData();
        });
    }
    const studentSort = document.getElementById('studentsSortFilter');
    if (studentSort) studentSort.addEventListener('change', loadStudentsData);

    const refStudents = document.getElementById('refreshStudentsBtn');
    if (refStudents) refStudents.addEventListener('click', () => { loadStudentsData(); showToast('Students directory synced', 'info'); });

    // Active Loans Search
    const activeSearch = document.getElementById('activeLoansSearch');
    if (activeSearch) activeSearch.addEventListener('input', debounce(loadActiveLoans, 250));

    const refCirculation = document.getElementById('refreshCirculationBtn');
    if (refCirculation) refCirculation.addEventListener('click', () => { loadCirculationTerminal(); showToast('Circulation desk synced', 'info'); });

    // History Search
    const historySearch = document.getElementById('historySearchInput');
    const clearHistBtn = document.getElementById('clearHistorySearch');
    if (historySearch) {
        historySearch.addEventListener('input', debounce(() => {
            loadIssuesData();
            if (clearHistBtn) clearHistBtn.classList.toggle('visible', historySearch.value.length > 0);
        }, 250));
    }
    if (clearHistBtn) {
        clearHistBtn.addEventListener('click', () => {
            if (historySearch) historySearch.value = '';
            clearHistBtn.classList.remove('visible');
            loadIssuesData();
        });
    }
    const histStatus = document.getElementById('historyStatusFilter');
    if (histStatus) histStatus.addEventListener('change', loadIssuesData);

    const refHistory = document.getElementById('refreshHistoryBtn');
    if (refHistory) refHistory.addEventListener('click', () => { loadIssuesData(); showToast('Transaction history synced', 'info'); });

    // CSV Exports
    const exportHistoryBtn = document.getElementById('exportHistoryCsvBtn');
    if (exportHistoryBtn) exportHistoryBtn.addEventListener('click', exportHistoryToCsv);

    const exportReportsBtn = document.getElementById('exportReportsCsvBtn');
    if (exportReportsBtn) exportReportsBtn.addEventListener('click', exportReportsToCsv);

    // Diagnostics & Schema buttons
    const checkDbBtn = document.getElementById('checkDbHealthBtn');
    if (checkDbBtn) checkDbBtn.addEventListener('click', async () => {
        const info = await checkSystemHealth();
        if (info) showToast('Database health verified: Connected & Healthy!', 'success');
    });

    const downloadSchemaBtn = document.getElementById('downloadSchemaBtn');
    if (downloadSchemaBtn) downloadSchemaBtn.addEventListener('click', () => {
        window.open('/backend/schema.sql', '_blank');
    });

    // QA & Bug Tracker Filters & Actions
    const bugSearch = document.getElementById('qaBugSearchInput');
    if (bugSearch) {
        bugSearch.addEventListener('input', debounce(() => loadBugsData(), 250));
    }
    const bugModule = document.getElementById('qaBugFilterModule');
    const bugSeverity = document.getElementById('qaBugFilterSeverity');
    const bugStatus = document.getElementById('qaBugFilterStatus');
    if (bugModule) bugModule.addEventListener('change', () => loadBugsData());
    if (bugSeverity) bugSeverity.addEventListener('change', () => loadBugsData());
    if (bugStatus) bugStatus.addEventListener('change', () => loadBugsData());

    const btnResetBugFilters = document.getElementById('btnResetBugFilters');
    if (btnResetBugFilters) {
        btnResetBugFilters.addEventListener('click', () => {
            if (bugSearch) bugSearch.value = '';
            if (bugModule) bugModule.value = '';
            if (bugSeverity) bugSeverity.value = '';
            if (bugStatus) bugStatus.value = '';
            loadBugsData();
            showToast('Defect filters reset', 'info');
        });
    }

    const btnRefreshQuality = document.getElementById('btnRefreshQuality');
    if (btnRefreshQuality) {
        btnRefreshQuality.addEventListener('click', async () => {
            await Promise.all([loadQualitySummary(), loadBugsData(), loadErrorLogs()]);
            showToast('Quality telemetry synced', 'success');
        });
    }

    const btnRefreshErrorLogs = document.getElementById('btnRefreshErrorLogs');
    if (btnRefreshErrorLogs) {
        btnRefreshErrorLogs.addEventListener('click', async () => {
            await loadErrorLogs();
            showToast('Live error logs refreshed', 'info');
        });
    }
}

// =============================================================================
// 7. ACTION HANDLERS (RETURN, DELETE, HISTORY MODALS)
// =============================================================================

window.openEditBookModal = function(bookId) {
    const book = state.books.find(b => b.id === bookId);
    if (!book) return;

    resetEditCoverWidget();

    document.getElementById('editBookId').value = book.id;
    document.getElementById('editBookTitleInput').value = book.title;
    document.getElementById('editBookAuthorInput').value = book.author;
    document.getElementById('editBookCategoryInput').value = book.category;
    document.getElementById('editBookLanguageInput').value = book.language || 'English';
    document.getElementById('editBookIsbnInput').value = book.isbn || '';
    const pubInput = document.getElementById('editBookPublisherInput');
    if (pubInput) pubInput.value = book.publisher || '';
    document.getElementById('editBookCoverInput').value = book.cover_image || '';
    document.getElementById('editBookShelfInput').value = book.shelf || '';
    const rackIn = document.getElementById('editBookRackInput');
    if (rackIn) rackIn.value = book.rack || '';
    const copiesIn = document.getElementById('editBookCopiesInput');
    if (copiesIn) copiesIn.value = book.total_copies ?? 1;
    const availIn = document.getElementById('editBookAvailableCopiesInput');
    if (availIn) availIn.value = book.available_copies ?? (book.status === 'available' ? 1 : 0);
    document.getElementById('editBookYearInput').value = book.publication_year || 2023;
    const bcIn = document.getElementById('editBookBarcodeInput');
    if (bcIn) bcIn.value = book.barcode_code || '';
    document.getElementById('editBookDescInput').value = book.description || '';

    // Handle Cover Preview in Edit Modal
    const previewCard = document.getElementById('editBookCoverPreviewCard');
    const dropzone = document.getElementById('editBookCoverDropzone');
    const previewImg = document.getElementById('editBookCoverPreviewImg');
    const fileName = document.getElementById('editBookCoverFileName');
    const fileSize = document.getElementById('editBookCoverFileSize');

    if (book.cover_image) {
        if (previewImg) previewImg.src = book.cover_image;
        if (fileName) fileName.textContent = 'Current Catalog Cover';
        if (fileSize) fileSize.textContent = 'Saved in library';
        if (previewCard) previewCard.classList.remove('hidden');
        if (dropzone) dropzone.classList.add('hidden');
    } else {
        if (previewCard) previewCard.classList.add('hidden');
        if (dropzone) dropzone.classList.remove('hidden');
    }

    openModal('editBookModal');
    if (window.lucide) window.lucide.createIcons();
};

window.quickIssueFromCatalog = function(bookId) {
    switchTab('circulation');
    const bookSelect = document.getElementById('issueBookSelect');
    if (bookSelect) {
        bookSelect.value = bookId.toString();
    }
};

window.confirmDeleteBook = function(bookId, bookTitle) {
    const book = state.books.find(b => b.id === bookId);
    if (book && book.status === 'issued') {
        showToast(`Cannot delete "${bookTitle}" while it is currently issued to a student. Return it first.`, 'warning', 4500);
        return;
    }

    showConfirmation(
        `Are you sure you want to delete "${bookTitle}" from your library catalog?`,
        async () => {
            try {
                const res = await fetchApi(`/books/${bookId}`, { method: 'DELETE' });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to delete book');

                showToast(`Book "${bookTitle}" deleted from your catalog.`, 'success');
                await Promise.all([loadBooksData(), loadStatsData()]);
            } catch (err) {
                showToast(err.message, 'danger');
            }
        }
    );
};

window.confirmDeleteStudent = function(studentId, studentName) {
    const student = state.students.find(s => s.id === studentId);
    if (student && student.active_borrowed_count > 0) {
        showToast(`Cannot delete student "${studentName}" who currently has ${student.active_borrowed_count} active loan(s).`, 'warning', 4500);
        return;
    }

    showConfirmation(
        `Are you sure you want to delete student "${studentName}" from your library directory?`,
        async () => {
            try {
                const res = await fetchApi(`/students/${studentId}`, { method: 'DELETE' });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to delete student');

                showToast(`Student "${studentName}" removed from your library.`, 'success');
                await Promise.all([loadStudentsData(), loadStatsData()]);
            } catch (err) {
                showToast(err.message, 'danger');
            }
        }
    );
};

window.confirmReturnBook = function(issueId, bookTitle) {
    showConfirmation(
        `Confirm return of "${bookTitle}" (Transaction #${issueId}) back to your shelf inventory?`,
        async () => {
            try {
                const res = await fetchApi(`/issues/${issueId}/return`, {
                    method: 'POST'
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to return book');

                showToast(data.message || `Book "${bookTitle}" returned successfully!`, 'success');

                await Promise.all([
                    loadStatsData(),
                    loadBooksData(),
                    loadActiveLoans(),
                    loadIssuesData()
                ]);
            } catch (err) {
                showToast(err.message, 'danger');
            }
        }
    );
};

window.viewStudentHistory = async function(studentId) {
    try {
        const res = await fetchApi(`/students/${studentId}/history`);
        if (!res.ok) throw new Error('Failed to load student history');
        const data = await res.json();

        const title = document.getElementById('studentHistoryTitle');
        const subtitle = document.getElementById('studentHistorySubtitle');
        const tbody = document.getElementById('studentLoansTbody');
        const emptyState = document.getElementById('studentLoansEmpty');

        if (title) title.textContent = `${data.student.name} (${data.student.student_id})`;
        if (subtitle) subtitle.textContent = `Department: ${data.student.department || 'General'} • Total Checkouts: ${data.loans.length}`;

        if (!data.loans || data.loans.length === 0) {
            if (tbody) tbody.innerHTML = '';
            if (emptyState) emptyState.classList.remove('hidden');
        } else {
            if (emptyState) emptyState.classList.add('hidden');
            if (tbody) {
                tbody.innerHTML = data.loans.map(loan => {
                    const isOverdue = loan.is_overdue || (!loan.return_date && new Date(loan.due_date) < new Date(new Date().toDateString()));
                    let badge = '';
                    if (loan.return_date) badge = `<span class="badge badge-success"><i data-lucide="check"></i> Returned</span>`;
                    else if (isOverdue) badge = `<span class="badge badge-danger"><i data-lucide="alert-triangle"></i> Overdue</span>`;
                    else badge = `<span class="badge badge-warning"><i data-lucide="clock"></i> Active Loan</span>`;

                    return `
                        <tr>
                            <td><strong>#${loan.id}</strong></td>
                            <td><strong>${escapeHtml(loan.book_title)}</strong></td>
                            <td><span class="badge badge-primary">${escapeHtml(loan.book_category)}</span></td>
                            <td>${formatDate(loan.issue_date)}</td>
                            <td>${formatDate(loan.due_date)}</td>
                            <td>${loan.return_date ? formatDate(loan.return_date) : 'Active Loan'}</td>
                            <td>${badge}</td>
                        </tr>
                    `;
                }).join('');
            }
        }

        openModal('studentHistoryModal');
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

function showConfirmation(message, onConfirm) {
    const msgEl = document.getElementById('confirmMessage');
    const confirmBtn = document.getElementById('confirmActionBtn');

    if (msgEl) msgEl.textContent = message;

    if (confirmBtn) {
        const newBtn = confirmBtn.cloneNode(true);
        confirmBtn.parentNode.replaceChild(newBtn, confirmBtn);
        newBtn.addEventListener('click', async () => {
            closeModal('confirmModal');
            await onConfirm();
        });
    }

    openModal('confirmModal');
}

// =============================================================================
// 8. MODAL MANAGEMENT & GLOBAL SEARCH
// =============================================================================

function initModals() {
    const openAddBookBtn = document.getElementById('openAddBookModalBtn');
    const emptyAddBookBtn = document.getElementById('emptyAddBookBtn');
    if (openAddBookBtn) openAddBookBtn.addEventListener('click', () => openModal('addBookModal'));
    if (emptyAddBookBtn) emptyAddBookBtn.addEventListener('click', () => openModal('addBookModal'));

    const openAddStudentBtn = document.getElementById('openAddStudentModalBtn');
    const emptyAddStudentBtn = document.getElementById('emptyAddStudentBtn');
    if (openAddStudentBtn) openAddStudentBtn.addEventListener('click', () => openModal('addStudentModal'));
    if (emptyAddStudentBtn) emptyAddStudentBtn.addEventListener('click', () => openModal('addStudentModal'));

    const openReportBugBtn = document.getElementById('btnOpenReportBugModal');
    const emptyReportBugBtn = document.getElementById('btnOpenReportBugEmpty');
    if (openReportBugBtn) openReportBugBtn.addEventListener('click', () => openModal('reportBugModal'));
    if (emptyReportBugBtn) emptyReportBugBtn.addEventListener('click', () => openModal('reportBugModal'));

    document.querySelectorAll('[data-close-modal]').forEach(btn => {
        btn.addEventListener('click', () => {
            const modalId = btn.getAttribute('data-close-modal');
            closeModal(modalId);
        });
    });

    document.querySelectorAll('.modal-backdrop').forEach(modal => {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                closeModal(modal.id);
            }
        });
    });

    const globalSearchTrigger = document.getElementById('globalSearchTrigger');
    if (globalSearchTrigger) {
        globalSearchTrigger.addEventListener('click', () => openModal('globalSearchModal'));
    }

    const globalSearchInput = document.getElementById('globalSearchInput');
    if (globalSearchInput) {
        globalSearchInput.addEventListener('input', debounce(handleGlobalSearch, 200));
    }
}

function openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    modal.classList.add('open');

    const firstInput = modal.querySelector('input, select');
    if (firstInput) setTimeout(() => firstInput.focus(), 50);

    if (window.lucide) window.lucide.createIcons();
}

function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    modal.classList.remove('open');
}

function initShortcuts() {
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
            e.preventDefault();
            const searchModal = document.getElementById('globalSearchModal');
            if (searchModal && searchModal.classList.contains('open')) {
                closeModal('globalSearchModal');
            } else {
                openModal('globalSearchModal');
            }
        } else if (e.key === 'Escape') {
            document.querySelectorAll('.modal-backdrop.open').forEach(m => closeModal(m.id));
        }
    });
}

function handleGlobalSearch() {
    const input = document.getElementById('globalSearchInput');
    const query = input ? input.value.trim().toLowerCase() : '';

    const booksContainer = document.getElementById('searchBooksResults');
    const studentsContainer = document.getElementById('searchStudentsResults');
    const emptyNotice = document.getElementById('globalSearchEmpty');

    if (!query) {
        if (booksContainer) booksContainer.innerHTML = '<span class="text-secondary" style="font-size:0.8rem;">Type to search your library catalog...</span>';
        if (studentsContainer) studentsContainer.innerHTML = '<span class="text-secondary" style="font-size:0.8rem;">Type to search your enrolled students...</span>';
        if (emptyNotice) emptyNotice.classList.add('hidden');
        return;
    }

    const matchingBooks = state.books.filter(b =>
        b.title.toLowerCase().includes(query) ||
        b.author.toLowerCase().includes(query) ||
        b.category.toLowerCase().includes(query) ||
        (b.isbn && b.isbn.toLowerCase().includes(query))
    ).slice(0, 5);

    const matchingStudents = state.students.filter(s =>
        s.name.toLowerCase().includes(query) ||
        s.student_id.toLowerCase().includes(query) ||
        (s.department && s.department.toLowerCase().includes(query))
    ).slice(0, 5);

    if (booksContainer) {
        if (matchingBooks.length > 0) {
            booksContainer.innerHTML = matchingBooks.map(b => `
                <div class="search-result-item" onclick="jumpToBook(${b.id})">
                    <div class="search-item-main">
                        <span class="search-item-title">${escapeHtml(b.title)}</span>
                        <span class="search-item-sub">by ${escapeHtml(b.author)} • ${escapeHtml(b.category)}</span>
                    </div>
                    <span class="badge ${b.status === 'available' ? 'badge-success' : 'badge-warning'}">${b.status}</span>
                </div>
            `).join('');
        } else {
            booksContainer.innerHTML = '<span class="text-secondary" style="font-size:0.8rem;">No books found matching query.</span>';
        }
    }

    if (studentsContainer) {
        if (matchingStudents.length > 0) {
            studentsContainer.innerHTML = matchingStudents.map(s => `
                <div class="search-result-item" onclick="jumpToStudent(${s.id})">
                    <div class="search-item-main">
                        <span class="search-item-title">${escapeHtml(s.name)}</span>
                        <span class="search-item-sub">ID: ${escapeHtml(s.student_id)} • ${escapeHtml(s.department || 'General')}</span>
                    </div>
                    <span class="badge badge-primary">${s.active_borrowed_count} active</span>
                </div>
            `).join('');
        } else {
            studentsContainer.innerHTML = '<span class="text-secondary" style="font-size:0.8rem;">No students found matching query.</span>';
        }
    }

    if (emptyNotice) {
        emptyNotice.classList.toggle('hidden', matchingBooks.length > 0 || matchingStudents.length > 0);
    }
}

function jumpToBook(bookId) {
    closeModal('globalSearchModal');
    switchTab('books');
    const searchInput = document.getElementById('booksSearchInput');
    const book = state.books.find(b => b.id === bookId);
    if (searchInput && book) {
        searchInput.value = book.title;
        loadBooksData();
    }
}

function jumpToStudent(studentId) {
    closeModal('globalSearchModal');
    switchTab('students');
    const searchInput = document.getElementById('studentsSearchInput');
    const student = state.students.find(s => s.id === studentId);
    if (searchInput && student) {
        searchInput.value = student.student_id;
        loadStudentsData();
    }
}

// =============================================================================
// 9. TOAST NOTIFICATIONS
// =============================================================================

function showToast(message, type = 'info', duration = 3500) {
    const container = document.getElementById('toastContainer');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;

    let iconName = 'info';
    if (type === 'success') iconName = 'check-circle-2';
    if (type === 'danger') iconName = 'alert-circle';
    if (type === 'warning') iconName = 'alert-triangle';

    toast.innerHTML = `
        <i data-lucide="${iconName}" class="toast-icon"></i>
        <div class="toast-content">${escapeHtml(message)}</div>
    `;

    container.appendChild(toast);
    if (window.lucide) window.lucide.createIcons();

    setTimeout(() => {
        toast.classList.add('hiding');
        setTimeout(() => toast.remove(), 250);
    }, duration);
}

// =============================================================================
// 10. DATA EXPORTS (CSV)
// =============================================================================

function exportHistoryToCsv() {
    if (!state.issues || state.issues.length === 0) {
        showToast('No transaction records available to export.', 'warning');
        return;
    }

    const headers = ['Transaction ID', 'Book Title', 'Author', 'Category', 'Student ID', 'Student Name', 'Issue Date', 'Due Date', 'Return Date', 'Status', 'Remarks'];
    const rows = state.issues.map(i => [
        i.id,
        `"${escapeCsv(i.book_title)}"`,
        `"${escapeCsv(i.book_author)}"`,
        `"${escapeCsv(i.book_category)}"`,
        `"${escapeCsv(i.student_code)}"`,
        `"${escapeCsv(i.student_name)}"`,
        i.issue_date,
        i.due_date,
        i.return_date || 'Active',
        i.return_date ? 'Returned' : (i.is_overdue ? 'Overdue' : 'Issued'),
        `"${escapeCsv(i.remarks || '')}"`
    ]);

    const libName = state.currentUser?.libraryName || 'HS_Library';
    const cleanFileName = `${libName.replace(/\s+/g, '_')}_Transactions_${new Date().toISOString().split('T')[0]}.csv`;
    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    downloadFile(csvContent, cleanFileName, 'text/csv;charset=utf-8;');
    showToast('Transaction audit history exported to CSV.', 'success');
}

function exportReportsToCsv() {
    if (!state.reports) {
        showToast('Generating reports...', 'info');
        loadReportsData();
        return;
    }

    const libName = state.currentUser?.libraryName || 'HS Library';
    let csv = `${libName.toUpperCase()} — EXECUTIVE CIRCULATION REPORT\nGenerated: ${new Date().toLocaleString()}\nLibrarian: ${state.currentUser?.name}\n\n`;
    csv += `EXECUTIVE METRICS\n`;
    csv += `Total Catalog Volumes,${state.stats?.totalBooks || 0}\n`;
    csv += `Available on Shelf,${state.stats?.availableBooks || 0}\n`;
    csv += `Currently Issued,${state.stats?.issuedBooks || 0}\n`;
    csv += `Overdue Volumes,${state.stats?.overdueBooks || 0}\n`;
    csv += `Total Registered Students,${state.stats?.totalStudents || 0}\n`;
    csv += `Turnover Velocity,${document.getElementById('kpiTurnover')?.textContent || '0.00x'}\n`;
    csv += `On-Time Return Compliance,${document.getElementById('kpiCompliance')?.textContent || '100%'}\n\n`;

    csv += `TOP 5 MOST BORROWED BOOKS\nTitle,Author,Category,Total Loans\n`;
    state.reports.mostBorrowed.forEach(b => {
        csv += `"${escapeCsv(b.title)}","${escapeCsv(b.author)}","${escapeCsv(b.category)}",${b.borrow_count}\n`;
    });

    csv += `\nTOP 5 ACTIVE STUDENT BORROWERS\nStudent Name,ID,Department,Total Borrows\n`;
    state.reports.mostActiveStudents.forEach(s => {
        csv += `"${escapeCsv(s.name)}","${escapeCsv(s.student_id)}","${escapeCsv(s.department || 'General')}",${s.borrow_count}\n`;
    });

    const cleanFileName = `${libName.replace(/\s+/g, '_')}_Executive_Report_${new Date().toISOString().split('T')[0]}.csv`;
    downloadFile(csv, cleanFileName, 'text/csv;charset=utf-8;');
    showToast('Executive library report exported to CSV.', 'success');
}

function downloadFile(content, fileName, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// =============================================================================
// 11. GENERAL UTILITIES
// =============================================================================

function formatDate(dateStr) {
    if (!dateStr) return '—';
    try {
        const cleanDateStr = String(dateStr).trim();
        const parts = cleanDateStr.split(/[T ]/)[0].split('-');
        if (parts.length === 3 && /^\d{4}$/.test(parts[0])) {
            const date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
            if (!isNaN(date.getTime())) {
                return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
            }
        }
        const parsed = new Date(cleanDateStr);
        return isNaN(parsed.getTime()) ? cleanDateStr : parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    } catch {
        return String(dateStr);
    }
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function escapeQuote(str) {
    if (!str) return '';
    return String(str).replace(/'/g, "\\'").replace(/"/g, '&quot;');
}

function escapeCsv(str) {
    if (!str) return '';
    return String(str).replace(/"/g, '""');
}

function debounce(fn, delay) {
    let timeout;
    return function(...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => fn.apply(this, args), delay);
    };
}

// =============================================================================
// 12. TQM QUALITY ASSURANCE & DEFECT TRACKER CONTROLLER
// =============================================================================

async function loadBugsData() {
    const tableBody = document.getElementById('qaBugsTableBody');
    const emptyState = document.getElementById('qaBugsEmptyState');
    const badgeCount = document.getElementById('qaRegistryCountBadge');

    const search = document.getElementById('qaBugSearchInput')?.value.trim() || '';
    const moduleFilter = document.getElementById('qaBugFilterModule')?.value || '';
    const severityFilter = document.getElementById('qaBugFilterSeverity')?.value || '';
    const statusFilter = document.getElementById('qaBugFilterStatus')?.value || '';

    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (moduleFilter) params.append('module', moduleFilter);
    if (severityFilter) params.append('severity', severityFilter);
    if (statusFilter) params.append('status', statusFilter);

    try {
        const res = await fetchApi(`/bugs?${params.toString()}`);
        if (!res.ok) throw new Error('Failed to load defects');
        const bugs = await res.json();
        state.bugs = bugs;

        if (badgeCount) {
            badgeCount.textContent = `${bugs.length} Defect${bugs.length === 1 ? '' : 's'}`;
        }

        renderBugsTable(bugs);
    } catch (err) {
        console.error('Error loading bugs:', err);
        showToast('Error syncing defect registry: ' + err.message, 'danger');
    }
}

function renderBugsTable(bugs) {
    const tableBody = document.getElementById('qaBugsTableBody');
    const emptyState = document.getElementById('qaBugsEmptyState');
    if (!tableBody) return;

    if (!bugs || bugs.length === 0) {
        tableBody.innerHTML = '';
        if (emptyState) emptyState.classList.remove('hidden');
        return;
    }

    if (emptyState) emptyState.classList.add('hidden');

    tableBody.innerHTML = bugs.map(b => {
        const bugCode = b.bug_id || ('BUG-' + String(b.id).padStart(3, '0'));
        const severityClass = `badge-severity-${(b.severity || 'medium').toLowerCase()}`;
        const rawStatus = (b.status || 'open').toLowerCase();
        const statusSlug = rawStatus.replace(/[\s_]+/g, '_');
        const statusClass = `badge-status-${statusSlug}`;
        const statusLabel = rawStatus.replace(/[_]+/g, ' ').toUpperCase();
        const severityLabel = (b.severity || 'medium').toUpperCase();

        return `
            <tr>
                <td>
                    <span class="bug-id-tag">${escapeHtml(bugCode)}</span>
                </td>
                <td>
                    <div style="font-weight:600; color:var(--text-primary); margin-bottom:0.15rem;">
                        ${escapeHtml(b.title)}
                    </div>
                    <div style="font-size:0.75rem; color:var(--text-muted); display:flex; align-items:center; gap:0.4rem;">
                        <span class="badge badge-neutral" style="font-size:0.7rem; padding:0.1rem 0.4rem;">${escapeHtml(b.module || 'System')}</span>
                        ${b.assigned_to ? `<span>&bull; Assigned: <strong>${escapeHtml(b.assigned_to)}</strong></span>` : ''}
                    </div>
                </td>
                <td>
                    <span class="badge ${severityClass}">${severityLabel}</span>
                </td>
                <td>
                    <span class="badge ${statusClass}">${statusLabel}</span>
                </td>
                <td>
                    <span style="font-size:0.83rem; color:var(--text-secondary);">${escapeHtml(b.reported_by || 'Staff')}</span>
                </td>
                <td>
                    <span style="font-size:0.8rem; color:var(--text-muted);">${formatDate(b.created_at)}</span>
                </td>
                <td class="text-right">
                    <button class="btn btn-outline btn-sm" onclick="openEditBugModal(${b.id})" title="View Details / Update Resolution">
                        <i data-lucide="edit-3"></i>
                        <span>Resolve</span>
                    </button>
                </td>
            </tr>
        `;
    }).join('');

    if (window.lucide) window.lucide.createIcons();
}

window.openEditBugModal = function(bugId) {
    const bug = state.bugs.find(b => b.id === bugId);
    if (!bug) return;

    const bugCode = bug.bug_id || ('BUG-' + String(bug.id).padStart(3, '0'));
    const idInput = document.getElementById('editBugId');
    const codeBadge = document.getElementById('editBugCodeBadge');
    const createdBadge = document.getElementById('editBugCreatedBadge');
    const titleDisplay = document.getElementById('editBugTitleDisplay');
    const statusSelect = document.getElementById('editBugStatus');
    const severitySelect = document.getElementById('editBugSeverity');
    const assignedInput = document.getElementById('editBugAssignedTo');
    const fixDetailsInput = document.getElementById('editBugFixDetails');

    if (idInput) idInput.value = bug.id;
    if (codeBadge) codeBadge.textContent = `${bugCode} • Module: ${(bug.module || 'general').toUpperCase()}`;
    if (createdBadge) createdBadge.textContent = `Reported: ${formatDate(bug.created_at)} by ${bug.reported_by || 'Staff'}`;
    if (titleDisplay) titleDisplay.textContent = bug.title;
    if (statusSelect) statusSelect.value = (bug.status || 'open').toLowerCase().replace(/\s+/g, '_');
    if (severitySelect) severitySelect.value = (bug.severity || 'medium').toLowerCase();
    if (assignedInput) assignedInput.value = bug.assigned_to || '';
    if (fixDetailsInput) fixDetailsInput.value = bug.fix_details || '';

    openModal('editBugModal');
};

async function loadQualitySummary() {
    try {
        const res = await fetchApi('/quality/summary');
        if (!res.ok) return;
        const data = await res.json();
        state.qualitySummary = data;

        const metrics = data.metrics || data.bugs || {};
        const testRun = data.latestTestRun || data.tests || {};
        const logging = data.logging || data.logs || {};

        const kpiTotal = document.getElementById('qaKpiTotalBugs');
        const kpiOpen = document.getElementById('qaKpiOpenCount');
        const kpiRate = document.getElementById('qaKpiResolutionRate');
        const kpiResolved = document.getElementById('qaKpiResolvedCount');
        const kpiCrit = document.getElementById('qaKpiCriticalCount');
        const kpiCritStatus = document.getElementById('qaKpiCriticalStatus');
        const kpiPassRate = document.getElementById('qaKpiTestPassRate');
        const kpiTests = document.getElementById('qaKpiTestsCount');
        const navBugsBadge = document.getElementById('navBugsCount');
        const logStatus = document.getElementById('qaLogFileStatus');

        if (kpiTotal) kpiTotal.textContent = metrics.totalBugs ?? metrics.total ?? 0;
        if (kpiOpen) kpiOpen.textContent = `${metrics.openBugs ?? metrics.open ?? 0} Open`;
        if (kpiRate) kpiRate.textContent = `${metrics.resolutionRate ?? 100}%`;
        if (kpiResolved) kpiResolved.textContent = `${metrics.resolvedBugs ?? metrics.resolved ?? 0} Resolved`;
        if (kpiCrit) kpiCrit.textContent = metrics.criticalBugs ?? metrics.critical ?? 0;
        if (kpiCritStatus) kpiCritStatus.textContent = `${metrics.criticalOpen ?? 0} Blocking`;

        if (kpiPassRate) {
            kpiPassRate.textContent = testRun.total_tests
                ? `${Math.round((testRun.passed_tests / testRun.total_tests) * 100)}%`
                : '—';
        }

        if (kpiTests) {
            kpiTests.textContent = testRun.total_tests
                ? `${testRun.passed_tests}/${testRun.total_tests} passing`
                : 'Run npm test to record';
        }

        const fmeaBadge = document.getElementById('qaFmeaAvgRpnBadge');
        if (fmeaBadge && data.fmeaSummary) {
            fmeaBadge.textContent = `Avg RPN: ${data.fmeaSummary.avgInitialRpn || 0} → ${data.fmeaSummary.avgRevisedRpn || 0}`;
        }

        renderBugDistributionChart(data.bugByModule || []);

        if (navBugsBadge) {
            const openBugs = metrics.openBugs ?? metrics.open ?? 0;
            navBugsBadge.textContent = openBugs;
            navBugsBadge.style.display = openBugs > 0 ? 'inline-flex' : 'none';
        }

        if (logStatus) {
            const sizeBytes = logging.logFileStatus?.errorLogSizeBytes ?? logging.activeLogSizeBytes;
            if (sizeBytes !== undefined) {
                logStatus.textContent = `logs/error.log (${(sizeBytes / 1024).toFixed(1)} KB)`;
            } else {
                logStatus.textContent = 'logs/error.log';
            }
        }
    } catch (err) {
        console.warn('Failed to load quality summary:', err);
    }
}

async function loadErrorLogs() {
    const tableBody = document.getElementById('qaErrorLogsTableBody');
    const emptyNotice = document.getElementById('qaErrorLogsEmpty');
    if (!tableBody) return;

    try {
        const res = await fetchApi('/logs/errors?limit=25');
        if (!res.ok) return;
        const data = await res.json();
        const logs = data.errors || [];
        state.errorLogs = logs;

        if (logs.length === 0) {
            tableBody.innerHTML = '';
            if (emptyNotice) emptyNotice.classList.remove('hidden');
            return;
        }

        if (emptyNotice) emptyNotice.classList.add('hidden');

        tableBody.innerHTML = logs.map(l => {
            const timeStr = l.timestamp ? new Date(l.timestamp).toLocaleTimeString() : '—';
            return `
                <tr>
                    <td><span style="font-family:monospace; font-size:0.75rem;">${escapeHtml(timeStr)}</span></td>
                    <td><span style="font-family:monospace; font-size:0.72rem; color:var(--text-muted);">${escapeHtml(l.requestId || '—')}</span></td>
                    <td><span class="badge badge-neutral">${escapeHtml(l.method || 'GET')} ${escapeHtml(l.url || '/')}</span></td>
                    <td><span class="badge badge-danger">${escapeHtml(l.errorName || 'Error')}</span></td>
                    <td><strong>${escapeHtml(l.statusCode || 500)}</strong></td>
                    <td style="color:var(--text-secondary); max-width:320px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(l.message)}">
                        ${escapeHtml(l.message || '—')}
                    </td>
                </tr>
            `;
        }).join('');
    } catch (err) {
        console.warn('Failed to load error logs:', err);
    }
}

/**
 * Real-time client-side input validator hook (Poka-Yoke UI Feedback)
 */
function bindLiveFormValidation(inputElem, validatorFn, errorMsg) {
    if (!inputElem) return;
    const feedback = inputElem.parentElement ? inputElem.parentElement.querySelector('.validation-feedback') : null;
    inputElem.addEventListener('input', () => {
        const val = inputElem.value.trim();
        if (!val) {
            inputElem.classList.remove('is-valid', 'is-invalid');
            if (feedback) feedback.textContent = '';
            return;
        }
        const isValid = validatorFn(val);
        if (isValid) {
            inputElem.classList.remove('is-invalid');
            inputElem.classList.add('is-valid');
            if (feedback) {
                feedback.textContent = '✓ Valid';
                feedback.className = 'validation-feedback success';
            }
        } else {
            inputElem.classList.remove('is-valid');
            inputElem.classList.add('is-invalid');
            if (feedback) {
                feedback.textContent = errorMsg;
                feedback.className = 'validation-feedback error';
            }
        }
    });
}


// =============================================================================
// 13. AUDIT LOGS & COMPLIANCE CONTROLLER (TQM Q09 & ISO 9001)
// =============================================================================

async function loadAuditLogsData() {
    const tableBody = document.getElementById('qaAuditsTableBody');
    const emptyState = document.getElementById('qaAuditsEmptyState');
    const badgeCount = document.getElementById('qaAuditCountBadge');

    const search = document.getElementById('qaAuditSearchInput')?.value.trim() || '';
    const actionFilter = document.getElementById('qaAuditFilterAction')?.value || '';
    const entityFilter = document.getElementById('qaAuditFilterEntity')?.value || '';

    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (actionFilter) params.append('action', actionFilter);
    if (entityFilter) params.append('entity_type', entityFilter);
    params.append('limit', '100');

    try {
        const res = await fetchApi(`/audit-logs?${params.toString()}`);
        if (!res.ok) throw new Error('Failed to load audit trail');
        const data = await res.json();
        const logs = data.logs || [];
        state.auditLogs = logs;

        if (badgeCount) {
            badgeCount.textContent = `${data.total || logs.length} Record${(data.total || logs.length) === 1 ? '' : 's'}`;
        }

        renderAuditsTable(logs);
    } catch (err) {
        console.error('Error loading audit logs:', err);
        showToast('Error syncing audit trail: ' + err.message, 'danger');
    }
}

function renderAuditsTable(logs) {
    const tableBody = document.getElementById('qaAuditsTableBody');
    const emptyState = document.getElementById('qaAuditsEmptyState');
    if (!tableBody) return;

    if (!logs || logs.length === 0) {
        tableBody.innerHTML = '';
        if (emptyState) emptyState.classList.remove('hidden');
        return;
    }

    if (emptyState) emptyState.classList.add('hidden');

    tableBody.innerHTML = logs.map(l => {
        const timeStr = l.created_at ? new Date(l.created_at).toLocaleString() : '—';
        let actionBadgeClass = 'badge-neutral';
        if (l.action.startsWith('AUTH_')) actionBadgeClass = 'badge-primary';
        else if (l.action.startsWith('BOOK_')) actionBadgeClass = 'badge-success';
        else if (l.action.startsWith('STUDENT_')) actionBadgeClass = 'badge-info';
        else if (l.action.startsWith('BUG_')) actionBadgeClass = 'badge-warning';

        let parsedDetails = l.details;
        if (typeof parsedDetails === 'string') {
            try {
                const obj = JSON.parse(parsedDetails);
                parsedDetails = Object.entries(obj).map(([k, v]) => `${k}: ${v}`).join('; ');
            } catch (_) {}
        }

        return `
            <tr>
                <td><span style="font-family:monospace; font-size:0.75rem;">${escapeHtml(timeStr)}</span></td>
                <td>
                    <div style="font-weight:600;">${escapeHtml(l.user_name || 'System')}</div>
                    <div style="font-size:0.72rem; color:var(--text-muted);">${escapeHtml(l.user_role || 'librarian')}</div>
                </td>
                <td><span class="badge ${actionBadgeClass}">${escapeHtml(l.action)}</span></td>
                <td>
                    <strong>${escapeHtml(l.entity_type || '—')}</strong>
                    ${l.entity_id ? `<span style="font-size:0.75rem; color:var(--text-muted);"> (#${escapeHtml(l.entity_id)})</span>` : ''}
                </td>
                <td style="max-width:300px; font-size:0.8rem; color:var(--text-secondary); word-break:break-word;">
                    ${escapeHtml(parsedDetails || '—')}
                </td>
                <td><span style="font-family:monospace; font-size:0.72rem; color:var(--text-muted);">${escapeHtml(l.ip_address || '127.0.0.1')}</span></td>
            </tr>
        `;
    }).join('');

    if (window.lucide) window.lucide.createIcons();
}

async function loadAuditStats() {
    try {
        const res = await fetchApi('/audit-logs/stats');
        if (!res.ok) return;
        const data = await res.json();

        const kpiTotal = document.getElementById('qaAuditKpiTotal');
        const kpiBooks = document.getElementById('qaAuditKpiBooks');
        const kpiCirc = document.getElementById('qaAuditKpiCirculation');
        const kpiAuth = document.getElementById('qaAuditKpiAuth');
        const navAuditsBadge = document.getElementById('navAuditsCount');

        if (kpiTotal) kpiTotal.textContent = data.total || 0;
        if (navAuditsBadge) {
            navAuditsBadge.textContent = data.total || 0;
            navAuditsBadge.style.display = (data.total && data.total > 0) ? 'inline-flex' : 'none';
        }

        if (data.byEntity && Array.isArray(data.byEntity)) {
            const bookCount = data.byEntity.find(e => e.entity_type === 'book')?.count || 0;
            const issueCount = data.byEntity.find(e => e.entity_type === 'issue')?.count || 0;
            const authCount = (data.byEntity.find(e => e.entity_type === 'librarian')?.count || 0) + (data.byEntity.find(e => e.entity_type === 'session')?.count || 0);

            if (kpiBooks) kpiBooks.textContent = bookCount;
            if (kpiCirc) kpiCirc.textContent = issueCount;
            if (kpiAuth) kpiAuth.textContent = authCount;
        }
    } catch (err) {
        console.warn('Failed to load audit stats:', err);
    }
}

function exportAuditsToCsv() {
    if (!state.auditLogs || state.auditLogs.length === 0) {
        showToast('No audit records available to export.', 'warning');
        return;
    }

    const headers = ['Audit ID', 'Timestamp', 'User Name', 'User Role', 'Action', 'Entity Type', 'Entity ID', 'Details', 'IP Address'];
    const rows = state.auditLogs.map(l => [
        l.id,
        l.created_at,
        `"${escapeCsv(l.user_name || 'System')}"`,
        `"${escapeCsv(l.user_role || 'librarian')}"`,
        `"${escapeCsv(l.action)}"`,
        `"${escapeCsv(l.entity_type || '')}"`,
        `"${escapeCsv(l.entity_id || '')}"`,
        `"${escapeCsv(l.details || '')}"`,
        `"${escapeCsv(l.ip_address || '')}"`
    ]);

    const libName = state.currentUser?.libraryName || 'HS_Library';
    const cleanFileName = `${libName.replace(/\s+/g, '_')}_Audit_Trail_${new Date().toISOString().split('T')[0]}.csv`;
    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    downloadFile(csvContent, cleanFileName, 'text/csv;charset=utf-8;');
    showToast('Audit compliance trail exported to CSV.', 'success');
}

// =============================================================================
// 14. EXTENDED PLATFORM FEATURES: RBAC, REVIEWS, BARCODES, PORTAL, RESERVATIONS,
//     FINES, FMEA, NOTIFICATIONS, USERS, SUPER ADMIN, BACKUP & PRINT
// =============================================================================

function getNormalizedRole() {
    const raw = (state.currentUser?.role || 'librarian').toLowerCase();
    if (raw === 'admin' || raw === 'owner') return 'library_owner';
    return raw;
}

function isTabAllowedForRole(tabId) {
    const btn = document.querySelector(`.sidebar-nav .nav-item[data-tab="${tabId}"]`);
    if (!btn) return true;
    const rolesAttr = btn.getAttribute('data-roles');
    if (!rolesAttr) return true;
    return rolesAttr.split(',').map(s => s.trim()).includes(getNormalizedRole());
}

function applyRoleUI() {
    const role = getNormalizedRole();
    document.querySelectorAll('[data-roles]').forEach(el => {
        const allowed = el.getAttribute('data-roles').split(',').map(s => s.trim());
        el.classList.toggle('role-hidden', !allowed.includes(role));
    });
    return role;
}

function initExtendedPlatformFeatures() {
    // Notifications Bell Toggle
    const bellBtn = document.getElementById('notifBellBtn');
    const panel = document.getElementById('notifPanel');
    if (bellBtn && panel) {
        bellBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            panel.classList.toggle('open');
            if (panel.classList.contains('open')) loadNotifications();
        });
        document.addEventListener('click', (e) => {
            if (!panel.contains(e.target) && e.target !== bellBtn) panel.classList.remove('open');
        });
    }

    const sendRemindersBtn = document.getElementById('notifSendOverdueBtn');
    if (sendRemindersBtn) {
        sendRemindersBtn.addEventListener('click', sendOverdueReminders);
    }

    // Print Report PDF
    const printReportBtn = document.getElementById('printReportBtn');
    if (printReportBtn) {
        printReportBtn.addEventListener('click', () => window.print());
    }

    // Book Review Submit
    const addReviewForm = document.getElementById('addReviewForm');
    if (addReviewForm) {
        addReviewForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!state.activeDetailBookId) return;
            const rating = Number(document.getElementById('reviewRatingSelect')?.value || 5);
            const comment = document.getElementById('reviewCommentInput')?.value.trim() || '';
            try {
                const res = await fetchApi(`/books/${state.activeDetailBookId}/reviews`, {
                    method: 'POST',
                    body: JSON.stringify({ rating, review_text: comment, comment })
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to post review');
                document.getElementById('reviewCommentInput').value = '';
                showToast('Book rating submitted!', 'success');
                await loadBookReviews(state.activeDetailBookId);
            } catch (err) {
                showToast(err.message, 'danger');
            }
        });
    }

    // Edit Student Submit
    const editStudentForm = document.getElementById('editStudentForm');
    if (editStudentForm) {
        editStudentForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const id = document.getElementById('editStudentDbId')?.value;
            if (!id) return;
            try {
                const res = await fetchApi(`/students/${id}`, {
                    method: 'PUT',
                    body: JSON.stringify({
                        student_id: document.getElementById('editStudentRollInput')?.value.trim(),
                        name: document.getElementById('editStudentNameInput')?.value.trim(),
                        email: document.getElementById('editStudentEmailInput')?.value.trim(),
                        phone: document.getElementById('editStudentPhoneInput')?.value.trim(),
                        department: document.getElementById('editStudentDeptInput')?.value.trim(),
                        membership_status: document.getElementById('editStudentStatusSelect')?.value || 'active',
                        reading_goal_books: Number(document.getElementById('editStudentGoalInput')?.value || 12)
                    })
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to update student');
                showToast('Student profile updated!', 'success');
                closeModal('editStudentModal');
                await loadStudentsData();
            } catch (err) {
                showToast(err.message, 'danger');
            }
        });
    }

    // Student Goal Form
    const studentGoalForm = document.getElementById('studentGoalForm');
    if (studentGoalForm) {
        studentGoalForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const target = Number(document.getElementById('spGoalInput')?.value || 12);
            try {
                const res = await fetchApi('/student/reading-goal', {
                    method: 'PUT',
                    body: JSON.stringify({ reading_goal_books: target })
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to update goal');
                showToast(`Reading goal updated to ${target} books!`, 'success');
                await loadStudentPortal();
            } catch (err) {
                showToast(err.message, 'danger');
            }
        });
    }

    // Create Reservation Form
    const createResForm = document.getElementById('createReservationForm');
    if (createResForm) {
        createResForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const student_id = document.getElementById('resStudentSelect')?.value;
            const book_id = document.getElementById('resBookSelect')?.value;
            if (!book_id) return showToast('Please select a book.', 'warning');
            try {
                const payload = { book_id: Number(book_id) };
                if (student_id) payload.student_id = Number(student_id);
                const res = await fetchApi('/reservations', { method: 'POST', body: JSON.stringify(payload) });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to reserve book');
                showToast('Book reservation queued successfully!', 'success');
                await loadReservationsData();
            } catch (err) {
                showToast(err.message, 'danger');
            }
        });
    }

    // Refresh Buttons
    document.getElementById('refreshStudentPortalBtn')?.addEventListener('click', loadStudentPortal);
    document.getElementById('refreshReservationsBtn')?.addEventListener('click', loadReservationsData);
    document.getElementById('refreshFinesBtn')?.addEventListener('click', loadFinesData);
    document.getElementById('refreshSuperAdminBtn')?.addEventListener('click', loadSuperAdminOverview);
    document.getElementById('exportFinesCsvBtn')?.addEventListener('click', exportFinesToCsv);
    document.getElementById('exportFmeaCsvBtn')?.addEventListener('click', exportFmeaToCsv);

    // FMEA Modal & Live RPN Preview
    const openFmeaBtn = document.getElementById('openAddFmeaModalBtn');
    if (openFmeaBtn) {
        openFmeaBtn.addEventListener('click', () => openFmeaModal());
    }
    ['fmeaSeverity', 'fmeaOccurrence', 'fmeaDetection', 'fmeaNewSeverity', 'fmeaNewOccurrence', 'fmeaNewDetection'].forEach(id => {
        document.getElementById(id)?.addEventListener('input', updateFmeaRpnPreviews);
    });
    const fmeaForm = document.getElementById('fmeaForm');
    if (fmeaForm) {
        fmeaForm.addEventListener('submit', saveFmeaForm);
    }

    // Staff Users Modal
    document.getElementById('openAddUserModalBtn')?.addEventListener('click', () => openModal('addUserModal'));
    document.getElementById('addUserForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            const res = await fetchApi('/users', {
                method: 'POST',
                body: JSON.stringify({
                    name: document.getElementById('newUserName')?.value.trim(),
                    email: document.getElementById('newUserEmail')?.value.trim(),
                    role: document.getElementById('newUserRole')?.value,
                    password: document.getElementById('newUserPassword')?.value
                })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to create staff account');
            showToast('Staff member added!', 'success');
            e.target.reset();
            closeModal('addUserModal');
            await loadUsersData();
        } catch (err) {
            showToast(err.message, 'danger');
        }
    });

    // Save Library Policies & JSON Backup
    document.getElementById('saveSettingsBtn')?.addEventListener('click', saveLibrarySettings);
    document.getElementById('downloadBackupBtn')?.addEventListener('click', downloadLibraryBackup);
}

function renderBookBarcodeSvg(code) {
    const container = document.getElementById('detailBookBarcodeSvg');
    const textEl = document.getElementById('detailBookBarcodeCode');
    if (!container || !textEl) return;
    textEl.textContent = code;
    let bars = '';
    let x = 2;
    for (let i = 0; i < code.length; i++) {
        const val = code.charCodeAt(i);
        const w1 = (val % 3) + 1;
        const w2 = ((val >> 2) % 2) + 1;
        bars += `<rect x="${x}" y="0" width="${w1}" height="34" fill="#0F172A" />`;
        x += w1 + w2 + 1;
        bars += `<rect x="${x}" y="0" width="${w2}" height="34" fill="#0F172A" />`;
        x += w2 + 2;
    }
    container.innerHTML = `<svg viewBox="0 0 ${Math.max(x + 2, 120)} 36" width="100%" height="36" aria-label="Book Barcode">${bars}</svg>`;
}

async function loadBookReviews(bookId) {
    const listEl = document.getElementById('detailReviewsList');
    const summaryEl = document.getElementById('detailReviewsSummary');
    if (!listEl || !summaryEl) return;
    try {
        const res = await fetchApi(`/books/${bookId}/reviews`);
        if (!res.ok) return;
        const data = await res.json();
        summaryEl.textContent = data.count > 0 ? `${data.averageRating} / 5 (${data.count} review${data.count === 1 ? '' : 's'})` : 'No ratings yet';
        if (!data.reviews || data.reviews.length === 0) {
            listEl.innerHTML = '<p class="text-muted text-xs m-0">No reader reviews yet. Be the first to rate this book.</p>';
            return;
        }
        listEl.innerHTML = data.reviews.map(r => `
            <div style="padding:0.45rem 0; border-bottom:1px solid var(--border-color);">
                <div class="flex-between">
                    <strong>${escapeHtml(r.reviewer_name || 'Member')}</strong>
                    <span style="color:#D97706;">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span>
                </div>
                ${(r.review_text || r.comment) ? `<div class="text-secondary text-xs mt-1">${escapeHtml(r.review_text || r.comment)}</div>` : ''}
            </div>
        `).join('');
    } catch (_) {}
}

window.openEditStudentModal = function(studentId) {
    const s = state.students.find(x => x.id === studentId);
    if (!s) return;
    document.getElementById('editStudentDbId').value = s.id;
    document.getElementById('editStudentRollInput').value = s.student_id || '';
    document.getElementById('editStudentNameInput').value = s.name || '';
    document.getElementById('editStudentEmailInput').value = s.email || '';
    document.getElementById('editStudentPhoneInput').value = s.phone || '';
    document.getElementById('editStudentDeptInput').value = s.department || '';
    document.getElementById('editStudentStatusSelect').value = s.membership_status || 'active';
    document.getElementById('editStudentGoalInput').value = s.reading_goal_books || 12;
    openModal('editStudentModal');
};

window.toggleStudentStatus = async function(studentId, nextStatus) {
    try {
        const res = await fetchApi(`/students/${studentId}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ membership_status: nextStatus })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to update status');
        showToast(`Student marked ${nextStatus}.`, 'success');
        await loadStudentsData();
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

window.renewLoan = async function(issueId) {
    try {
        const res = await fetchApi(`/issues/${issueId}/renew`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Unable to renew loan');
        showToast(data.message || 'Loan renewed successfully!', 'success');
        await Promise.all([loadActiveLoans(), loadIssuesData(), loadStatsData()]);
        if (state.currentTab === 'student-portal') await loadStudentPortal();
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

window.quickReserveBook = async function(bookId) {
    if (getNormalizedRole() !== 'student') {
        switchTab('reservations');
        const sel = document.getElementById('resBookSelect');
        if (sel) sel.value = String(bookId);
        return;
    }
    try {
        const res = await fetchApi('/reservations', {
            method: 'POST',
            body: JSON.stringify({ book_id: Number(bookId) })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to reserve book');
        showToast('Book reserved in queue!', 'success');
        await loadNotifications();
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

async function loadStudentPortal() {
    try {
        const [portalRes, recsRes] = await Promise.all([
            fetchApi('/student/portal'),
            fetchApi('/recommendations')
        ]);
        if (!portalRes.ok) {
            const err = await portalRes.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to load portal');
        }
        const data = await portalRes.json();
        document.getElementById('spActiveCount').textContent = (data.activeLoans || []).length;
        document.getElementById('spCompletedCount').textContent = data.goal?.completed || 0;
        document.getElementById('spReservationCount').textContent = (data.reservations || []).filter(r => ['pending', 'notified', 'active'].includes(r.status)).length;
        const pendingTotal = (data.fines || []).filter(f => f.status === 'pending').reduce((sum, f) => sum + Number(f.amount || 0), 0);
        document.getElementById('spPendingFines').textContent = `₹${pendingTotal.toFixed(0)}`;

        const target = Math.max(1, Number(data.goal?.target || 12));
        const completed = Number(data.goal?.completed || 0);
        const pct = Math.min(100, Math.round((completed / target) * 100));
        document.getElementById('spGoalProgressLabel').textContent = `${completed} / ${target} Books`;
        document.getElementById('spGoalPercentBadge').textContent = `${pct}%`;
        document.getElementById('spGoalProgressBar').style.width = `${pct}%`;
        document.getElementById('spGoalInput').value = target;

        const tbody = document.getElementById('spLoansTbody');
        const emptyEl = document.getElementById('spLoansEmptyState');
        const combined = [...(data.activeLoans || []), ...(data.readingHistory || [])];
        if (tbody) {
            if (combined.length === 0) {
                tbody.innerHTML = '';
                emptyEl?.classList.remove('hidden');
            } else {
                emptyEl?.classList.add('hidden');
                tbody.innerHTML = combined.map(l => `
                    <tr>
                        <td><strong>${escapeHtml(l.book_title)}</strong></td>
                        <td>${escapeHtml(l.book_author || '')}</td>
                        <td>${formatDate(l.issue_date)}</td>
                        <td>${formatDate(l.due_date)}</td>
                        <td><span class="badge ${l.return_date ? 'badge-success' : 'badge-warning'}">${l.return_date ? 'Returned' : 'Active'}</span></td>
                        <td>${!l.return_date ? `<button class="btn btn-outline btn-xs" onclick="renewLoan(${l.id})">Renew</button>` : '—'}</td>
                    </tr>
                `).join('');
            }
        }

        if (recsRes.ok) {
            const recsData = await recsRes.json();
            const grid = document.getElementById('studentRecsGrid');
            if (grid) {
                const list = recsData.recommendations || [];
                grid.innerHTML = list.length === 0
                    ? '<p class="text-sm text-muted">No recommendations available yet.</p>'
                    : `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:0.75rem;">${list.map(b => `
                        <div style="padding:0.75rem;border:1px solid var(--border-color);border-radius:var(--radius-md);cursor:pointer;" onclick="openBookDetailsModal(${b.id})">
                            <strong style="display:block;font-size:0.86rem;">${escapeHtml(b.title)}</strong>
                            <span class="text-xs text-muted">${escapeHtml(b.author)} &bull; ${escapeHtml(b.category)}</span>
                        </div>
                    `).join('')}</div>`;
            }
        }
    } catch (err) {
        showToast(err.message, 'danger');
    }
}

async function loadReservationsData() {
    try {
        const stuGroup = document.getElementById('resStudentSelectGroup');
        const stuSelect = document.getElementById('resStudentSelect');
        const bookSelect = document.getElementById('resBookSelect');
        const role = getNormalizedRole();
        if (stuGroup) stuGroup.classList.toggle('hidden', role === 'student');

        const [resResp, booksResp, stuResp] = await Promise.all([
            fetchApi('/reservations'),
            state.books.length ? Promise.resolve(null) : fetchApi('/books'),
            role !== 'student' && !state.students.length ? fetchApi('/students') : Promise.resolve(null)
        ]);
        if (booksResp?.ok) state.books = await booksResp.json();
        if (stuResp?.ok) state.students = await stuResp.json();

        if (stuSelect && role !== 'student') {
            stuSelect.innerHTML = state.students.map(s => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.student_id)})</option>`).join('');
        }
        if (bookSelect) {
            bookSelect.innerHTML = state.books.map(b => `<option value="${b.id}">${escapeHtml(b.title)} (${escapeHtml(b.status)})</option>`).join('');
        }

        const rawRes = resResp && resResp.ok ? await resResp.json() : [];
        const list = Array.isArray(rawRes) ? rawRes : (rawRes.reservations || []);
        state.reservations = list;
        const badge = document.getElementById('navReservationsCount');
        const activeStatuses = ['pending', 'notified', 'active'];
        const activeCount = list.filter(r => activeStatuses.includes(r.status)).length;
        if (badge) badge.textContent = activeCount;

        const tbody = document.getElementById('reservationsTbody');
        const emptyEl = document.getElementById('reservationsEmptyState');
        if (!tbody) return;
        if (list.length === 0) {
            tbody.innerHTML = '';
            emptyEl?.classList.remove('hidden');
            return;
        }
        emptyEl?.classList.add('hidden');
        tbody.innerHTML = list.map(r => {
            const isOpen = activeStatuses.includes(r.status);
            return `
            <tr>
                <td>#${r.id}</td>
                <td><strong>${escapeHtml(r.book_title)}</strong></td>
                <td>${escapeHtml(r.student_name)} (${escapeHtml(r.student_code)})</td>
                <td>${formatDate(r.reserved_at)}</td>
                <td><span class="badge ${isOpen ? 'badge-primary' : (r.status === 'fulfilled' ? 'badge-success' : 'badge-neutral')}">${escapeHtml(r.status.toUpperCase())}</span></td>
                <td>${isOpen ? `<button class="btn btn-outline btn-xs" onclick="cancelReservation(${r.id})">Cancel</button>` : '—'}</td>
            </tr>
        `;
        }).join('');
    } catch (err) {
        showToast(err.message, 'danger');
    }
}

window.cancelReservation = async function(id) {
    try {
        const res = await fetchApi(`/reservations/${id}/cancel`, { method: 'PUT' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to cancel reservation');
        showToast('Reservation cancelled.', 'info');
        await loadReservationsData();
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

async function loadFinesData() {
    try {
        const res = await fetchApi('/fines');
        if (!res.ok) throw new Error('Failed to load fines');
        const rawFines = await res.json();
        const fines = Array.isArray(rawFines) ? rawFines : (rawFines.fines || []);
        state.fines = fines;

        const pending = fines.filter(f => f.status === 'pending').reduce((s, f) => s + Number(f.amount || 0), 0);
        const collected = fines.filter(f => f.status === 'paid').reduce((s, f) => s + Number(f.amount || 0), 0);
        document.getElementById('fineKpiPending').textContent = `₹${pending.toFixed(0)}`;
        document.getElementById('fineKpiCollected').textContent = `₹${collected.toFixed(0)}`;

        const navCount = document.getElementById('navFinesCount');
        if (navCount) navCount.textContent = fines.filter(f => f.status === 'pending').length;

        const tbody = document.getElementById('finesTbody');
        const emptyEl = document.getElementById('finesEmptyState');
        if (!tbody) return;
        if (fines.length === 0) {
            tbody.innerHTML = '';
            emptyEl?.classList.remove('hidden');
            return;
        }
        emptyEl?.classList.add('hidden');
        const isStaff = getNormalizedRole() !== 'student';
        tbody.innerHTML = fines.map(f => `
            <tr>
                <td>#${f.id}</td>
                <td>${escapeHtml(f.student_name)} (${escapeHtml(f.student_code)})</td>
                <td><strong>${escapeHtml(f.book_title || 'Book')}</strong></td>
                <td><strong>₹${Number(f.amount || 0).toFixed(0)}</strong></td>
                <td><span class="badge ${f.status === 'paid' ? 'badge-success' : (f.status === 'waived' ? 'badge-neutral' : 'badge-danger')}">${escapeHtml(f.status.toUpperCase())}</span></td>
                <td>${escapeHtml(f.reason || '')} <span class="text-xs text-muted">${formatDate(f.created_at)}</span></td>
                <td>${(isStaff && f.status === 'pending') ? `
                    <div class="flex-align-gap">
                        <button class="btn btn-primary btn-xs" onclick="payFine(${f.id})">Mark Paid</button>
                        <button class="btn btn-outline btn-xs" onclick="waiveFine(${f.id})">Waive</button>
                    </div>` : '—'}
                </td>
            </tr>
        `).join('');
    } catch (err) {
        showToast(err.message, 'danger');
    }
}

window.payFine = async function(id) {
    try {
        const res = await fetchApi(`/fines/${id}/pay`, { method: 'POST' });
        if (!res.ok) throw new Error('Failed to pay fine');
        showToast('Fine marked as paid!', 'success');
        await loadFinesData();
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

window.waiveFine = async function(id) {
    try {
        const res = await fetchApi(`/fines/${id}/waive`, { method: 'POST' });
        if (!res.ok) throw new Error('Failed to waive fine');
        showToast('Fine waived.', 'info');
        await loadFinesData();
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

function exportFinesToCsv() {
    if (!state.fines || state.fines.length === 0) return showToast('No fine records to export.', 'warning');
    const rows = state.fines.map(f => [f.id, `"${escapeCsv(f.student_name)}"`, `"${escapeCsv(f.book_title)}"`, f.amount, f.status, `"${escapeCsv(f.reason || '')}"`].join(','));
    downloadFile(['ID,Member,Book,Amount,Status,Reason', ...rows].join('\n'), `Fines_${new Date().toISOString().split('T')[0]}.csv`, 'text/csv;charset=utf-8;');
}

function getRpnClass(rpn) {
    if (rpn >= 150) return 'rpn-critical';
    if (rpn >= 80) return 'rpn-high';
    if (rpn >= 40) return 'rpn-medium';
    return 'rpn-low';
}

function renderBugDistributionChart(bugByModule) {
    const container = document.getElementById('qaBugChartContainer');
    if (!container) return;
    if (!bugByModule || bugByModule.length === 0) {
        container.innerHTML = '<p class="text-sm text-muted m-0">No defect distribution data yet. Report or filter defects below.</p>';
        return;
    }
    const maxCount = Math.max(1, ...bugByModule.map(m => Number(m.count || 0)));
    container.innerHTML = bugByModule.map(m => {
        const count = Number(m.count || 0);
        const pct = Math.round((count / maxCount) * 100);
        return `
            <div style="display:flex;align-items:center;gap:0.75rem;margin-bottom:0.5rem;">
                <span style="width:120px;font-size:0.8rem;font-weight:600;text-transform:capitalize;">${escapeHtml(m.module || 'general')}</span>
                <div style="flex:1;height:10px;background:var(--bg-muted);border-radius:999px;overflow:hidden;">
                    <div style="width:${pct}%;height:100%;background:var(--secondary);border-radius:999px;"></div>
                </div>
                <span style="width:36px;text-align:right;font-size:0.8rem;font-weight:700;">${count}</span>
            </div>
        `;
    }).join('');
}

function updateFmeaRpnPreviews() {
    const s = Number(document.getElementById('fmeaSeverity')?.value || 1);
    const o = Number(document.getElementById('fmeaOccurrence')?.value || 1);
    const d = Number(document.getElementById('fmeaDetection')?.value || 1);
    const ns = Number(document.getElementById('fmeaNewSeverity')?.value || 1);
    const no = Number(document.getElementById('fmeaNewOccurrence')?.value || 1);
    const nd = Number(document.getElementById('fmeaNewDetection')?.value || 1);
    const p1 = document.getElementById('fmeaInitialRpnPreview');
    const p2 = document.getElementById('fmeaRevisedRpnPreview');
    if (p1) p1.textContent = `RPN: ${s * o * d}`;
    if (p2) p2.textContent = `RPN: ${ns * no * nd}`;
}

async function loadFmeaData() {
    try {
        const res = await fetchApi('/fmea');
        if (!res.ok) throw new Error('Failed to load FMEA data');
        const data = await res.json();
        const items = data.items || [];
        state.fmeaItems = items;
        const summary = data.summary || {};

        document.getElementById('fmeaKpiTotal').textContent = summary.total ?? items.length;
        document.getElementById('fmeaKpiInitialRpn').textContent = summary.avgInitialRpn ?? 0;
        document.getElementById('fmeaKpiRevisedRpn').textContent = summary.avgRevisedRpn ?? 0;
        document.getElementById('fmeaKpiReduction').textContent = `${summary.reductionPercent ?? 0}%`;

        const tbody = document.getElementById('fmeaTbody');
        const emptyEl = document.getElementById('fmeaEmptyState');
        if (!tbody) return;
        if (items.length === 0) {
            tbody.innerHTML = '';
            emptyEl?.classList.remove('hidden');
            return;
        }
        emptyEl?.classList.add('hidden');
        tbody.innerHTML = items.map(f => `
            <tr>
                <td><strong>${escapeHtml(f.affected_module)}</strong><div class="text-xs text-muted">${escapeHtml(f.process_name || '')}</div></td>
                <td><strong>${escapeHtml(f.failure_mode)}</strong><div class="text-xs text-muted">${escapeHtml(f.effect || '')}</div></td>
                <td>${f.severity} &times; ${f.occurrence} &times; ${f.detection}</td>
                <td><span class="rpn-badge ${getRpnClass(f.rpn)}">${f.rpn}</span></td>
                <td><span class="text-xs">${escapeHtml(f.mitigation || '—')}</span></td>
                <td><span class="rpn-badge ${getRpnClass(f.revised_rpn || f.rpn)}">${f.revised_rpn || f.rpn}</span></td>
                <td><span class="badge ${f.status === 'mitigated' ? 'badge-success' : 'badge-neutral'}">${escapeHtml((f.status || 'active').toUpperCase())}</span></td>
                <td>
                    <div class="flex-align-gap">
                        <button class="btn btn-outline btn-xs" onclick="openFmeaModal(${f.id})">Edit</button>
                        <button class="btn btn-outline btn-xs text-danger" onclick="deleteFmea(${f.id})">Delete</button>
                    </div>
                </td>
            </tr>
        `).join('');
    } catch (err) {
        showToast(err.message, 'danger');
    }
}

window.openFmeaModal = function(id = null) {
    const existing = id ? (state.fmeaItems || []).find(f => f.id === id) : null;
    document.getElementById('fmeaEditId').value = existing ? existing.id : '';
    document.getElementById('fmeaModuleInput').value = existing ? existing.affected_module : '';
    document.getElementById('fmeaProcessInput').value = existing ? (existing.process_name || '') : '';
    document.getElementById('fmeaFailureModeInput').value = existing ? existing.failure_mode : '';
    document.getElementById('fmeaEffectInput').value = existing ? (existing.effect || '') : '';
    document.getElementById('fmeaCauseInput').value = existing ? (existing.cause || '') : '';
    document.getElementById('fmeaSeverity').value = existing ? existing.severity : 7;
    document.getElementById('fmeaOccurrence').value = existing ? existing.occurrence : 5;
    document.getElementById('fmeaDetection').value = existing ? existing.detection : 4;
    document.getElementById('fmeaNewSeverity').value = existing ? (existing.new_severity || 3) : 3;
    document.getElementById('fmeaNewOccurrence').value = existing ? (existing.new_occurrence || 2) : 2;
    document.getElementById('fmeaNewDetection').value = existing ? (existing.new_detection || 2) : 2;
    document.getElementById('fmeaMitigationInput').value = existing ? (existing.mitigation || '') : '';
    document.getElementById('fmeaStatusSelect').value = existing ? (existing.status || 'active') : 'active';
    updateFmeaRpnPreviews();
    openModal('fmeaModal');
};

async function saveFmeaForm(e) {
    e.preventDefault();
    const id = document.getElementById('fmeaEditId')?.value;
    const payload = {
        affected_module: document.getElementById('fmeaModuleInput')?.value.trim(),
        process_name: document.getElementById('fmeaProcessInput')?.value.trim(),
        failure_mode: document.getElementById('fmeaFailureModeInput')?.value.trim(),
        effect: document.getElementById('fmeaEffectInput')?.value.trim(),
        cause: document.getElementById('fmeaCauseInput')?.value.trim(),
        severity: Number(document.getElementById('fmeaSeverity')?.value),
        occurrence: Number(document.getElementById('fmeaOccurrence')?.value),
        detection: Number(document.getElementById('fmeaDetection')?.value),
        new_severity: Number(document.getElementById('fmeaNewSeverity')?.value),
        new_occurrence: Number(document.getElementById('fmeaNewOccurrence')?.value),
        new_detection: Number(document.getElementById('fmeaNewDetection')?.value),
        mitigation: document.getElementById('fmeaMitigationInput')?.value.trim(),
        status: document.getElementById('fmeaStatusSelect')?.value || 'active'
    };
    try {
        const res = await fetchApi(id ? `/fmea/${id}` : '/fmea', {
            method: id ? 'PUT' : 'POST',
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save FMEA entry');
        showToast('FMEA risk item saved!', 'success');
        closeModal('fmeaModal');
        await loadFmeaData();
    } catch (err) {
        showToast(err.message, 'danger');
    }
}

window.deleteFmea = async function(id) {
    try {
        const res = await fetchApi(`/fmea/${id}`, { method: 'DELETE' });
        if (!res.ok) throw new Error('Failed to delete FMEA item');
        showToast('FMEA item removed.', 'info');
        await loadFmeaData();
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

function exportFmeaToCsv() {
    if (!state.fmeaItems || state.fmeaItems.length === 0) return showToast('No FMEA records to export.', 'warning');
    const rows = state.fmeaItems.map(f => [`"${escapeCsv(f.affected_module)}"`, `"${escapeCsv(f.failure_mode)}"`, f.severity, f.occurrence, f.detection, f.rpn, `"${escapeCsv(f.mitigation || '')}"`, f.revised_rpn || f.rpn, f.status].join(','));
    downloadFile(['Module,Failure Mode,S,O,D,Initial RPN,Mitigation,Residual RPN,Status', ...rows].join('\n'), `FMEA_RPN_${new Date().toISOString().split('T')[0]}.csv`, 'text/csv;charset=utf-8;');
}

async function loadUsersData() {
    try {
        const res = await fetchApi('/users');
        if (!res.ok) throw new Error('Failed to load users');
        const rawUsers = await res.json();
        const users = Array.isArray(rawUsers) ? rawUsers : (rawUsers.users || []);
        const tbody = document.getElementById('usersTbody');
        if (!tbody) return;
        tbody.innerHTML = users.map(u => {
            const active = Number(u.is_active ?? 1) === 1;
            return `
                <tr>
                    <td>#${u.id}</td>
                    <td><strong>${escapeHtml(u.name)}</strong></td>
                    <td>${escapeHtml(u.email)}</td>
                    <td><span class="badge badge-primary">${escapeHtml(u.role)}</span></td>
                    <td><span class="badge ${active ? 'badge-success' : 'badge-danger'}">${active ? 'Active' : 'Suspended'}</span></td>
                    <td>${u.last_login_at ? formatDate(u.last_login_at) : '—'}</td>
                    <td><button class="btn btn-outline btn-xs" onclick="toggleUserStatus(${u.id}, ${active ? 0 : 1})">${active ? 'Deactivate' : 'Activate'}</button></td>
                </tr>
            `;
        }).join('');
    } catch (err) {
        showToast(err.message, 'danger');
    }
}

window.toggleUserStatus = async function(id, isActive) {
    try {
        const res = await fetchApi(`/users/${id}/status`, { method: 'PATCH', body: JSON.stringify({ is_active: Boolean(isActive) }) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to update account');
        showToast('Account status updated.', 'success');
        await loadUsersData();
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

async function loadSuperAdminOverview() {
    try {
        const res = await fetchApi('/admin/overview');
        if (!res.ok) throw new Error('Failed to load Super Admin overview');
        const data = await res.json();
        document.getElementById('saTotalLibraries').textContent = data.kpis?.totalLibraries ?? 0;
        document.getElementById('saActiveLibraries').textContent = data.kpis?.activeLibraries ?? 0;
        document.getElementById('saTotalUsers').textContent = data.kpis?.totalUsers ?? 0;
        document.getElementById('saTotalBooks').textContent = data.kpis?.totalBooks ?? 0;

        const tbody = document.getElementById('superLibrariesTbody');
        if (tbody) {
            tbody.innerHTML = (data.libraries || []).map(l => {
                const isAct = (l.status || 'active') === 'active';
                return `
                    <tr>
                        <td>#${l.id}</td>
                        <td><strong>${escapeHtml(l.name)}</strong></td>
                        <td>${l.user_count}</td>
                        <td>${l.book_count}</td>
                        <td>${l.student_count}</td>
                        <td><span class="badge ${isAct ? 'badge-success' : 'badge-danger'}">${escapeHtml((l.status || 'active').toUpperCase())}</span></td>
                        <td><button class="btn btn-outline btn-xs" onclick="toggleLibraryStatus(${l.id}, '${isAct ? 'suspended' : 'active'}')">${isAct ? 'Suspend' : 'Activate'}</button></td>
                    </tr>
                `;
            }).join('');
        }
    } catch (err) {
        showToast(err.message, 'danger');
    }
}

window.toggleLibraryStatus = async function(id, status) {
    try {
        const res = await fetchApi(`/admin/libraries/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to toggle library status');
        showToast(`Library marked ${status}.`, 'success');
        await loadSuperAdminOverview();
    } catch (err) {
        showToast(err.message, 'danger');
    }
};

async function loadLibrarySettings() {
    try {
        const res = await fetchApi('/settings');
        if (!res.ok) return;
        const raw = await res.json();
        const s = raw.settings || raw;
        state.loanDays = Number(s.default_loan_days || 14);
        localStorage.setItem('hslibrary_loan_days', String(state.loanDays));
        const loanEl = document.getElementById('settingLoanDays');
        const rateEl = document.getElementById('settingDailyFineRate');
        const graceEl = document.getElementById('settingGraceDays');
        const maxBkEl = document.getElementById('settingMaxBooks');
        const maxRnEl = document.getElementById('settingMaxRenewals');
        if (loanEl) loanEl.value = String(s.default_loan_days || 14);
        if (rateEl) rateEl.value = s.daily_fine_rate ?? 5;
        if (graceEl) graceEl.value = s.grace_period_days ?? 0;
        if (maxBkEl) maxBkEl.value = s.max_books_per_student ?? 5;
        if (maxRnEl) maxRnEl.value = s.max_renewals ?? 2;
    } catch (_) {}
}

async function saveLibrarySettings() {
    try {
        const payload = {
            default_loan_days: Number(document.getElementById('settingLoanDays')?.value || 14),
            daily_fine_rate: Number(document.getElementById('settingDailyFineRate')?.value || 5),
            grace_period_days: Number(document.getElementById('settingGraceDays')?.value || 0),
            max_books_per_student: Number(document.getElementById('settingMaxBooks')?.value || 5),
            max_renewals: Number(document.getElementById('settingMaxRenewals')?.value || 2)
        };
        const res = await fetchApi('/settings', { method: 'PUT', body: JSON.stringify(payload) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save settings');
        state.loanDays = payload.default_loan_days;
        localStorage.setItem('hslibrary_loan_days', String(state.loanDays));
        showToast('Library circulation policies saved to database!', 'success');
    } catch (err) {
        showToast(err.message, 'danger');
    }
}

async function downloadLibraryBackup() {
    try {
        const res = await fetchApi('/admin/backup');
        if (!res.ok) throw new Error('Failed to export backup');
        const data = await res.json();
        downloadFile(JSON.stringify(data, null, 2), `HS_Library_Backup_${new Date().toISOString().split('T')[0]}.json`, 'application/json;charset=utf-8;');
        showToast('Database snapshot exported successfully.', 'success');
    } catch (err) {
        showToast(err.message, 'danger');
    }
}

async function loadNotifications() {
    try {
        const res = await fetchApi('/notifications');
        if (!res.ok) return;
        const data = await res.json();
        const badge = document.getElementById('notifCountBadge');
        const listEl = document.getElementById('notifList');
        const items = data.notifications || [];
        const unread = data.unreadCount !== undefined ? Number(data.unreadCount) : items.filter(n => !n.is_read).length;
        if (badge) {
            badge.textContent = unread;
            badge.classList.toggle('hidden', unread === 0);
        }
        if (listEl) {
            if (items.length === 0) {
                listEl.innerHTML = '<div class="p-4 text-center text-muted text-sm">No notifications yet.</div>';
                return;
            }
            listEl.innerHTML = items.map(n => `
                <div class="notif-item ${n.is_read ? '' : 'unread'}" onclick="markNotifRead(${n.id})">
                    <strong>${escapeHtml(n.title)}</strong>
                    <div class="text-xs text-secondary mt-1">${escapeHtml(n.message)}</div>
                    <div class="text-xs text-muted mt-1">${formatDate(n.created_at)}</div>
                </div>
            `).join('');
        }
    } catch (_) {}
}

window.markNotifRead = async function(id) {
    try {
        await fetchApi(`/notifications/${id}/read`, { method: 'PUT' });
        await loadNotifications();
    } catch (_) {}
};

async function sendOverdueReminders() {
    try {
        const res = await fetchApi('/notifications/overdue-reminders', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to generate reminders');
        showToast(data.message || 'Reminders generated.', 'success');
        await loadNotifications();
    } catch (err) {
        showToast(err.message, 'danger');
    }
}
