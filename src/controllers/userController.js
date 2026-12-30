/**
 * ============================================================
 * FILE: src/controllers/userController.js
 * PURPOSE: Handles HTTP requests for user management
 * ============================================================
 */

const userService = require("../services/userService");
const { validateEmail, validateRole, validateUUID, validateRequired } = require("../utils/validators");
const { sendSuccess, sendError, sendServerError, sendNotFound } = require("../utils/response");
const { getClientIp } = require("../middleware/audit");

/**
 * sendAccessError - Sends expected refusals (400/401/403/404) from userService
 * with their own status. Returns false for anything else.
 */
const sendAccessError = (res, error) => {
  if (error instanceof userService.UserAccessError && error.statusCode) {
    sendError(res, error.message, error.statusCode);
    return true;
  }
  return false;
};

/**
 * getUsers - GET /api/users
 */
const getUsers = async (req, res) => {
  try {
    const users = await userService.getClinicUsers(req.clinicId);
    sendSuccess(res, "Users retrieved successfully", { users });
  } catch (error) {
    sendServerError(res, error);
  }
};

/**
 * createUser - POST /api/users
 */
const createUser = async (req, res) => {
  try {
    const { email, fullName, role, phone } = req.body;

    // Validate inputs
    const requiredCheck = validateRequired(req.body, ["email", "fullName", "role"]);
    if (!requiredCheck.valid) return sendError(res, requiredCheck.message);

    const emailCheck = validateEmail(email);
    if (!emailCheck.valid) return sendError(res, emailCheck.message);

    const roleCheck = validateRole(role);
    if (!roleCheck.valid) return sendError(res, roleCheck.message);

    // Prevent creating super_admin through API
    if (role === "super_admin") {
      return sendError(res, "Cannot create super_admin accounts through this endpoint.", 403);
    }

    const { user, inviteEmailSent } = await userService.createUser({
      email,
      fullName,
      role,
      phone,
      clinicId: req.clinicId,
      createdByUserId: req.user.id,
      ipAddress: getClientIp(req),
    });

    // Say honestly whether the invite email went out
    const message = inviteEmailSent
      ? `Invite sent to ${user.email}. They can set their password from the link for the next ${userService.INVITE_LINK_HOURS} hours.`
      : "Account created, but the invite email could not be sent. Use 'Resend invite' to try again.";
    sendSuccess(res, message, { user, invite_email_sent: inviteEmailSent }, 201);
  } catch (error) {
    if (sendAccessError(res, error)) return;
    if (error.message.includes("already exists")) {
      return sendError(res, error.message, 409);
    }
    sendServerError(res, error);
  }
};

/**
 * updateUser - PUT /api/users/:id
 */
const updateUser = async (req, res) => {
  try {
    const { id } = req.params;

    const idCheck = validateUUID(id);
    if (!idCheck.valid) return sendError(res, idCheck.message);

    const user = await userService.updateUser({
      userId: id,
      updates: req.body,
      updatedByUserId: req.user.id,
      actor: req.user,
      clinicId: req.clinicId,
      ipAddress: getClientIp(req),
    });

    sendSuccess(res, "User updated successfully", { user });
  } catch (error) {
    if (sendAccessError(res, error)) return;
    sendServerError(res, error);
  }
};

/**
 * disableUser - PUT /api/users/:id/disable
 */
const disableUser = async (req, res) => {
  try {
    const { id } = req.params;

    const idCheck = validateUUID(id);
    if (!idCheck.valid) return sendError(res, idCheck.message);

    const user = await userService.disableUser({
      userId: id,
      disabledByUserId: req.user.id,
      actor: req.user,
      clinicId: req.clinicId,
    });

    sendSuccess(res, `${user.full_name}'s account has been disabled.`, { user });
  } catch (error) {
    if (sendAccessError(res, error)) return;
    if (error.message.includes("cannot disable")) {
      return sendError(res, error.message, 403);
    }
    sendServerError(res, error);
  }
};

/**
 * enableUser - PUT /api/users/:id/enable
 */
const enableUser = async (req, res) => {
  try {
    const { id } = req.params;

    const idCheck = validateUUID(id);
    if (!idCheck.valid) return sendError(res, idCheck.message);

    const user = await userService.enableUser({
      userId: id,
      enabledByUserId: req.user.id,
      actor: req.user,
      clinicId: req.clinicId,
    });

    sendSuccess(res, `${user.full_name}'s account has been enabled.`, { user });
  } catch (error) {
    if (sendAccessError(res, error)) return;
    sendServerError(res, error);
  }
};

/**
 * resendInvite - POST /api/users/:id/resend-invite
 * Emails a new "Set your password" link to the staff member's own address.
 */
const resendInvite = async (req, res) => {
  try {
    const { id } = req.params;

    const idCheck = validateUUID(id);
    if (!idCheck.valid) return sendError(res, idCheck.message);

    const user = await userService.resendInvite({
      userId: id,
      actor: req.user,
      ipAddress: getClientIp(req),
    });

    sendSuccess(res, `A new invite link was sent to ${user.email}.`, { user });
  } catch (error) {
    if (sendAccessError(res, error)) return;
    sendServerError(res, error);
  }
};

module.exports = { getUsers, createUser, updateUser, disableUser, enableUser, resendInvite };
