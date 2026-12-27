/**
 * ============================================================
 * FILE: src/utils/bookingAddress.js
 * PURPOSE: The web address that opens the booking form on the right page: book, reschedule or cancel.
 *
 *   https://replyoai-booking.netlify.app/smile-dental  ->  https://replyoai-booking.netlify.app/smile-dental/cancel
 *
 * WHY TWO FORMS OF ADDRESS:
 * The new form reads the page from the path. The old form has no business name in its address and only
 * understands ?action=cancel, so an address without a name keeps that.
 * ============================================================
 */
const ONE_NAME = /^\/([a-z0-9-]+)\/?$/;

/** A URL object, so callers can still add the personal code. Throws when bookingUrl is not an address. */
const bookingAddress = (bookingUrl, action) => {
  const u = new URL(bookingUrl);
  const name = ONE_NAME.exec(u.pathname);
  if (name) u.pathname = `/${name[1]}/${action}`;
  else u.searchParams.set("action", action);
  return u;
};

module.exports = { bookingAddress };
