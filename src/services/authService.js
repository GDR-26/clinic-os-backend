/**
 * ============================================================
 * FILE: src/services/authService.js
 * PURPOSE: All authentication business logic
 *
 * WHY THIS FILE EXISTS:
 * Controllers should only handle HTTP requests/responses.
 * Business logic (like password hashing, token generation)
 * belongs in service files.
 *
 * This separation means:
 * - Easier to test each function independently
 * - Logic can be reused across multiple controllers
 * - Code is cleaner and easier to understand
 *
 * FUNCTIONS:
 * - loginUser: Validates credentials, returns JWT
 * - refreshToken: Issues new JWT using refresh token
 * - logoutUser: Invalidates refresh token
 * - requestPasswordReset: Sends reset email
 * - resetPassword: Updates password with reset token
 * ============================================================
 */

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const supabase = require("../config/supabase");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const emailService = require("./emailService");

// ─────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────
const MAX_FAILED_ATTEMPTS = 5;          // Lock account after 5 failures
const LOCK_DURATION_MINUTES = 30;        // Lock for 30 minutes
const RESET_TOKEN_EXPIRES_HOURS = 1;     // Password reset link valid for 1 hour

// One answer for every failed login. A different text for "no such email", "wrong password" or
// "locked" would tell a stranger which email addresses have an account.
const LOGIN_FAILED = `Invalid email or password. After ${MAX_FAILED_ATTEMPTS} wrong tries an account is locked for ${LOCK_DURATION_MINUTES} minutes. You can also reset your password.`;
// Compared when there is no account (or it is locked), so the answer takes as long as a real check.
const NOBODYS_HASH = bcrypt.hashSync(uuidv4(), 12);

// A refresh token is "<row id>.<secret>": the id finds ONE row, so ONE hash is compared.
// Before, a request without a login compared the hashes of everybody's sessions (about 70 ms each).
const REFRESH_TOKEN = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const readRefreshToken = (value) => {
  const m = typeof value === "string" ? REFRESH_TOKEN.exec(value) : null;
  return m ? { id: m[1], secret: m[2] } : null;
};

/** Saves a new session and returns the token for the app. Only the secret's hash is stored. */
const newRefreshToken = async (userId) => {
  const id = uuidv4();
  const secret = uuidv4();
  const days = parseInt(process.env.REFRESH_TOKEN_EXPIRES_DAYS || 30);
  await supabase.from("refresh_tokens").insert({
    id,
    user_id: userId,
    token_hash: await bcrypt.hash(secret, 10),
    expires_at: new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString(),
    created_at: new Date().toISOString(),
  });
  return `${id}.${secret}`;
};

/**
 * loginUser - Validates credentials and issues JWT tokens
 *
 * @param {string} email - User's email
 * @param {string} password - Plain text password
 * @param {string} ipAddress - Request IP for audit log
 * @returns {{ user, accessToken, refreshToken }} on success
 */
const loginUser = async (email, password, ipAddress) => {
  // ── Step 1: Find user by email ──
  const cleanEmail = email.toLowerCase().trim();

  const { data: user, error: userError } = await supabase
    .from("users")
    .select("*")
    .eq("email", cleanEmail)
    .single();

  if (userError || !user) {
    await createAuditLog({
      action: AUDIT_ACTIONS.LOGIN_FAILED,
      details: { email, reason: "user_not_found" },
      ipAddress,
    });
    await bcrypt.compare(password, NOBODYS_HASH);
    throw new Error(LOGIN_FAILED);
  }

  // ── Step 2: Locked (too many failed attempts)? Same answer as a wrong password ──
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    await createAuditLog({
      action: AUDIT_ACTIONS.LOGIN_FAILED,
      userId: user.id,
      clinicId: user.clinic_id,
      details: { reason: "account_locked" },
      ipAddress,
    });
    await bcrypt.compare(password, NOBODYS_HASH);
    throw new Error(LOGIN_FAILED);
  }

  // ── Step 3: Verify password ──
  const isPasswordValid = await bcrypt.compare(password, user.password_hash);

  if (!isPasswordValid) {
    // Increment failed attempts
    const newFailedAttempts = (user.failed_attempts || 0) + 1;
    const updates = { failed_attempts: newFailedAttempts };

    // Lock account if max attempts reached
    if (newFailedAttempts >= MAX_FAILED_ATTEMPTS) {
      const lockUntil = new Date(Date.now() + LOCK_DURATION_MINUTES * 60000);
      updates.locked_until = lockUntil.toISOString();

      // Log account lockout
      await createAuditLog({
        action: AUDIT_ACTIONS.ACCOUNT_LOCKED,
        userId: user.id,
        clinicId: user.clinic_id,
        details: { failedAttempts: newFailedAttempts },
        ipAddress,
      });
    }

    // Update failed attempts in database
    await supabase.from("users").update(updates).eq("id", user.id);

    // Log failed login
    await createAuditLog({
      action: AUDIT_ACTIONS.LOGIN_FAILED,
      userId: user.id,
      clinicId: user.clinic_id,
      details: {
        reason: "wrong_password",
        attemptNumber: newFailedAttempts,
      },
      ipAddress,
    });

    throw new Error(LOGIN_FAILED);
  }

  // ── Step 4: Disabled? Said only to someone who knows the password ──
  if (user.status === "disabled") {
    throw new Error("Your account has been disabled. Please contact your administrator.");
  }

  // ── Step 5: Reset failed attempts on successful login ──
  await supabase
    .from("users")
    .update({
      failed_attempts: 0,
      locked_until: null,
      last_login: new Date().toISOString(),
    })
    .eq("id", user.id);

  // ── Step 6: Generate JWT access token ──
  const accessToken = jwt.sign(
    {
      userId: user.id,
      email: user.email,
      role: user.role,
      clinicId: user.clinic_id,
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "12h" }
  );

  // ── Step 7: Generate refresh token ──
  const refreshTokenValue = await newRefreshToken(user.id);

  // ── Step 8: Log successful login ──
  await createAuditLog({
    action: AUDIT_ACTIONS.LOGIN_SUCCESS,
    userId: user.id,
    clinicId: user.clinic_id,
    details: { email: user.email },
    ipAddress,
  });

  // Return user info (without password) and tokens
  return {
    user: {
      id: user.id,
      email: user.email,
      fullName: user.full_name,
      role: user.role,
      clinicId: user.clinic_id,
    },
    accessToken,
    refreshToken: refreshTokenValue,
    expiresIn: process.env.JWT_EXPIRES_IN || "12h",
  };
};

/**
 * refreshAccessToken - Issues new JWT using refresh token
 * Called when JWT expires but user is still active
 */
const refreshAccessToken = async (refreshTokenValue) => {
  if (!refreshTokenValue) {
    throw new Error("Refresh token is required.");
  }

  // Tokens from before this format are refused: those people sign in once more.
  const parts = readRefreshToken(refreshTokenValue);
  if (!parts) {
    throw new Error("Invalid or expired refresh token. Please log in again.");
  }

  const { data: matchedToken, error } = await supabase
    .from("refresh_tokens")
    .select("*, users(*)")
    .eq("id", parts.id)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();

  if (error || !matchedToken || !matchedToken.users || !(await bcrypt.compare(parts.secret, matchedToken.token_hash))) {
    throw new Error("Invalid or expired refresh token. Please log in again.");
  }

  const user = matchedToken.users;

  // Check user is still active
  if (user.status === "disabled") {
    throw new Error("Account has been disabled.");
  }

  // Generate new access token
  const newAccessToken = jwt.sign(
    {
      userId: user.id,
      email: user.email,
      role: user.role,
      clinicId: user.clinic_id,
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "12h" }
  );

  // Rotate refresh token (delete old, create new)
  // This is a security best practice — each refresh token can only be used once
  await supabase.from("refresh_tokens").delete().eq("id", matchedToken.id);

  const newRefreshTokenValue = await newRefreshToken(user.id);

  return {
    accessToken: newAccessToken,
    refreshToken: newRefreshTokenValue,
  };
};

/**
 * logoutUser - Invalidates refresh token
 */
const logoutUser = async (refreshTokenValue, userId, ipAddress) => {
  if (!refreshTokenValue) return;

  // Remove this session (only the signed-in user's own)
  const parts = readRefreshToken(refreshTokenValue);
  if (parts) {
    await supabase.from("refresh_tokens").delete().eq("id", parts.id).eq("user_id", userId);
  }

  // Log logout
  await createAuditLog({
    action: AUDIT_ACTIONS.LOGOUT,
    userId,
    ipAddress,
  });
};

/**
 * requestPasswordReset - Sends password reset email
 */
const requestPasswordReset = async (email, ipAddress) => {
  // Find user (don't reveal if email exists for security)
  const { data: user } = await supabase
    .from("users")
    .select("id, email, full_name, status")
    .eq("email", email.toLowerCase().trim())
    .single();

  // Log the attempt regardless
  await createAuditLog({
    action: AUDIT_ACTIONS.PASSWORD_RESET_REQUESTED,
    userId: user?.id || null,
    details: { email },
    ipAddress,
  });

  // If user doesn't exist, don't reveal it — just return success
  if (!user || user.status === "disabled") return;

  // Generate reset token
  const resetToken = uuidv4();
  const resetTokenHash = await bcrypt.hash(resetToken, 10);
  const expiresAt = new Date(Date.now() + RESET_TOKEN_EXPIRES_HOURS * 60 * 60 * 1000);

  // Store reset token
  await supabase.from("users").update({
    reset_token_hash: resetTokenHash,
    reset_token_expires: expiresAt.toISOString(),
  }).eq("id", user.id);

  // Send reset email
  const resetUrl = `${process.env.FRONTEND_URL}/reset-password?token=${resetToken}&email=${encodeURIComponent(email)}`;

  await emailService.sendPasswordResetEmail({
    to: user.email,
    name: user.full_name,
    resetUrl,
    expiresInHours: RESET_TOKEN_EXPIRES_HOURS,
  });
};

/**
 * resetPassword - Updates password using reset token
 */
const resetPassword = async (email, resetToken, newPassword, ipAddress) => {
  const { data: user, error } = await supabase
    .from("users")
    .select("id, email, reset_token_hash, reset_token_expires, status")
    .eq("email", email.toLowerCase().trim())
    .single();

  if (error || !user || !user.reset_token_hash) {
    throw new Error("Invalid or expired reset link. Please request a new one.");
  }

  // A disabled account can't set a password, even with a valid link
  if (user.status === "disabled") {
    throw new Error("Invalid or expired reset link. Please request a new one.");
  }

  // Check token hasn't expired
  if (new Date(user.reset_token_expires) < new Date()) {
    throw new Error("Reset link has expired. Please request a new one.");
  }

  // Verify reset token
  const isTokenValid = await bcrypt.compare(resetToken, user.reset_token_hash);
  if (!isTokenValid) {
    throw new Error("Invalid reset link. Please request a new one.");
  }

  // Hash new password
  const newPasswordHash = await bcrypt.hash(newPassword, 12);

  // Update password and clear reset token
  await supabase.from("users").update({
    password_hash: newPasswordHash,
    reset_token_hash: null,
    reset_token_expires: null,
    failed_attempts: 0,
    locked_until: null,
  }).eq("id", user.id);

  // Invalidate all refresh tokens (forces re-login everywhere)
  await supabase.from("refresh_tokens").delete().eq("user_id", user.id);

  // Log password reset
  await createAuditLog({
    action: AUDIT_ACTIONS.PASSWORD_RESET_COMPLETED,
    userId: user.id,
    ipAddress,
  });
};

/**
 * changePassword - A signed-in user changes their own password.
 * They must type their current password. Afterwards every refresh token is removed,
 * so all devices (this one included) have to sign in again with the new password.
 * Wrong answers are limited by changePasswordRateLimiter (5 per 15 min per user).
 */
const changePassword = async (userId, currentPassword, newPassword, ipAddress) => {
  const { data: user, error } = await supabase
    .from("users")
    .select("id, clinic_id, password_hash, status")
    .eq("id", userId)
    .single();

  if (error || !user || user.status === "disabled") {
    throw new Error("Your account can't change its password right now. Please sign in again.");
  }

  const isCurrentValid = await bcrypt.compare(String(currentPassword || ""), user.password_hash || "");
  if (!isCurrentValid) {
    throw new Error("Your current password is not correct.");
  }
  if (currentPassword === newPassword) {
    throw new Error("Choose a new password that is different from your current one.");
  }

  const newPasswordHash = await bcrypt.hash(newPassword, 12);
  await supabase.from("users").update({
    password_hash: newPasswordHash,
    reset_token_hash: null,
    reset_token_expires: null,
    failed_attempts: 0,
    locked_until: null,
  }).eq("id", user.id);

  // Sign out everywhere: old sessions must not keep working after a password change
  await supabase.from("refresh_tokens").delete().eq("user_id", user.id);

  await createAuditLog({
    action: AUDIT_ACTIONS.PASSWORD_CHANGED,
    userId: user.id,
    clinicId: user.clinic_id || null,
    ipAddress,
  });
};


module.exports = {
  loginUser,
  refreshAccessToken,
  logoutUser,
  requestPasswordReset,
  resetPassword,
  changePassword,
};
