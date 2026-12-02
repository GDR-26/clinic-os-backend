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

const bcrypt = require("bcryptjs");
const { v4: uuidv4 } = require("uuid");
const supabase = require("../config/supabase");
const emailService = require("./emailService");
const { createAuditLog, AUDIT_ACTIONS } = require("../middleware/audit");

/**
 * generateTempPassword - Creates a memorable temporary password
 * Pattern: firstname + 2-digit random number + last 2 chars of clinic ID
 */
const generateTempPassword = (fullName, clinicId) => {
  const namePart =
    (fullName || "user")
      .trim()
      .split(" ")[0]
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "") || "user";

  const randomTwo = Math.floor(Math.random() * 90 + 10);
  const clinicSuffix = (clinicId || "").replace(/-/g, "").slice(-2) || "00";

  let password = `${namePart}${randomTwo}${clinicSuffix}`;
  while (password.length < 8) {
    password += Math.floor(Math.random() * 10);
  }
  return password;
};

/**
 * getClinicUsers - Get all users for a clinic
 */
const getClinicUsers = async (clinicId) => {
  const query = supabase
    .from("users")
    .select("id, email, full_name, role, status, last_login, created_at")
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
  // Check email not already taken
  const { data: existing } = await supabase
    .from("users")
    .select("id")
    .eq("email", email.toLowerCase().trim())
    .single();

  if (existing) {
    throw new Error("A user with this email already exists.");
  }

  // Generate temporary password
  const tempPassword = generateTempPassword(fullName, clinicId);
  const passwordHash = await bcrypt.hash(tempPassword, 12);

  // Create user
  const newUser = {
    id: uuidv4(),
    email: email.toLowerCase().trim(),
    password_hash: passwordHash,
    full_name: fullName,
    role,
    phone: phone || null,
    clinic_id: clinicId,
    status: "active",
    failed_attempts: 0,
    created_at: new Date().toISOString(),
  };

  const { data: user, error } = await supabase
    .from("users")
    .insert(newUser)
    .select("id, email, full_name, role, status")
    .single();

  if (error) throw new Error("Failed to create user.");

  // Send welcome email with temp password
  try {
    await emailService.sendWelcomeEmail({
      to: email,
      name: fullName,
      role,
      loginUrl: process.env.FRONTEND_URL, 
      tempPassword,
    });
  } catch (emailError) {
    console.error("Welcome email failed:", emailError.message);
    // Don't fail user creation if email fails
  }

  // Audit log
  await createAuditLog({
    action: AUDIT_ACTIONS.USER_CREATED,
    userId: createdByUserId,
    clinicId,
    entityType: "user",
    entityId: user.id,
    details: { email, role, fullName },
  });

  return user;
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
      .update({ status: "disabled", updated_at: new Date().toISOString() })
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

module.exports = {
  getClinicUsers,
  createUser,
  updateUser,
  disableUser,
  enableUser,
  generateTempPassword,
  UserAccessError,
};
