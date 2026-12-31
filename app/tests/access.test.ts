import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, openDatabase, signUp } from "./db";

let db: PGlite;
let amina: string, brian: string, staff: string; // two clients and an admin
let drOtieno: string, drWanjiru: string; // approved therapists
let otieno: string, wanjiru: string; // their therapist rows
let pastSlot: string, soonSlot: string, openSlot: string;
let done: string, soon: string; // Amina's finished and coming bookings with Dr Otieno
let session: string, group: string;

const one = async (sql: string, params: unknown[] = []) => (await db.query<{ id: string }>(sql, params)).rows[0].id;
const value = async (sql: string, params: unknown[] = []) => Object.values((await db.query<Record<string, unknown>>(sql, params)).rows[0])[0];
const denied = /permission denied|row-level security/;

async function therapist(profile: string) {
  return one(
    `insert into therapists (profile_id, license_number, session_rate_kes, verification_status, approved_at)
     values ($1, 'CPB/1', 2000, 'approved', now()) returning id`,
    [profile],
  );
}
const slot = (t: string, from: string, status = "open") =>
  one(
    `insert into availability_slots (therapist_id, starts_at, ends_at, status)
     values ($1, now() + $2::interval, now() + $2::interval + interval '1 hour', $3) returning id`,
    [t, from, status],
  );
const booking = (client: string, t: string, s: string, status: string) =>
  one("insert into bookings (client_id, therapist_id, slot_id, status, amount_kes) values ($1, $2, $3, $4, 2000) returning id", [client, t, s, status]);

beforeAll(async () => {
  db = await openDatabase(process.env.UP_TO);
  amina = await signUp(db, "amina", "client");
  brian = await signUp(db, "brian", "client");
  staff = await signUp(db, "staff", "client");
  await db.query("update profiles set role = 'admin' where id = $1", [staff]); // how an admin is made
  drOtieno = await signUp(db, "otieno", "therapist");
  drWanjiru = await signUp(db, "wanjiru", "therapist");
  otieno = await therapist(drOtieno);
  wanjiru = await therapist(drWanjiru);

  pastSlot = await slot(otieno, "-1 day", "booked");
  soonSlot = await slot(otieno, "1 day", "booked");
  openSlot = await slot(otieno, "2 days");
  done = await booking(amina, otieno, pastSlot, "completed");
  soon = await booking(amina, otieno, soonSlot, "confirmed");

  session = await one("insert into sessions (booking_id, video_room_url) values ($1, 'https://video.test/private') returning id", [done]);
  await db.query("insert into session_notes (session_id, therapist_id, notes) values ($1, $2, 'private note')", [session, otieno]);
  await db.query("insert into messages (booking_id, sender_id, body) values ($1, $2, 'hello doctor')", [done, amina]);
  await db.query("insert into check_ins (client_id, type, answers, score) values ($1, 'phq9', '{1,1,1}', 3)", [amina]);
  await db.query("insert into worksheets (client_id, therapist_id, title, prompt) values ($1, $2, 'Week 1', 'What helped?')", [amina, otieno]);
  await db.query("insert into payments (booking_id, method, amount_kes, status) values ($1, 'mpesa', 2000, 'success')", [done]);
  group = await one(
    `insert into group_sessions (therapist_id, title, starts_at, ends_at, capacity, video_room_url)
     values ($1, 'Calm', now() + interval '1 day', now() + interval '25 hours', 1, 'https://video.test/group') returning id`,
    [otieno],
  );
});

describe("therapy records", () => {
  const records = ["messages", "check_ins", "worksheets", "sessions", "session_notes", "bookings", "payments"];

  it.each(records)("%s are hidden from visitors, other clients and other therapists", async (table) => {
    expect(await value(`select count(*)::int from ${table}`)).toBeGreaterThan(0);
    for (const person of [null, brian, drWanjiru]) expect(await as(db, person, `select 1 from ${table}`)).toHaveLength(0);
  });

  it.each(records.filter((t) => t !== "session_notes"))("%s are open to the client and their therapist", async (table) => {
    for (const person of [amina, drOtieno]) expect((await as(db, person, `select 1 from ${table}`)).length).toBeGreaterThan(0);
  });

  it("clinical notes are for the therapist alone", async () => {
    expect(await as(db, drOtieno, "select notes from session_notes")).toEqual([{ notes: "private note" }]);
    expect(await as(db, amina, "select 1 from session_notes")).toHaveLength(0);
  });

  it.each(["messages", "check_ins", "worksheets", "session_notes"])("staff cannot read %s", async (table) => {
    expect(await as(db, staff, `select 1 from ${table}`)).toHaveLength(0);
  });

  it("a therapist cannot reach a client by making or moving a booking", async () => {
    const own = await booking(drWanjiru, wanjiru, await slot(wanjiru, "-2 hours", "booked"), "confirmed");
    await expect(as(db, drWanjiru, "update bookings set client_id = $1 where id = $2", [amina, own])).rejects.toThrow(denied);
    await expect(
      as(db, drWanjiru, "insert into bookings (client_id, therapist_id, slot_id, amount_kes, status) select $1, therapist_id, slot_id, 0, 'confirmed' from bookings where id = $2", [amina, own]),
    ).rejects.toThrow(denied);
    expect(await as(db, drWanjiru, "select 1 from check_ins")).toHaveLength(0);
    await db.query("delete from bookings where id = $1", [own]);
  });

  it("a therapist cannot write notes on another therapist's session", async () => {
    const bare = await one("insert into sessions (booking_id) values ($1) returning id", [soon]);
    await expect(as(db, drWanjiru, "insert into session_notes (session_id, therapist_id, notes) values ($1, $2, 'x')", [bare, wanjiru])).rejects.toThrow(denied);
    await as(db, drOtieno, "insert into session_notes (session_id, therapist_id, notes) values ($1, $2, 'mine')", [bare, otieno]);
  });

  it("nobody can write in somebody else's chat, or as somebody else", async () => {
    const send = "insert into messages (booking_id, sender_id, body) values ($1, $2, 'hi')";
    await expect(as(db, brian, send, [done, brian])).rejects.toThrow(denied);
    await expect(as(db, amina, send, [done, drOtieno])).rejects.toThrow(denied);
    await as(db, amina, send, [done, amina]);
  });
});

describe("accounts", () => {
  it("asking to be an admin at sign-up makes a client", async () => {
    const id = await signUp(db, "sneaky", "admin");
    expect(await value("select role from profiles where id = $1", [id])).toBe("client");
  });

  it("nobody can change their own role", async () => {
    await expect(as(db, amina, "update profiles set role = 'admin' where id = $1", [amina])).rejects.toThrow(denied);
    await as(db, amina, "update profiles set full_name = 'Amina A' where id = $1", [amina]);
  });

  it("therapists' names are public and their phone and email are not", async () => {
    expect(await as(db, null, "select full_name from profiles order by 1")).toEqual([{ full_name: "otieno" }, { full_name: "wanjiru" }]);
    for (const person of [null, amina, drOtieno]) await expect(as(db, person, "select phone, email from profiles")).rejects.toThrow(denied);
  });

  it("only staff get therapists' contacts", async () => {
    expect(await as(db, staff, "select email from admin_therapist_contacts() order by 1")).toEqual([{ email: "otieno@example.test" }, { email: "wanjiru@example.test" }]);
    expect(await as(db, drOtieno, "select * from admin_therapist_contacts()")).toHaveLength(0);
    await expect(as(db, null, "select * from admin_therapist_contacts()")).rejects.toThrow(denied);
  });
});

describe("therapist approval", () => {
  const apply = `insert into therapists (profile_id, license_number, session_rate_kes, verification_status) values ($1, 'CPB/9', 1500, 'approved')
                 on conflict (profile_id) do update set license_number = excluded.license_number returning id, verification_status as status`;
  const status = (id: string) => value("select verification_status from therapists where id = $1", [id]);

  it("a new application always waits for staff", async () => {
    const id = await signUp(db, "newdoc", "therapist");
    const [row] = await as(db, id, apply, [id]);
    expect(row.status).toBe("pending");
    await as(db, id, "update therapists set verification_status = 'approved', approved_at = now() where profile_id = $1", [id]);
    expect(await status(row.id as string)).toBe("pending");
    expect(await as(db, null, "select 1 from therapists where id = $1", [row.id])).toHaveLength(0);

    await as(db, staff, "update therapists set verification_status = 'rejected' where id = $1", [row.id]);
    await as(db, id, "update therapists set verification_status = 'pending' where id = $1", [row.id]);
    expect(await status(row.id as string)).toBe("pending");

    await as(db, staff, "update therapists set verification_status = 'approved', approved_at = now() where id = $1", [row.id]);
    await as(db, id, "update therapists set bio = 'Hello' where id = $1", [row.id]);
    expect(await status(row.id as string)).toBe("approved");
    await as(db, id, "update therapists set license_number = 'CPB/10' where id = $1", [row.id]);
    expect(await status(row.id as string)).toBe("pending");
  });

  it("a client account cannot apply", async () => {
    await expect(as(db, brian, apply, [brian])).rejects.toThrow(denied);
  });
});

describe("bookings and money", () => {
  it("a client cannot book or pay without the server", async () => {
    await expect(
      as(db, brian, "insert into bookings (client_id, therapist_id, slot_id, status, amount_kes) values ($1, $2, $3, 'confirmed', 0)", [brian, otieno, openSlot]),
    ).rejects.toThrow(denied);
    await expect(as(db, amina, "insert into payments (booking_id, method, amount_kes, status) values ($1, 'mpesa', 1, 'success')", [soon])).rejects.toThrow(denied);
    await expect(as(db, amina, "update bookings set amount_kes = 1 where id = $1", [done])).rejects.toThrow(denied);
  });

  it("a session is only marked finished once it has started", async () => {
    const finish = "update bookings set status = 'completed' where id = $1 returning id";
    expect(await as(db, drOtieno, finish, [soon])).toHaveLength(0);
    const now = await booking(brian, otieno, await slot(otieno, "-10 minutes", "booked"), "confirmed");
    expect(await as(db, amina, finish, [now])).toHaveLength(0);
    await expect(as(db, brian, "update bookings set status = 'refunded' where id = $1", [now])).rejects.toThrow(denied);
    expect(await as(db, brian, finish, [now])).toHaveLength(1);
  });

  it("a payout request cannot pass the balance", async () => {
    const ask = (person: string, amount: number) => as(db, person, "insert into payouts (therapist_id, amount_kes) values ($1, $2)", [otieno, amount]);
    const balance = Number(await value("select sum(amount_kes)::int from bookings where therapist_id = $1 and status = 'completed'", [otieno]));
    await expect(ask(drOtieno, balance + 1)).rejects.toThrow(/up to KES/);
    await expect(ask(drOtieno, -5)).rejects.toThrow(/up to KES/);
    await expect(ask(drWanjiru, 10)).rejects.toThrow(denied);
    await ask(drOtieno, balance);
    await expect(ask(drOtieno, 1)).rejects.toThrow(/up to KES 0/);

    expect(await as(db, drOtieno, "update payouts set status = 'paid' returning id")).toHaveLength(0);
    expect(await as(db, staff, "update payouts set status = 'paid', paid_at = now() returning id")).toHaveLength(1);
  });

  it("a taken slot stays taken", async () => {
    await expect(as(db, drOtieno, "update availability_slots set status = 'open' where id = $1", [soonSlot])).rejects.toThrow(denied);
    expect(await as(db, drOtieno, "delete from availability_slots where id = $1 returning id", [soonSlot])).toHaveLength(0);
    await as(db, drOtieno, "insert into availability_slots (therapist_id, starts_at, ends_at) values ($1, now() + interval '5 days', now() + interval '121 hours')", [otieno]);
    await expect(
      as(db, drWanjiru, "insert into availability_slots (therapist_id, starts_at, ends_at) values ($1, now(), now() + interval '1 hour')", [otieno]),
    ).rejects.toThrow(denied);
  });

  it("only the scheduler releases old bookings", async () => {
    await expect(as(db, amina, "select expire_stale_bookings()")).rejects.toThrow(denied);
    await db.query("select expire_stale_bookings()");
  });
});

describe("reviews", () => {
  const review = "insert into reviews (booking_id, client_id, therapist_id, rating) values ($1, $2, $3, 1)";

  it("take a finished session with that therapist", async () => {
    await expect(as(db, brian, review, [done, brian, otieno])).rejects.toThrow(denied);
    await expect(as(db, amina, review, [soon, amina, otieno])).rejects.toThrow(denied);
    await expect(as(db, amina, review, [done, amina, wanjiru])).rejects.toThrow(denied);
    await as(db, amina, review, [done, amina, otieno]);
  });

  it("are public without saying who wrote them", async () => {
    expect(await as(db, null, "select rating from reviews")).toEqual([{ rating: 1 }]);
    await expect(as(db, null, "select client_id from reviews")).rejects.toThrow(denied);
  });
});

describe("worksheets", () => {
  it("go only to the therapist's own clients", async () => {
    const assign = "insert into worksheets (client_id, therapist_id, title, prompt) values ($1, $2, 't', 'p')";
    await expect(as(db, drWanjiru, assign, [amina, wanjiru])).rejects.toThrow(denied);
    await as(db, drOtieno, assign, [amina, otieno]);
  });

  it("let the client answer and not change the question", async () => {
    await expect(as(db, amina, "update worksheets set prompt = 'other'")).rejects.toThrow(denied);
    expect((await as(db, amina, "update worksheets set client_response = 'Walking', completed_at = now() returning id")).length).toBeGreaterThan(0);
    expect(await as(db, drOtieno, "update worksheets set client_response = 'changed' returning id")).toHaveLength(0);
  });
});

describe("group sessions", () => {
  it("are listed for everyone without the video link", async () => {
    expect(await as(db, null, "select title from group_sessions")).toEqual([{ title: "Calm" }]);
    for (const person of [null, brian, staff]) await expect(as(db, person, "select video_room_url from group_sessions")).rejects.toThrow(denied);
  });

  it("give the link to people who joined, up to the number of seats", async () => {
    await expect(as(db, brian, "insert into group_session_attendees (group_session_id, client_id) values ($1, $2)", [group, brian])).rejects.toThrow(denied);
    const join = "select video_room_url from join_group_session($1)";
    await expect(as(db, null, join, [group])).rejects.toThrow(denied);
    expect(await as(db, amina, join, [group])).toEqual([{ video_room_url: "https://video.test/group" }]);
    expect(await as(db, amina, join, [group])).toHaveLength(1);
    await expect(as(db, brian, join, [group])).rejects.toThrow(/full/);
    expect(await as(db, brian, "select 1 from group_session_attendees")).toHaveLength(0);
  });

  it("can only be started by an approved therapist, for themselves", async () => {
    const create = "insert into group_sessions (therapist_id, title, starts_at, ends_at) values ($1, 'New', now(), now() + interval '1 hour')";
    const id = await signUp(db, "waiting", "therapist");
    const [row] = await as(db, id, "insert into therapists (profile_id, license_number, session_rate_kes) values ($1, 'x', 1) returning id", [id]);
    await expect(as(db, id, create, [row.id])).rejects.toThrow(denied);
    await expect(as(db, drWanjiru, create, [otieno])).rejects.toThrow(denied);
    await as(db, drWanjiru, create, [wanjiru]);
  });
});

describe("licence documents", () => {
  it("open only for the therapist and staff", async () => {
    const add = "insert into storage.objects (bucket_id, name) values ('credentials', $1)";
    await as(db, drOtieno, add, [`${drOtieno}/licence.pdf`]);
    await expect(as(db, drWanjiru, add, [`${drOtieno}/fake.pdf`])).rejects.toThrow(denied);
    for (const person of [null, amina, drWanjiru]) expect(await as(db, person, "select 1 from storage.objects")).toHaveLength(0);
    for (const person of [drOtieno, staff]) expect(await as(db, person, "select 1 from storage.objects")).toHaveLength(1);
  });
});
