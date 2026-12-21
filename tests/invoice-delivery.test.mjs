import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTs } from "./helpers/load-ts.mjs";
import { invoice } from "./fixtures/invoice.mjs";

const billing = loadTs(new URL("../lib/invoices.ts", import.meta.url));
const version = "2026-12-22T00:00:00Z";

function setup({ status = "draft", allowed = true, concurrentStatus, delivery = { sent: 0, failed: 1, quota: "monthly" } } = {}) {
  const row = { ...invoice, status, updated_at: version };
  const audit = [];
  const mail = [];
  const db = { from(table) {
    assert.equal(table, "invoices");
    let patch;
    const filters = new Map();
    const query = {
      select: () => query,
      update: (values) => { patch = values; return query; },
      eq: (key, value) => { filters.set(key, value); return query; },
      maybeSingle: async () => {
        if (patch && concurrentStatus) row.status = concurrentStatus;
        if ([...filters].some(([key, value]) => row[key] !== value)) return { data: null, error: null };
        if (patch) Object.assign(row, patch);
        return { data: { ...row }, error: null };
      },
    };
    return query;
  } };
  const actions = loadTs(new URL("../app/admin/invoices/actions.ts", import.meta.url), {
    "next/cache": { revalidatePath() {} },
    "next/navigation": { redirect: (url) => { throw new Error(url); } },
    "@/config/server-env": {},
    "@/config/site": { siteConfig: { url: "https://studio.example", routes: { adminLogin: "/rxncor-admin" } } },
    "@/lib/admin-auth": { isAdminEmailAllowed: () => allowed },
    "@/lib/supabase/server": { createSupabaseServerClient: async () => ({ auth: { getUser: async () => ({ data: { user: { email: "studio@example.test" } } }) } }) },
    "@/lib/supabase/admin": { createSupabaseAdminClient: () => db },
    "@/lib/audit-log": { logAdminAudit: async (_, entry) => audit.push(entry.action) },
    "@/lib/invoices": billing,
    "@/lib/invoice-ledger": { readInvoiceLedger: async () => ({ data: [], error: null }) },
    "@/lib/invoice-document": { readInvoiceItems: async () => [{}] },
    "@/lib/invoice-pdf": { createInvoicePdf: async () => ({ filename: "test.pdf", bytes: Buffer.from("%PDF-test") }) },
    "@/lib/email": { sendInvoiceEmail: async (input) => { mail.push(input); return delivery; } },
  });
  const submit = (action, expectedVersion = version) => {
    const form = new FormData();
    form.set("invoice_id", row.id);
    form.set("document_version", expectedVersion);
    form.set("invoice_action", action);
    return actions.invoiceStatusAction(form);
  };
  return { row, audit, mail, submit };
}

test("quota rejection keeps the draft private and directs the admin to manual delivery", async () => {
  const h = setup();
  await assert.rejects(h.submit("send"), /notice=email-monthly-quota#manual-delivery/);
  assert.equal(h.row.status, "draft");
  assert.deepEqual(h.audit, []);
  assert.equal(h.mail.length, 1);
});

test("normal email delivery still issues the draft and preserves a concurrent payment", async () => {
  const delivery = { sent: 1, failed: 0, skipped: false };
  const h = setup({ delivery });
  await assert.rejects(h.submit("send"), /notice=send$/);
  assert.equal(h.row.status, "sent");
  assert.equal(h.mail.length, 1);
  assert.deepEqual(h.audit, ["invoice.send"]);

  const paid = setup({ delivery, concurrentStatus: "paid" });
  await assert.rejects(paid.submit("send"), /notice=email-status-error/);
  assert.equal(paid.row.status, "paid");
  assert.equal(paid.mail.length, 1);
});

test("confirming external delivery marks a draft once, without calling the mail provider", async () => {
  const h = setup();
  await assert.rejects(h.submit("manual-sent"), /notice=manual-sent$/);
  assert.equal(h.row.status, "sent");
  assert.ok(h.row.sent_at);
  await assert.rejects(h.submit("manual-sent"), /notice=manual-stale/);
  await assert.rejects(h.submit("send"), /notice=already-issued/);
  assert.deepEqual(h.mail, []);
  assert.deepEqual(h.audit, ["invoice.manual-sent"]);
});

test("manual confirmation respects admin access, version changes and concurrent state changes", async () => {
  const denied = setup({ allowed: false });
  await assert.rejects(denied.submit("manual-sent"), /unauthorized/);
  assert.equal(denied.row.status, "draft");
  const edited = setup();
  await assert.rejects(edited.submit("manual-sent", "old"), /manual-stale/);
  assert.equal(edited.row.status, "draft");
  for (const status of ["paid", "void"]) {
    const h = setup({ concurrentStatus: status });
    await assert.rejects(h.submit("manual-sent"), /manual-stale/);
    assert.equal(h.row.status, status);
    assert.deepEqual(h.audit, []);
    assert.deepEqual(h.mail, []);
  }
});
