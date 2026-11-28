// E2E tests for orbit-crm — drive the real server (dist/index.cjs) over HTTP
// against an isolated SQLite DB. Zero external dependencies: node:test + fetch.
// Run: node --test tests/
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 5177;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
let tmpDir;

before(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "orbit-e2e-"));
  server = spawn(process.execPath, ["dist/index.cjs"], {
    cwd: join(import.meta.dirname, ".."),
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(PORT),
      CRM_DB_PATH: join(tmpDir, "test.db"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // wait for readiness
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/contacts`);
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("server failed to start");
});

after(() => {
  server?.kill();
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

const json = (r) => r.json();

// ── Static app ──────────────────────────────────────────────────────────────
test("serves the SPA at /", async () => {
  const r = await fetch(BASE);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<div id="root"|<script/i);
});

// ── Contact CRUD ────────────────────────────────────────────────────────────
test("create, read, update, delete a contact", async () => {
  const create = await fetch(`${BASE}/api/contacts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" }),
  });
  assert.equal(create.status, 201);
  const contact = await json(create);
  assert.ok(contact.id);

  const got = await json(await fetch(`${BASE}/api/contacts/${contact.id}`));
  assert.equal(got.firstName, "Ada");

  const patched = await fetch(`${BASE}/api/contacts/${contact.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ lastName: "King" }),
  });
  assert.ok(patched.status < 400);
  assert.equal((await json(await fetch(`${BASE}/api/contacts/${contact.id}`))).lastName, "King");

  const del = await fetch(`${BASE}/api/contacts/${contact.id}`, { method: "DELETE" });
  assert.ok(del.status < 400);
  const after = await fetch(`${BASE}/api/contacts/${contact.id}`);
  assert.equal(after.status, 404);
});

test("rejects invalid contact payloads", async () => {
  const r = await fetch(`${BASE}/api/contacts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "not-an-email" }),
  });
  assert.equal(r.status, 400);
});

// ── Interactions ────────────────────────────────────────────────────────────
test("log and list interactions for a contact", async () => {
  const c = await json(
    await fetch(`${BASE}/api/contacts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ firstName: "Grace", lastName: "Hopper" }),
    })
  );
  const log = await fetch(`${BASE}/api/contacts/${c.id}/interactions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ note: "coffee chat", contactedAt: new Date().toISOString() }),
  });
  assert.ok(log.status < 400);
  const list = await json(await fetch(`${BASE}/api/contacts/${c.id}/interactions`));
  assert.ok(Array.isArray(list) && list.length >= 1);
  assert.equal(list[0].note ?? list[list.length - 1].note, "coffee chat");
});

// ── Check-in reminders ──────────────────────────────────────────────────────
// Note: auto-creation of check-in reminders happens client-side; the API
// supports explicit reminder CRUD, which is what we verify here.
test("reminder CRUD: create, list, dismiss, delete", async () => {
  const c = await json(
    await fetch(`${BASE}/api/contacts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ firstName: "Alan", lastName: "Turing" }),
    })
  );
  const create = await fetch(`${BASE}/api/reminders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contactId: c.id,
      type: "check_in",
      title: "Catch up with Alan",
      checkInAfterDays: 180,
      isRecurring: true,
    }),
  });
  assert.equal(create.status, 201);
  const reminder = await json(create);

  const forContact = await json(await fetch(`${BASE}/api/contacts/${c.id}/reminders`));
  assert.ok(forContact.some((r) => r.id === reminder.id));

  const dismiss = await fetch(`${BASE}/api/reminders/${reminder.id}/dismiss`, { method: "POST" });
  assert.equal(dismiss.status, 204);
  const afterDismiss = (await json(await fetch(`${BASE}/api/contacts/${c.id}/reminders`)))
    .find((r) => r.id === reminder.id);
  assert.equal(afterDismiss.isDismissed, true);

  const del = await fetch(`${BASE}/api/reminders/${reminder.id}`, { method: "DELETE" });
  assert.equal(del.status, 204);
  const afterDelete = await json(await fetch(`${BASE}/api/contacts/${c.id}/reminders`));
  assert.ok(!afterDelete.some((r) => r.id === reminder.id));
});

// ── Tags ────────────────────────────────────────────────────────────────────
test("create and list custom tags", async () => {
  const put = await fetch(`${BASE}/api/tags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ connectionTags: ["mentor", "friend"], industryTags: [] }),
  });
  assert.ok(put.status < 400);
  const tags = await json(await fetch(`${BASE}/api/tags`));
  assert.ok(tags.connectionTags.includes("mentor"));
});

// ── Filtering ───────────────────────────────────────────────────────────────
test("contacts list returns all contacts (filtering is client-side)", async () => {
  for (const name of [["Frida", "Kahlo"], ["Diego", "Rivera"]]) {
    await fetch(`${BASE}/api/contacts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ firstName: name[0], lastName: name[1] }),
    });
  }
  const all = await json(await fetch(`${BASE}/api/contacts`));
  assert.ok(Array.isArray(all) && all.length >= 2);
  assert.ok(all.some((c) => c.firstName === "Frida") && all.some((c) => c.firstName === "Diego"));
  // API ignores unknown query params rather than erroring
  const ignored = await fetch(`${BASE}/api/contacts?search=Ada`);
  assert.equal(ignored.status, 200);
});

// ── Bulk import ─────────────────────────────────────────────────────────────
test("bulk import: preview then execute a CSV", async () => {
  const csv = "First Name,Last Name,Email\nMarie,Curie,marie@example.com\nNikola,Tesla,nikola@example.com\n";
  const csvPath = join(tmpDir, "contacts.csv");
  writeFileSync(csvPath, csv);

  const preview = await fetch(`${BASE}/api/import/preview`, {
    method: "POST",
    body: (() => {
      const fd = new FormData();
      fd.append("file", new Blob([csv]), "contacts.csv");
      return fd;
    })(),
  });
  assert.equal(preview.status, 200);
  const pv = await json(preview);
  assert.ok(pv.headers?.length >= 2 || pv.sampleRows?.length >= 1 || pv.rows?.length >= 1);

  const mapping = JSON.stringify(
    Object.fromEntries([["First Name", "firstName"], ["Last Name", "lastName"], ["Email", "email"]])
  );
  const exec = await fetch(`${BASE}/api/import/execute`, {
    method: "POST",
    body: (() => {
      const fd = new FormData();
      fd.append("file", new Blob([csv]), "contacts.csv");
      fd.append("mapping", mapping);
      return fd;
    })(),
  });
  assert.ok(exec.status < 400, `import execute failed: ${exec.status}`);
  const list = await json(await fetch(`${BASE}/api/contacts`));
  assert.ok(list.some((c) => c.firstName === "Marie"), "imported contact not found");
});

// ── vCard (.vcf) import ─────────────────────────────────────────────────────
// Fixture mirrors what iOS/macOS/Google Contacts export: vCard 3.0 with typed
// multi-value TELs, folded lines, escapes, base64 photo, one vCard 4.0 card,
// and a nameless card that must be skipped.
const VCF = [
  "BEGIN:VCARD",
  "VERSION:3.0",
  "N:Gagarin;Yuri;;;",
  "FN:Yuri Gagarin",
  "TEL;type=CELL;type=VOICE:+1 555 0100",
  "TEL;type=HOME:+1 555 0199",
  "EMAIL;type=INTERNET;type=HOME:yuri@example.com",
  "URL:https://yuri.example.com",
  "BDAY:19340309",
  "ORG:Vostok;Cosmonaut Corps",
  "TITLE:Pilot",
  "ADR;type=HOME:;;Lenina St 1;Klushino;;;Russia",
  "NOTE:First human in space\\nSecond line",
  "NOTE:Reunited with Buzz\\; crew of Apollo 8",
  "CATEGORIES:friend,colleague",
  "END:VCARD",
  "BEGIN:VCARD",
  "VERSION:3.0",
  "N:Armstrong;Neil;;;",
  "FN:Neil Armstrong",
  "TEL;TYPE=CELL:+1 555",
  "  0101",
  "EMAIL;TYPE=INTERNET:neil@example.com",
  "BDAY:1969-07-20T00:00:00",
  "PHOTO;TYPE=JPEG;ENCODING=BASE64:",
  " aGVsbG8gd29ybGQ=",
  "X-SOCIALPROFILE;type=instagram:https://instagram.com/neila",
  "END:VCARD",
  "BEGIN:VCARD",
  "VERSION:4.0",
  "N:Doe;Jane;;;",
  "EMAIL:jane@example.com",
  "PHOTO:data:image/png;base64,iVBORw0KGgo=",
  "URL:https://twitter.com/janed",
  "END:VCARD",
  "BEGIN:VCARD",
  "VERSION:3.0",
  "TEL;type=CELL:+1 555 0000",
  "END:VCARD",
].join("\r\n");

test("vCard import: preview parses cards and reports skipped ones", async () => {
  const preview = await fetch(`${BASE}/api/import/vcf/preview`, {
    method: "POST",
    body: (() => {
      const fd = new FormData();
      fd.append("file", new Blob([VCF], { type: "text/vcard" }), "contacts.vcf");
      return fd;
    })(),
  });
  assert.equal(preview.status, 200);
  const pv = await json(preview);

  assert.equal(pv.total, 3, "expected 3 nameable cards");
  assert.equal(pv.contacts.length, 3);
  assert.equal(pv.errors.length, 1, "nameless card should be reported as skipped");
  assert.match(pv.errors[0], /no name found/);

  const yuri = pv.contacts[0];
  assert.equal(yuri.firstName, "Yuri");
  assert.equal(yuri.lastName, "Gagarin");
  assert.equal(yuri.birthday, "1934-03-09");
  assert.equal(yuri.connectionTags.join(","), "friend,colleague");
  const types = yuri.contactMethods.map((m) => m.type);
  assert.deepEqual(
    types.filter((t) => t === "phone").length,
    2,
    "both TELs should survive"
  );
  assert.ok(types.includes("email"));
  assert.ok(types.includes("website"));
  assert.equal(yuri.hasPhoto, false);
  assert.match(yuri.notes, /Company: Vostok/);
  assert.match(yuri.notes, /Job Title: Pilot/);
  assert.match(yuri.notes, /Address: Lenina St 1, Klushino, Russia/);
  assert.match(yuri.notes, /First human in space\nSecond line/);
  assert.match(yuri.notes, /Buzz; crew of Apollo 8/);

  const neil = pv.contacts[1];
  // folded TEL line: "+1 555" + continuation " 0101" → "+1 555 0101"
  const foldedPhone = neil.contactMethods.find((m) => m.value === "+1 555 0101");
  assert.ok(foldedPhone, "folded TEL should unfold to +1 555 0101");
  assert.equal(foldedPhone.type, "phone");
  assert.equal(neil.birthday, "1969-07-20", "BDAY with time component truncates to date");
  assert.equal(neil.hasPhoto, true);
  const ig = neil.contactMethods.find((m) => m.type === "instagram");
  assert.ok(ig, "X-SOCIALPROFILE type=instagram should map to instagram");
  assert.equal(ig.value, "https://instagram.com/neila");

  const jane = pv.contacts[2];
  assert.equal(jane.firstName, "Jane");
  assert.equal(jane.lastName, "Doe");
  assert.equal(jane.hasPhoto, true);
  const tw = jane.contactMethods.find((m) => m.type === "twitter");
  assert.ok(tw, "twitter.com URL should classify as twitter");
  assert.equal(jane.contactMethods.find((m) => m.type === "email")?.value, "jane@example.com");
});

test("vCard import: execute creates contacts with methods, birthday, tags, photo", async () => {
  const exec = await fetch(`${BASE}/api/import/vcf/execute`, {
    method: "POST",
    body: (() => {
      const fd = new FormData();
      fd.append("file", new Blob([VCF], { type: "text/vcard" }), "contacts.vcf");
      return fd;
    })(),
  });
  assert.ok(exec.status < 400, `vcf execute failed: ${exec.status}`);
  const result = await json(exec);
  assert.equal(result.created, 3);
  assert.equal(result.errors.length, 1, "only the nameless card is skipped");
  assert.match(result.errors[0], /no name found/);

  // Verify persisted data
  const list = await json(await fetch(`${BASE}/api/contacts`));
  const yuri = list.find((c) => c.firstName === "Yuri");
  assert.ok(yuri, "Yuri not created");
  assert.equal(yuri.lastName, "Gagarin");
  const yuriMethods = JSON.parse(yuri.contactMethods);
  assert.equal(yuriMethods.filter((m) => m.type === "phone").length, 2);
  assert.equal(yuriMethods.find((m) => m.type === "email")?.value, "yuri@example.com");
  assert.equal(yuri.birthday, "1934-03-09");
  assert.deepEqual(JSON.parse(yuri.connectionTags), ["friend", "colleague"]);

  // Auto interaction + reminder (same convention as CSV import)
  const inter = await json(await fetch(`${BASE}/api/contacts/${yuri.id}/interactions`));
  assert.ok(inter.some((i) => /created \(imported\)/.test(i.note ?? "")), "auto interaction missing");
  const rems = await json(await fetch(`${BASE}/api/contacts/${yuri.id}/reminders`));
  assert.ok(rems.some((r) => r.type === "check_in" && r.checkInAfterDays === 180), "auto check-in reminder missing");

  const neil = list.find((c) => c.firstName === "Neil");
  assert.ok(neil, "Neil not created");
  assert.match(neil.photo ?? "", /^data:image\/jpeg;base64,/, "photo stored as data URL");
  assert.equal(JSON.parse(neil.contactMethods).find((m) => m.type === "instagram")?.value,
    "https://instagram.com/neila");

  const jane = list.find((c) => c.firstName === "Jane");
  assert.ok(jane, "Jane not created");
  assert.match(jane.photo ?? "", /^data:image\/png;base64,iVBORw0KGgo=/, "vCard 4.0 data-URL photo preserved");
});

test("vCard import: garbage upload parses to zero cards without crashing", async () => {
  const preview = await fetch(`${BASE}/api/import/vcf/preview`, {
    method: "POST",
    body: (() => {
      const fd = new FormData();
      fd.append("file", new Blob(["this is not a vcard at all"]), "junk.vcf");
      return fd;
    })(),
  });
  assert.equal(preview.status, 200);
  const pv = await json(preview);
  assert.equal(pv.total, 0);
  assert.deepEqual(pv.contacts, []);

  const exec = await fetch(`${BASE}/api/import/vcf/execute`, {
    method: "POST",
    body: (() => {
      const fd = new FormData();
      fd.append("file", new Blob(["this is not a vcard at all"]), "junk.vcf");
      return fd;
    })(),
  });
  assert.ok(exec.status < 400);
  const result = await json(exec);
  assert.equal(result.created, 0);
});

test("vCard import: quoted-printable soft breaks and UTF-8 decode correctly", async () => {
  // Old Apple exports encode non-ASCII values as quoted-printable with soft
  // line breaks ('=' at end of line) — continuation content must survive.
  const qp = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "FN:Quoted Printable",
    "NOTE;ENCODING=QUOTED-PRINTABLE:Met at caf=C3=A9 and discussed the=",
    " project; call her Monday\\, before noon.",
    "EMAIL;ENCODING=QUOTED-PRINTABLE:qp.t=C3=BCst@example.com",
    "END:VCARD",
  ].join("\r\n");
  const preview = await fetch(`${BASE}/api/import/vcf/preview`, {
    method: "POST",
    body: (() => {
      const fd = new FormData();
      fd.append("file", new Blob([qp]), "qp.vcf");
      return fd;
    })(),
  });
  assert.equal(preview.status, 200);
  const pv = await json(preview);
  assert.equal(pv.total, 1);
  assert.match(pv.contacts[0].notes, /discussed the project; call her Monday, before noon\./);
  const emails = pv.contacts[0].contactMethods.filter((m) => m.type === "email");
  assert.ok(emails.some((m) => m.value === "qp.tüst@example.com"), "QP UTF-8 should decode");
});

test("vCard import: missing file is rejected", async () => {
  const r = await fetch(`${BASE}/api/import/vcf/preview`, { method: "POST" });
  assert.equal(r.status, 400);
});
