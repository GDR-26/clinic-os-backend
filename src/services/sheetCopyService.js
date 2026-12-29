/**
 * ============================================================
 * FILE: src/services/sheetCopyService.js
 * PURPOSE: The spare copy during the change-over (BOOKING_STORE=both): after every change the booking is
 *          written into the old Google Sheet, so going back to the old way loses nothing.
 *
 * GOOD TO KNOW:
 *  - Only for the one business that has this Sheet (N8N_CLINIC_ID), so no other business's customers
 *    can ever land in it.
 *  - One at a time, in order: two writes of the same booking at once would make two rows.
 *  - Trouble here is only logged. The booking is already saved in Supabase.
 *  - Delete this file, its calls and the n8n workflow "Sheet Spare Copy" when the change-over is done.
 * ============================================================
 */
const { bookingStore } = require("../config/bookingStore");
const { getConfiguredClinicId } = require("../middleware/publicClinic");
const { COLUMNS } = require("./bookingListService");

const createSheetCopyService = ({ db, n8n, list, store = bookingStore, sheetClinic = getConfiguredClinicId, log = console }) => {
  let queue = Promise.resolve();

  const write = async (clinicId, id) => {
    try {
      const { data, error } = await db.from("appointments").select(COLUMNS).eq("clinic_id", clinicId).eq("id", id).maybeSingle();
      if (error) throw error;
      if (!data || !data.booking_code || !["booked", "cancelled", "attended", "not_attended"].includes(data.status)) return false;
      const [row] = await list.rowsFor(clinicId, [data]);
      await n8n.copyToSheet(row, clinicId);
      return true;
    } catch (e) {
      log.error("sheet copy: not written", (e && (e.code || e.status || e.name)) || "unknown");
      return false;
    }
  };

  const copy = (clinicId, id) => {
    if (store() !== "both" || String(clinicId).toLowerCase() !== sheetClinic()) return Promise.resolve(false);
    const done = queue.then(() => write(clinicId, id));
    queue = done;
    return done;
  };

  return { copy };
};

let real = null;
const getSheetCopyService = () => {
  if (!real) {
    real = createSheetCopyService({ db: require("../config/supabase"), n8n: require("./n8nService"), list: require("./bookingListService").getBookingListService() });
  }
  return real;
};

module.exports = { createSheetCopyService, getSheetCopyService };
