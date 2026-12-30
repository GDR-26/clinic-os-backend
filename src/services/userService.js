/**
 * ============================================================
 * FILE: src/services/userService.js
 * PURPOSE: Business logic for user management
 *
 * WHY THIS FILE EXISTS:
 * Handles creating, updating, and managing user accounts.
 * Only admins can manage users.
 * Users are always scoped to their clinic.
 * ============================================================
 */

const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");
const { v4: uuidv4 } = require("uuid");
const supabase = require("../config/supabase");
const emailService = require("./emailService");
const { createAuditLog, AUDIT_ACTIONS } = require("../middleware/audit");
const { cleanLine } = require("./businessSettingsService");

// ─────────────────────────────────────────
// INVITE LINKS ("Set your password")
// A new staff member never gets a password from us. They get a one-time
// link and choose their own password on the app's /reset-password/ page.
// The link reuses the existing reset_token_hash / reset_token_expires
// columns, so the normal POST /api/auth/reset-password completes it.
// Only a bcrypt HASH of the token is stored: a database leak cannot be
// turned into working links.
// ─────────────────────────────────────────
const INVITE_LINK_HOURS = 72;

/**
 * newInviteToken - a 256-bit random token (URL-safe) and its bcrypt hash
 */
const newInviteToken = async () => {
  const token = crypto.randomBytes(32).toString("base64url");
  const hash = await bcrypt.hash(token, 10);
  const expires = new Date(Date.now() + INVITE_LINK_HOURS * 60 * 60 * 1000).toISOString();
  return { token, hash, expires };
};

/**
 * inviteUrl - the link that goes in the email. Fails closed if FRONTEND_URL
 * is missing (otherwise the email would contain "undefined/reset-password").
 */
const inviteUrl = (email, token) => {
  const base = (process.env.FRONTEND_URL || "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("FRONTEND_URL is not set.");
  return `${base}/reset-password?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}&invite=1`;
};

/**
 * sendInvite - emails the link. Returns true/false instead of throwing,
 * so the caller can tell the admin honestly whether the email went out.
 */
const sendInvite = async ({ email, fullName, role, token, clinicId }) => {
  let businessName = "";
  try { // the business's name is only decoration: no name, same invite
    if (clinicId) businessName = ((await supabase.from("clinics").select("name").eq("id", clinicId).maybeSingle()).data || {}).name || "";
  } catch (e) { businessName = ""; }
  try {
    await emailService.sendInviteEmail({
      to: email,
      name: fullName,
      role,
      businessName,
      setPasswordUrl: inviteUrl(email, token),
      expiresInHours: INVITE_LINK_HOURS,
    });
    return true;
  } catch (error) {
    // Never log the token or the link
    console.error("Invite email failed:", error.message);
    return false;
  }
};

/**
 * getClinicUsers - Get all users for a clinic
 */
const getClinicUsers = async (clinicId) => {
  const query = supabase
    .from("users")
    .select("id, email, full_name, role, phone, status, last_login, created_at")
    .order("created_at", { ascending: false });

  // super_admin with no clinicId sees all
  if (clinicId) {
    query.eq("clinic_id", clinicId);
  }

  const { data, error } = await query;

  if (error) throw new Error("Failed to fetch users.");
  return data;
};

/**
 * createUser - Creates a new user account
 */
const createUser = async ({ email, fullName, role, phone, clinicId, createdByUserId, ipAddress }) => {
  const details = cleanDetails({ full_name: fullName, phone: phone || null });

  // Check email not already taken
  const { data: existing } = await supabase
    .from("users")
    .select("id")
    .eq("email", email.toLowerCase().trim())
    .single();

  if (existing) {
    throw new Error("A user with this email already exists.");
  }

  // No usable password: a random secret nobody knows, so the account
  // cannot be signed into until the person sets their own password.
  const lockedPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 12);
  const invite = await newInviteToken();

  // Create user
  const newUser = {
    id: uuidv4(),
    email: email.toLowerCase().trim(),
    password_hash: lockedPasswordHash,
    full_name: details.full_name,
    role,
    phone: details.phone,
    clinic_id: clinicId,
    status: "active",
    failed_attempts: 0,
    reset_token_hash: invite.hash,
    reset_token_expires: invite.expires,
    created_at: new Date().toISOString(),
  };

  const { data: user, error } = await supabase
    .from("users")
    .insert(newUser)
    .select("id, email, full_name, role, status")
    .single();

  if (error) throw new Error("Failed to create user.");

  // Email the "Set your password" link. If it fails, the account still
  // exists and the admin can press "Resend invite".
  const inviteEmailSent = await sendInvite({
    email: user.email,
    fullName: details.full_name,
    role,
    token: invite.token,
    clinicId,
  });

  // Audit log
  await createAuditLog({
    action: AUDIT_ACTIONS.USER_CREATED,
    userId: createdByUserId,
    clinicId,
    entityType: "user",
    entityId: user.id,
    details: { email, role, fullName: details.full_name, inviteEmailSent },
  });

  return { user, inviteEmailSent };
};

// ─────────────────────────────────────────
// ACCESS RULES FOR USER MANAGEMENT
// The Supabase client uses the service-role key, which bypasses
// row-level security, so these checks are the only thing keeping
// one clinic's admin away from another clinic's staff.
//  - A clinic admin can only see/change users in their own clinic.
//  - Only a super_admin can touch a super_admin account or grant
//    the super_admin role.
//  - Nobody can change their own role.
//  - A clinic must keep at least one active admin.
// ─────────────────────────────────────────
const SUPER_ADMIN = "super_admin";
const VALID_ROLES = ["super_admin", "admin", "doctor", "receptionist"];

/**
 * UserAccessError - an expected refusal with an HTTP status
 * (400 bad input, 403 not allowed, 404 not found in your clinic)
 */
class UserAccessError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = "UserAccessError";
    this.statusCode = statusCode;
  }
}

/**
 * normalizeActor - Builds the acting user from req.user.
 * Fails closed if the actor is missing or a non-super-admin has no clinic.
 */
const normalizeActor = (actor) => {
  if (!actor || !actor.id || !actor.role) {
    throw new UserAccessError("Authentication required.", 401);
  }
  const isSuperAdmin = actor.role === SUPER_ADMIN;
  if (!isSuperAdmin && !actor.clinicId) {
    throw new UserAccessError("Your account is not associated with any clinic.", 403);
  }
  return { id: actor.id, role: actor.role, clinicId: actor.clinicId || null, isSuperAdmin };
};

/**
 * scopeToActor - Adds the clinic filter to a users query for non-super-admins
 */
const scopeToActor = (query, actor) =>
  actor.isSuperAdmin ? query : query.eq("clinic_id", actor.clinicId);

/**
 * loadManageableUser - Loads the target user ONLY if the actor may manage them.
 * Not in the actor's clinic -> 404 (we do not reveal users of other clinics).
 * Target is a super_admin and actor is not -> 403.
 */
const loadManageableUser = async (userId, actor) => {
  const { data: target, error } = await scopeToActor(
    supabase
      .from("users")
      .select("id, email, full_name, role, status, clinic_id")
      .eq("id", userId),
    actor
  ).maybeSingle();

  if (error) throw new Error("Failed to load user.");
  if (!target) throw new UserAccessError("User not found.", 404);

  if (target.role === SUPER_ADMIN && !actor.isSuperAdmin) {
    throw new UserAccessError("Only a super admin can manage a super admin account.", 403);
  }
  return target;
};

/**
 * assertNotLastActiveAdmin - Refuses to disable or demote a clinic's last
 * active admin. Only users with role "admin" count; super_admin accounts
 * are never counted as clinic admins, even if they have a clinic_id.
 *
 * NOTE: this is a check-then-write in the app. Two requests running at the
 * same moment can both pass it. Closing that fully needs a database rule.
 */
const assertNotLastActiveAdmin = async (target) => {
  if (target.role !== "admin" || target.status !== "active" || !target.clinic_id) return;

  const { data: admins, error } = await supabase
    .from("users")
    .select("id")
    .eq("clinic_id", target.clinic_id)
    .eq("role", "admin")
    .eq("status", "active");

  if (error) throw new Error("Failed to check clinic admins.");

  const others = (admins || []).filter((u) => u.id !== target.id);
  if (others.length === 0) {
    throw new UserAccessError(
      "This is the last active admin of the clinic. Add or enable another admin first.",
      409
    );
  }
};

/** Name and phone of a team member as plain text (no HTML); only the ones given. Throws a 400 with the reason. */
const cleanDetails = (given) => {
  const out = {};
  const take = (key, label, max, options) => {
    if (given[key] === undefined) return;
    const { value, error } = cleanLine(given[key], label, max, options);
    if (error) throw new UserAccessError(error, 400);
    out[key] = value;
  };
  take("full_name", "Name", 80, { required: true });
  take("phone", "Phone number", 30);
  return out;
};

/**
 * updateUser - Updates user details (full_name, phone, role)
 */
const updateUser = async ({ userId, updates, updatedByUserId, actor, clinicId, ipAddress }) => {
  const who = normalizeActor(actor || { id: updatedByUserId });
  const allowedUpdates = ["full_name", "phone", "role"];
  const filteredUpdates = {};

  // Only allow safe fields to be updated
  for (const key of allowedUpdates) {
    if (updates && updates[key] !== undefined) {
      filteredUpdates[key] = updates[key];
    }
  }

  if (Object.keys(filteredUpdates).length === 0) {
    throw new UserAccessError("No valid fields to update.", 400);
  }

  Object.assign(filteredUpdates, cleanDetails(filteredUpdates));

  const target = await loadManageableUser(userId, who);

  if (filteredUpdates.role !== undefined) {
    const newRole = filteredUpdates.role;
    if (typeof newRole !== "string" || !VALID_ROLES.includes(newRole)) {
      throw new UserAccessError(`Invalid role. Must be one of: ${VALID_ROLES.join(", ")}`, 400);
    }
    if (target.id === who.id && newRole !== target.role) {
      throw new UserAccessError("You cannot change your own role.", 403);
    }
    if (newRole === SUPER_ADMIN && !who.isSuperAdmin) {
      throw new UserAccessError("Only a super admin can grant the super admin role.", 403);
    }
    if (target.role === "admin" && newRole !== "admin") {
      await assertNotLastActiveAdmin(target);
    }
  }

  filteredUpdates.updated_at = new Date().toISOString();

  // Same clinic filter on the write itself (defence in depth)
  const { data: user, error } = await scopeToActor(
    supabase.from("users").update(filteredUpdates).eq("id", userId),
    who
  )
    .select("id, email, full_name, role, status")
    .maybeSingle();

  if (error) throw new Error("Failed to update user.");
  if (!user) throw new UserAccessError("User not found.", 404);

  // Audit log
  await createAuditLog({
    action: AUDIT_ACTIONS.USER_UPDATED,
    userId: who.id,
    clinicId: target.clinic_id || clinicId || null,
    entityType: "user",
    entityId: userId,
    details: { changes: filteredUpdates },
  });

  return user;
};

/**
 * disableUser - Disables a user account
 */
const disableUser = async ({ userId, disabledByUserId, actor, clinicId }) => {
  const who = normalizeActor(actor || { id: disabledByUserId });

  const target = await loadManageableUser(userId, who);

  // Prevent disabling yourself. Compare the stored ID, not the URL text:
  // Postgres matches UUIDs regardless of letter case.
  if (target.id === who.id) {
    throw new UserAccessError("You cannot disable your own account.", 403);
  }

  await assertNotLastActiveAdmin(target);

  const { data: user, error } = await scopeToActor(
    supabase
      .from("users")
      // Also cancel any unused invite / reset link, so a person who has
      // left cannot set a password with an old email.
      .update({
        status: "disabled",
        reset_token_hash: null,
        reset_token_expires: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", userId),
    who
  )
    .select("id, email, full_name")
    .maybeSingle();

  if (error) throw new Error("Failed to disable user.");
  if (!user) throw new UserAccessError("User not found.", 404);

  // Invalidate all their refresh tokens (force logout everywhere)
  await supabase.from("refresh_tokens").delete().eq("user_id", userId);

  // Audit log
  await createAuditLog({
    action: AUDIT_ACTIONS.USER_DISABLED,
    userId: who.id,
    clinicId: target.clinic_id || clinicId || null,
    entityType: "user",
    entityId: userId,
    details: { email: user.email },
  });

  return user;
};

/**
 * enableUser - Re-enables a disabled account
 */
const enableUser = async ({ userId, enabledByUserId, actor, clinicId }) => {
  const who = normalizeActor(actor || { id: enabledByUserId });
  const target = await loadManageableUser(userId, who);

  const { data: user, error } = await scopeToActor(
    supabase
      .from("users")
      .update({
        status: "active",
        failed_attempts: 0,
        locked_until: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", userId),
    who
  )
    .select("id, email, full_name")
    .maybeSingle();

  if (error) throw new Error("Failed to enable user.");
  if (!user) throw new UserAccessError("User not found.", 404);

  await createAuditLog({
    action: AUDIT_ACTIONS.USER_ENABLED,
    userId: who.id,
    clinicId: target.clinic_id || clinicId || null,
    entityType: "user",
    entityId: userId,
    details: { email: user.email },
  });

  return user;
};

/**
 * resendInvite - Emails a NEW "Set your password" link to a staff member.
 * Same access rules as edit/disable: own clinic only, super_admin accounts
 * only by a super_admin. The link always goes to the staff member's own
 * email address, never to the admin. Any older link stops working.
 */
const resendInvite = async ({ userId, actor, ipAddress }) => {
  const who = normalizeActor(actor);
  const target = await loadManageableUser(userId, who);

  if (target.id === who.id) {
    throw new UserAccessError("Use 'Forgot password' on the sign-in page for your own account.", 400);
  }
  if (target.status !== "active") {
    throw new UserAccessError("This account is disabled. Enable it first, then resend the invite.", 409);
  }

  const invite = await newInviteToken();

  const { data: saved, error } = await scopeToActor(
    supabase
      .from("users")
      .update({
        reset_token_hash: invite.hash,
        reset_token_expires: invite.expires,
        updated_at: new Date().toISOString(),
      })
      .eq("id", target.id),
    who
  )
    .select("id")
    .maybeSingle();

  if (error) throw new Error("Failed to create invite link.");
  if (!saved) throw new UserAccessError("User not found.", 404);

  const sent = await sendInvite({
    email: target.email,
    fullName: target.full_name,
    role: target.role,
    token: invite.token,
    clinicId: target.clinic_id,
  });

  await createAuditLog({
    action: AUDIT_ACTIONS.USER_INVITE_SENT,
    userId: who.id,
    clinicId: target.clinic_id || null,
    entityType: "user",
    entityId: target.id,
    details: { email: target.email, emailSent: sent },
    ipAddress,
  });

  if (!sent) {
    throw new UserAccessError("The invite email could not be sent. Please try again in a few minutes.", 502);
  }

  return { id: target.id, email: target.email, full_name: target.full_name };
};

module.exports = {
  getClinicUsers,
  createUser,
  updateUser,
  disableUser,
  enableUser,
  resendInvite,
  INVITE_LINK_HOURS,
  UserAccessError,
};
