"use strict";
/**
 * ============================================================
 * FILE: test/team.test.js
 * PURPOSE: Tests for multi-staff Part 1: a business's team members (who takes bookings), their
 * own hours, days off and services.
 *
 * WHY THIS FILE EXISTS:
 * Proves every value is checked before it is saved, that a business can only see and change its
 * OWN team, that a member can only be linked to a staff login and services of the SAME business,
 * and that only admins change anything.
 *
 * HOW IT CONNECTS:
 * Covers src/services/teamService.js, src/controllers/teamController.js and the routes in
 * src/routes/clinic.js. Uses a FAKE in-memory database: the tables' own rules (foreign keys,
 * unique names, RLS) are proven by multi-staff/part1/sql/test-harness on a real PostgreSQL.
 * Run: node --test test/team.test.js
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const ADMIN_A = "a0000000-0000-4000-8000-000000000001";
const DOC_A = "a0000000-0000-4000-8000-000000000002";
const OFF_A = "a0000000-0000-4000-8000-000000000003"; // disabled login
const ADMIN_B = "b0000000-0000-4000-8000-000000000001";
const SUPER = "e0000000-0000-4000-8000-000000000001";
const CLEAN_A = "c0000000-0000-4000-8000-0000000000a1";
const BRACES_A = "c0000000-0000-4000-8000-0000000000a2";
const HAIR_B = "c0000000-0000-4000-8000-0000000000b1";
const RAO = "d0000000-0000-4000-8000-0000000000a1";
const ASHA_B = "d0000000-0000-4000-8000-0000000000b1";

let seq = 0;
const uid = () => `f0000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

const seed = () => ({
  appointments: [], // multi-staff Part 2: the booking record (T12 adds an upcoming booking)
  business_settings: [
    { clinic_id: A, business_type: "dental_clinic", timezone: "Asia/Kolkata" },
    { clinic_id: B, business_type: "salon_spa", timezone: "Asia/Kolkata" },
  ],
  users: [
    { id: ADMIN_A, clinic_id: A, role: "admin", status: "active", full_name: "Owner A" },
    { id: DOC_A, clinic_id: A, role: "doctor", status: "active", full_name: "Dr Meera" },
    { id: OFF_A, clinic_id: A, role: "receptionist", status: "disabled", full_name: "Old Desk" },
    { id: ADMIN_B, clinic_id: B, role: "admin", status: "active", full_name: "Owner B" },
    { id: SUPER, clinic_id: null, role: "super_admin", status: "active", full_name: "Root" },
  ],
  business_catalog_items: [
    { id: CLEAN_A, clinic_id: A, item_type: "service", name: "Cleaning" },
    { id: BRACES_A, clinic_id: A, item_type: "service", name: "Braces" },
    { id: HAIR_B, clinic_id: B, item_type: "service", name: "Haircut" },
  ],
  team_members: [
    { id: RAO, clinic_id: A, display_name: "Dr Rao", title: "Orthodontist", bookable: true, user_id: null, weekly_hours: null, all_services: false, sort_order: 0 },
    { id: ASHA_B, clinic_id: B, display_name: "Asha", title: null, bookable: true, user_id: ADMIN_B, weekly_hours: null, all_services: true, sort_order: 0 },
  ],
  team_member_services: [{ clinic_id: A, team_member_id: RAO, service_id: BRACES_A }],
  team_member_time_off: [
    { id: "aaaaaaaa-0000-4000-8000-000000000001", clinic_id: A, team_member_id: RAO, starts_on: "2099-01-10", ends_on: "2099-01-12", reason: "Conference" },
    { id: "aaaaaaaa-0000-4000-8000-000000000002", clinic_id: A, team_member_id: RAO, starts_on: "2000-01-01", ends_on: "2000-01-02", reason: "Old" },
    { id: "bbbbbbbb-0000-4000-8000-000000000001", clinic_id: B, team_member_id: ASHA_B, starts_on: "2099-02-01", ends_on: "2099-02-01", reason: "B private" },
  ],
  audit_logs: [],
});

const db = {
  tables: {},
  failInsertOn: null,
  reset() { this.tables = seed(); this.failInsertOn = null; },
  from(table) {
    const q = { table, op: "select", filters: [], payload: null };
    const same = (a, b) => (typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b);
    const matches = () => (db.tables[table] || []).filter((row) => q.filters.every(([kind, c, v]) =>
      kind === "eq" ? same(row[c], v) : kind === "gte" ? row[c] >= v : kind === "in" ? v.includes(row[c])
        : kind === "gt" ? row[c] > v : row[c] <= v));
    const pick = (row) => {
      if (!row || !q.columns) return row ? { ...row } : row;
      const out = {};
      for (const c of q.columns.split(",").map((x) => x.trim())) out[c] = row[c];
      return out;
    };
    const unique = (row) => {
      if (table !== "team_members") return false;
      return db.tables.team_members.some((r) => r !== row && r.clinic_id === row.clinic_id &&
        (r.display_name.toLowerCase() === row.display_name.toLowerCase() || (row.user_id && r.user_id === row.user_id)));
    };
    const run = () => {
      if (q.op === "insert") {
        if (db.failInsertOn === table) return { rows: [], error: { code: "XX000" } };
        const list = Array.isArray(q.payload) ? q.payload : [q.payload];
        const added = [];
        for (const p of list) {
          const row = { id: uid(), ...p };
          if (unique(row)) return { rows: [], error: { code: "23505" } };
          db.tables[table].push(row); added.push(row);
        }
        return { rows: added };
      }
      let rows = matches();
      if (q.op === "update") {
        for (const r of rows) { const next = { ...r, ...q.payload }; if (unique({ ...next, __self: r }) && db.tables.team_members.some((x) => x !== r && x.clinic_id === next.clinic_id && (x.display_name.toLowerCase() === next.display_name.toLowerCase() || (next.user_id && x.user_id === next.user_id)))) return { rows: [], error: { code: "23505" } }; Object.assign(r, q.payload); }
      }
      if (q.op === "delete") {
        db.tables[table] = db.tables[table].filter((r) => !rows.includes(r));
        if (table === "team_members") for (const r of rows) { // cascade, like the real foreign keys
          db.tables.team_member_services = db.tables.team_member_services.filter((x) => x.team_member_id !== r.id);
          db.tables.team_member_time_off = db.tables.team_member_time_off.filter((x) => x.team_member_id !== r.id);
        }
      }
      if (q.order) rows = [...rows].sort((a, b) => (a[q.order] < b[q.order] ? -1 : a[q.order] > b[q.order] ? 1 : 0));
      if (q.limit) rows = rows.slice(0, q.limit);
      return { rows };
    };
    const chain = {
      select(cols) { q.columns = cols; return chain; },
      eq(c, v) { q.filters.push(["eq", c, v]); return chain; },
      gte(c, v) { q.filters.push(["gte", c, v]); return chain; },
      in(c, v) { q.filters.push(["in", c, v]); return chain; },
      gt(c, v) { q.filters.push(["gt", c, v]); return chain; },
      order(c) { q.order = c; return chain; },
      limit(n) { q.limit = n; return chain; },
      update(p) { q.op = "update"; q.payload = p; return chain; },
      delete() { q.op = "delete"; return chain; },
      insert(p) { q.op = "insert"; q.payload = p; return chain; },
      async maybeSingle() {
        const { rows, error } = run();
        if (error) return { data: null, error };
        if (rows.length > 1) return { data: null, error: { message: "multiple rows" } };
        return { data: pick(rows[0]) || null, error: null };
      },
      async single() {
        const { rows, error } = run();
        if (error) return { data: null, error };
        if (rows.length !== 1) return { data: null, error: { message: "not exactly one row" } };
        return { data: pick(rows[0]), error: null };
      },
      then(resolve, reject) {
        try { const { rows, error } = run(); resolve({ data: error ? null : rows.map(pick), error: error || null }); } catch (e) { reject(e); }
      },
    };
    return chain;
  },
};

const supabasePath = path.join(__dirname, "..", "src", "config", "supabase.js");
require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: db };
const auditPath = path.join(__dirname, "..", "src", "middleware", "audit.js");
const realAudit = require(auditPath);
const audits = [];
require.cache[auditPath].exports = { ...realAudit, createAuditLog: async (e) => { audits.push(e); } };

const svc = require("../src/services/teamService");
const ctl = require("../src/controllers/teamController");

const fakeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const req = ({ clinicId = A, role = "admin", userId = ADMIN_A, body = {}, params = {} } = {}) =>
  ({ user: { id: userId, role, clinicId }, clinicId, body, params, headers: {}, connection: {}, query: {} });
const call = async (fn, r) => { const res = fakeRes(); await fn(r, res); return res; };
const member = (id) => db.tables.team_members.find((m) => m.id === id);
const WEEK = { mon: [["09:00", "13:00"], ["14:00", "18:00"]], tue: [["10:00", "16:00"]] };

test.beforeEach(() => { db.reset(); audits.length = 0; });

// ── rules (no database) ──

test("T1 a member is checked: name required, hours use the opening-hours rules, ids and flags validated", () => {
  const ok = svc.checkMember({ display_name: "  Dr   Rao ", title: "Orthodontist", bookable: false, weekly_hours: WEEK, all_services: false,
    service_ids: [BRACES_A, BRACES_A.toUpperCase()], sort_order: 2, clinic_id: B, id: "x" });
  assert.strictEqual(ok.error, undefined);
  assert.strictEqual(ok.row.display_name, "Dr Rao");
  assert.strictEqual(ok.row.clinic_id, undefined, "clinic_id from the body is ignored");
  assert.deepStrictEqual(ok.serviceIds, [BRACES_A]);
  assert.deepStrictEqual(ok.row.weekly_hours.mon, [["09:00", "13:00"], ["14:00", "18:00"]]);
  assert.deepStrictEqual(ok.row.weekly_hours.sun, []);
  assert.strictEqual(svc.checkMember({ display_name: "A", weekly_hours: null }).row.weekly_hours, null);
  for (const bad of [
    {}, { display_name: "" }, { display_name: "<b>x</b>" }, { display_name: "{{ $env }}" }, { display_name: "x".repeat(81) },
    { display_name: "A", title: "<i>" }, { display_name: "A", bookable: "yes" }, { display_name: "A", all_services: 1 },
    { display_name: "A", user_id: "abc" }, { display_name: "A", weekly_hours: { mon: [["10:00", "09:00"]] } },
    { display_name: "A", weekly_hours: { funday: [] } }, { display_name: "A", weekly_hours: [] },
    { display_name: "A", service_ids: "x" }, { display_name: "A", service_ids: ["nope"] }, { display_name: "A", sort_order: 1000 },
    { display_name: "A", sort_order: 1.5 }, null, [],
  ]) assert.ok(svc.checkMember(bad).error, JSON.stringify(bad));
  assert.ok(svc.checkMember({}, { id: RAO }).error, "an update with nothing to change is refused");
  assert.deepStrictEqual(svc.checkMember({ title: null }, { id: RAO }).row, { title: null });
});

test("T2 days off: whole days, not in the past, at most a year, end defaults to start", () => {
  const today = "2026-12-21";
  assert.deepStrictEqual(svc.checkTimeOff({ starts_on: "2026-12-24" }, today).row, { starts_on: "2026-12-24", ends_on: "2026-12-24", reason: null });
  assert.strictEqual(svc.checkTimeOff({ starts_on: "2026-12-20", ends_on: "2026-12-21", reason: " Leave " }, today).row.reason, "Leave");
  for (const bad of [
    {}, { starts_on: "2026-02-30" }, { starts_on: "24-12-2026" }, { starts_on: "2026-12-25", ends_on: "2026-12-24" },
    { starts_on: "2026-12-01", ends_on: "2026-12-20" }, { starts_on: "2026-12-24", ends_on: "2028-01-01" },
    { starts_on: "2026-12-24", reason: "<b>" }, null,
  ]) assert.ok(svc.checkTimeOff(bad, today).error, JSON.stringify(bad));
  assert.strictEqual(svc.overlaps({ starts_on: "2026-12-24", ends_on: "2026-12-26" }, { starts_on: "2026-12-26", ends_on: "2026-12-27" }), true);
  assert.strictEqual(svc.overlaps({ starts_on: "2026-12-24", ends_on: "2026-12-25" }, { starts_on: "2026-12-26", ends_on: "2026-12-27" }), false);
});

test("T3 labels follow the business type; unknown types say Team members", () => {
  assert.deepStrictEqual(svc.staffLabel("salon_spa"), { one: "Stylist", many: "Stylists" });
  assert.deepStrictEqual(svc.staffLabel("dental_clinic"), { one: "Doctor", many: "Doctors" });
  assert.deepStrictEqual(svc.staffLabel("nonsense"), { one: "Team member", many: "Team members" });
  const types = Object.keys(require("../src/services/businessSettingsService").BUSINESS_TYPES);
  for (const t of types) assert.ok(svc.STAFF_LABELS[t], `label for ${t}`);
});

// ── list ──

test("T4 list: own business only, upcoming days off only, service ids, label; logins for admins only", async () => {
  const res = await call(ctl.listTeam, req());
  assert.strictEqual(res.statusCode, 200);
  const d = res.body.data;
  assert.deepStrictEqual(d.label, { one: "Doctor", many: "Doctors" });
  assert.deepStrictEqual(d.members.map((m) => m.id), [RAO]);
  assert.deepStrictEqual(d.members[0].service_ids, [BRACES_A]);
  assert.deepStrictEqual(d.members[0].time_off.map((t) => t.reason), ["Conference"], "past days off are left out");
  assert.ok(!JSON.stringify(d).includes("B private") && !JSON.stringify(d).includes(HAIR_B), "nothing of business B");
  assert.deepStrictEqual(d.logins.map((l) => l.id).sort(), [ADMIN_A, DOC_A, OFF_A].sort(), "own logins, no super admin, no B");
  assert.strictEqual(d.members[0].login, null);
  const staff = (await call(ctl.listTeam, req({ role: "receptionist", userId: DOC_A }))).body.data;
  assert.strictEqual(staff.logins, undefined);
  assert.strictEqual(staff.members[0].login, undefined);
  const b = (await call(ctl.listTeam, req({ clinicId: B, userId: ADMIN_B }))).body.data;
  assert.deepStrictEqual(b.label, { one: "Stylist", many: "Stylists" });
  assert.deepStrictEqual(b.members.map((m) => m.id), [ASHA_B]);
  assert.strictEqual((await call(ctl.listTeam, req({ clinicId: null }))).statusCode, 400);
});

// ── add / update / delete ──

test("T5 add: saved for the caller's business, services and login checked, audit written", async () => {
  const res = await call(ctl.addMember, req({ body: { display_name: "Dr Meera", user_id: DOC_A, all_services: false, service_ids: [CLEAN_A], weekly_hours: WEEK, clinic_id: B } }));
  assert.strictEqual(res.statusCode, 201);
  const m = member(res.body.data.member.id);
  assert.strictEqual(m.clinic_id, A);
  assert.strictEqual(m.user_id, DOC_A);
  assert.deepStrictEqual(db.tables.team_member_services.filter((x) => x.team_member_id === m.id).map((x) => [x.clinic_id, x.service_id]), [[A, CLEAN_A]]);
  assert.strictEqual(audits[0].details.area, "team");
});

test("T6 add refuses: duplicate name (any case), another business's service or login, super admin, disabled login, login already linked", async () => {
  const add = (body) => call(ctl.addMember, req({ body: { display_name: "New", ...body } }));
  assert.strictEqual((await add({ display_name: "dr rao" })).statusCode, 409);
  assert.strictEqual((await add({ service_ids: [HAIR_B] })).statusCode, 400);
  assert.strictEqual((await add({ user_id: ADMIN_B })).statusCode, 400);
  assert.strictEqual((await add({ user_id: SUPER })).statusCode, 400);
  assert.strictEqual((await add({ user_id: OFF_A })).statusCode, 400);
  member(RAO).user_id = DOC_A;
  assert.strictEqual((await add({ user_id: DOC_A })).statusCode, 409);
  assert.strictEqual(db.tables.team_members.length, 2, "nothing was added");
  assert.strictEqual((await add({ display_name: "" })).statusCode, 400);
});

test("T7 add: if saving the service list fails, the member is removed again (all or nothing)", async () => {
  db.failInsertOn = null;
  const orig = db.from.bind(db);
  db.from = (t) => { if (t === "team_member_services") db.failInsertOn = "team_member_services"; else db.failInsertOn = null; return orig(t); };
  const res = await call(ctl.addMember, req({ body: { display_name: "Half", all_services: false, service_ids: [CLEAN_A] } }));
  db.from = orig;
  assert.strictEqual(res.statusCode, 500);
  assert.ok(!db.tables.team_members.some((m) => m.display_name === "Half"));
});

test("T8 update: only sent fields change; service list replaced exactly; another business's member = 404", async () => {
  const res = await call(ctl.updateMember, req({ params: { id: RAO }, body: { title: "Senior orthodontist", service_ids: [CLEAN_A] } }));
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(member(RAO).title, "Senior orthodontist");
  assert.strictEqual(member(RAO).display_name, "Dr Rao");
  assert.deepStrictEqual(db.tables.team_member_services.filter((x) => x.team_member_id === RAO).map((x) => x.service_id), [CLEAN_A]);
  const cross = await call(ctl.updateMember, req({ params: { id: ASHA_B }, body: { title: "Mine now" } }));
  assert.strictEqual(cross.statusCode, 404);
  assert.strictEqual(member(ASHA_B).title, null);
  assert.strictEqual((await call(ctl.updateMember, req({ params: { id: "not-a-uuid" }, body: { title: "x" } }))).statusCode, 404);
  // keeping its own name in another case is fine; taking another member's name is not
  assert.strictEqual((await call(ctl.updateMember, req({ params: { id: RAO }, body: { display_name: "DR RAO" } }))).statusCode, 200);
  await call(ctl.addMember, req({ body: { display_name: "Dr Meera" } }));
  assert.strictEqual((await call(ctl.updateMember, req({ params: { id: RAO }, body: { display_name: "dr meera" } }))).statusCode, 409);
  // unlinking a login works; linking its own login again is not "already linked"
  assert.strictEqual((await call(ctl.updateMember, req({ params: { id: RAO }, body: { user_id: DOC_A } }))).statusCode, 200);
  assert.strictEqual((await call(ctl.updateMember, req({ params: { id: RAO }, body: { user_id: DOC_A, title: "x" } }))).statusCode, 200);
  assert.strictEqual((await call(ctl.updateMember, req({ params: { id: RAO }, body: { user_id: null } }))).statusCode, 200);
  assert.strictEqual(member(RAO).user_id, null);
});

test("T9 delete: own member only; days off and services go with it", async () => {
  assert.strictEqual((await call(ctl.deleteMember, req({ params: { id: ASHA_B } }))).statusCode, 404);
  assert.ok(member(ASHA_B));
  assert.strictEqual((await call(ctl.deleteMember, req({ params: { id: RAO } }))).statusCode, 200);
  assert.ok(!member(RAO));
  assert.ok(!db.tables.team_member_services.some((x) => x.team_member_id === RAO));
  assert.ok(!db.tables.team_member_time_off.some((x) => x.team_member_id === RAO));
});

// ── days off ──

test("T10 days off: add for own member, refuse overlaps and another business; delete only own", async () => {
  const add = (id, body) => call(ctl.addTimeOff, req({ params: { id }, body }));
  const ok = await add(RAO, { starts_on: "2099-03-01", ends_on: "2099-03-03", reason: "Leave", clinic_id: B });
  assert.strictEqual(ok.statusCode, 201);
  const row = db.tables.team_member_time_off.find((t) => t.id === ok.body.data.time_off.id);
  assert.deepStrictEqual([row.clinic_id, row.team_member_id], [A, RAO]);
  assert.strictEqual((await add(RAO, { starts_on: "2099-03-03" })).statusCode, 409, "overlap");
  assert.strictEqual((await add(RAO, { starts_on: "2099-01-12", ends_on: "2099-01-15" })).statusCode, 409, "overlaps the conference");
  assert.strictEqual((await add(ASHA_B, { starts_on: "2099-03-10" })).statusCode, 404);
  assert.strictEqual((await add(RAO, { starts_on: "2001-01-01" })).statusCode, 400);
  const del = (id, offId) => call(ctl.deleteTimeOff, req({ params: { id, offId } }));
  assert.strictEqual((await del(ASHA_B, "bbbbbbbb-0000-4000-8000-000000000001")).statusCode, 404);
  assert.strictEqual((await del(RAO, "bbbbbbbb-0000-4000-8000-000000000001")).statusCode, 404, "B's entry through A's member");
  assert.ok(db.tables.team_member_time_off.some((t) => t.reason === "B private"));
  assert.strictEqual((await del(RAO, ok.body.data.time_off.id)).statusCode, 200);
});

// ── wiring ──

test("T11 routes: viewing for any staff, every change needs admin, all behind clinic isolation", () => {
  const router = require("../src/routes/clinic");
  const { requireAdmin } = require("../src/middleware/role");
  const { enforceClinicIsolation } = require("../src/middleware/clinic");
  assert.strictEqual(router.stack[0].handle, enforceClinicIsolation);
  const routes = router.stack.filter((l) => l.route && l.route.path.startsWith("/team"));
  const seen = routes.map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  assert.deepStrictEqual(seen, ["get /team", "post /team", "put /team/:id", "delete /team/:id", "post /team/:id/time-off", "delete /team/:id/time-off/:offId"]);
  for (const l of routes) {
    const handles = l.route.stack.map((s) => s.handle);
    if (l.route.methods.get) assert.ok(!handles.includes(requireAdmin));
    else assert.ok(handles.includes(requireAdmin), `${l.route.path} needs admin`);
  }
});

test("T12 delete refused while the person has an upcoming booking (own business only); a past one does not block", async () => {
  const soon = new Date(Date.now() + 86400000).toISOString();
  const later = new Date(Date.now() + 86400000 + 1800000).toISOString();
  const past = new Date(Date.now() - 86400000).toISOString();
  db.tables.appointments.push({ id: "ap0", clinic_id: A, lane: RAO, status: "booked", starts_at: past, ends_at: past });
  db.tables.appointments.push({ id: "ap1", clinic_id: A, lane: RAO, status: "booked", starts_at: soon, ends_at: later });
  let d = await call(ctl.deleteMember, req({ params: { id: RAO } }));
  assert.strictEqual(d.statusCode, 409);
  assert.match(d.body.message, /upcoming bookings/);
  assert.ok(member(RAO));
  // A cancelled upcoming booking doesn't block; neither does another business's row with the same lane id.
  db.tables.appointments[1].status = "cancelled";
  db.tables.appointments.push({ id: "ap2", clinic_id: B, lane: RAO, status: "booked", starts_at: soon, ends_at: later });
  d = await call(ctl.deleteMember, req({ params: { id: RAO } }));
  assert.strictEqual(d.statusCode, 200);
});

test("T13 calendar address: saved when valid, cleared with empty, refused when odd", async () => {
  let u = await call(ctl.updateMember, req({ params: { id: RAO }, body: { calendar_id: "abc123@group.calendar.google.com" } }));
  assert.strictEqual(u.statusCode, 200);
  assert.strictEqual(member(RAO).calendar_id, "abc123@group.calendar.google.com");
  db.tables.business_settings.push({ clinic_id: "99999999-0000-4000-8000-000000000009", main_calendar_id: "main@other.test" }); // another business
  u = await call(ctl.updateMember, req({ params: { id: RAO }, body: { calendar_id: "Main@other.test" } }));
  assert.strictEqual(u.statusCode, 409, "another business's calendar is refused");
  assert.strictEqual(member(RAO).calendar_id, "abc123@group.calendar.google.com");
  u = await call(ctl.updateMember, req({ params: { id: RAO }, body: { calendar_id: "not a calendar" } }));
  assert.strictEqual(u.statusCode, 400);
  assert.strictEqual(svc.checkMember({ calendar_id: "x@y" }, {}).row.calendar_id, "x@y");
  assert.ok(svc.checkMember({ calendar_id: 5 }, {}).error);
  u = await call(ctl.updateMember, req({ params: { id: RAO }, body: { calendar_id: "" } }));
  assert.strictEqual(u.statusCode, 200);
  assert.strictEqual(member(RAO).calendar_id, null);
});
