/**
 * ============================================================
 * FILE: src/services/emailService.js
 * PURPOSE: Sends transactional emails
 *
 * WHY THIS FILE EXISTS:
 * Centralizes all email sending logic.
 * We use Nodemailer with Gmail SMTP.
 *
 * Emails sent:
 * - Password reset link
 * - Staff invite ("Set your password" link)
 * - Security alerts
 * ============================================================
 */

const N8N_EMAIL_WEBHOOK_URL = process.env.N8N_EMAIL_WEBHOOK_URL;
const N8N_EMAIL_WEBHOOK_TOKEN = process.env.N8N_EMAIL_WEBHOOK_TOKEN;

if (!N8N_EMAIL_WEBHOOK_URL || !N8N_EMAIL_WEBHOOK_TOKEN) {
  console.warn(
    "Warning: N8N_EMAIL_WEBHOOK_URL or N8N_EMAIL_WEBHOOK_TOKEN not set — emails will fail to send."
  );
}

/**
 * sendEmail - Base function for sending any email
 */
const sendEmail = async ({ to, subject, html }) => {
  try {
    const response = await fetch(N8N_EMAIL_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Token": N8N_EMAIL_WEBHOOK_TOKEN,
      },
      body: JSON.stringify({ to, subject, html }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Email webhook error (${response.status}): ${errorText}`);
    }

    return await response.json();
  } catch (error) {
    console.error("Email send failed:", error.message);
    throw error;
  }
};

/**
 * escapeHtml - makes text safe to put inside an HTML email.
 * Staff names are typed by people, so "<b>" or a fake link in a name must
 * show as plain text, never as HTML.
 */
const escapeHtml = (value) =>
  String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/**
 * sendPasswordResetEmail - Sends password reset link
 */
const sendPasswordResetEmail = async ({ to, name, resetUrl, expiresInHours }) => {
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <div style="background: #00897B; padding: 24px; text-align: center; border-radius: 8px 8px 0 0;">
        <h1 style="color: white; margin: 0;">Replyo</h1>
      </div>
      <div style="background: #f9f9f9; padding: 32px; border-radius: 0 0 8px 8px;">
        <h2 style="color: #1a1a2e;">Password Reset Request</h2>
        <p>Hi ${escapeHtml(name)},</p>
        <p>We received a request to reset your password. Click the button below to set a new password:</p>
        <div style="text-align: center; margin: 32px 0;">
          <a href="${resetUrl}"
             style="background: #00897B; color: white; padding: 14px 28px;
                    text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 16px;">
            Reset Password
          </a>
        </div>
        <p style="color: #666; font-size: 14px;">
          This link expires in ${expiresInHours} hour(s).
          If you didn't request this, please ignore this email.
        </p>
        <p style="color: #666; font-size: 12px; margin-top: 24px;">
          If the button doesn't work, copy this link:<br>
          <a href="${resetUrl}" style="color: #00897B;">${resetUrl}</a>
        </p>
      </div>
    </div>
  `;

  await sendEmail({
    to,
    subject: "Reset your Replyo password",
    html,
  });
};

/**
 * sendInviteEmail - "Set your password" email for a new staff member.
 * Replaces the old welcome email that contained a temporary password.
 * The link is one-time and expires; we never email a password.
 */
const sendInviteEmail = async ({ to, name, role, businessName = "", setPasswordUrl, expiresInHours }) => {
  const safeName = escapeHtml(name);
  const safeBusiness = escapeHtml(businessName);
  const safeRole = escapeHtml(role);
  const safeUrl = escapeHtml(setPasswordUrl);
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <div style="background: #00897B; padding: 24px; text-align: center; border-radius: 8px 8px 0 0;">
        <h1 style="color: white; margin: 0;">${safeBusiness || "Replyo"}</h1>
      </div>
      <div style="background: #f9f9f9; padding: 32px; border-radius: 0 0 8px 8px;">
        <h2 style="color: #1a1a2e;">You have been added to the team</h2>
        <p>Hi ${safeName},</p>
        <p>An account in Replyo has been created for you${safeBusiness ? ` at <strong>${safeBusiness}</strong>` : ""} with the role: <strong>${safeRole}</strong>.</p>
        <p>Click the button below to choose your own password:</p>
        <div style="text-align: center; margin: 32px 0;">
          <a href="${safeUrl}"
             style="background: #00897B; color: white; padding: 14px 28px;
                    text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 16px;">
            Set your password
          </a>
        </div>
        <p style="color: #666; font-size: 14px;">
          This link works once and expires in ${Number(expiresInHours)} hours.
          If it has expired, ask your admin to resend the invite.
          If you were not expecting this email, you can ignore it.
        </p>
        <p style="color: #666; font-size: 12px; margin-top: 24px;">
          If the button doesn't work, copy this link:<br>
          <a href="${safeUrl}" style="color: #00897B;">${safeUrl}</a>
        </p>
      </div>
    </div>
  `;

  await sendEmail({
    to,
    subject: "Set your password for Replyo",
    html,
  });
};

module.exports = {
  sendEmail,
  sendPasswordResetEmail,
  sendInviteEmail,
  escapeHtml,
};
