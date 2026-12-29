/** A phone number as WhatsApp wants it: digits only, with 91 (India) in front of a 10-digit number. */
const fullPhone = (v) => {
  let d = String(v || "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return d.length === 10 ? `91${d}` : d;
};

module.exports = { fullPhone };
