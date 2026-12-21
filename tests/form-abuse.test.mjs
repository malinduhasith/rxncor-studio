import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadTs } from "./helpers/load-ts.mjs";

const guard = loadTs(fileURLToPath(new URL("../lib/form-abuse.ts", import.meta.url)));
const legitimate = { name: "Malindu Herath", email: "test@example.com", phone: "", message: "Can you photograph our graduation in Melbourne?" };

test("blocks the observed scam and invisible-character variants", () => {
  for (const message of ["Вам перевод 117709 руб. получить тут https://goo.su/example", "https://GOO.\u200bSU/example", "Claim your prize https://example.com/claim"]) {
    assert.equal(guard.isSpamSubmission({ ...legitimate, message }, ""), true);
  }
});
test("does not block genuine multilingual enquiries or portfolio links", () => {
  for (const message of [legitimate.message, "Здравствуйте, нужна фотосессия на выпускной.", "මගේ උත්සවයේ ඡායාරූප ගැනීමට පුළුවන්ද?", "Here is my mood board: https://pin.it/example and venue https://example.com/venue"]) {
    assert.equal(guard.isSpamSubmission({ ...legitimate, message }, ""), false);
  }
});
test("honeypot and links in the name are rejected", () => {
  assert.equal(guard.isSpamSubmission(legitimate, "https://spam.example"), true);
  assert.equal(guard.isSpamSubmission({ ...legitimate, name: "https://spam.example" }, ""), true);
});
test("the campaign shortener is recognised without blocking ordinary client references", () => {
  assert.equal(guard.hasCampaignShortLink("See HTTPS://WWW.TINY\u200bURL.COM/example"), true);
  for (const text of ["https://venue.example/photos", "https://not-tinyurl.com/venue", "https://tinyurl.com.example.org/venue"]) {
    assert.equal(guard.hasCampaignShortLink(text), false);
  }
});
test("duplicate keys ignore name changes, case and whitespace; booking dates remain distinct", () => {
  const a = guard.publicFormKeys("contact", legitimate, "192.0.2.1");
  const b = guard.publicFormKeys("contact", { ...legitimate, name: "Another name", email: "TEST@EXAMPLE.COM", message: `  ${legitimate.message.toUpperCase()}  ` }, "192.0.2.2");
  assert.equal(a.p_duplicate_hash, b.p_duplicate_hash);
  assert.equal(a.p_email_hash, b.p_email_hash);
  assert.notEqual(a.p_ip_hash, b.p_ip_hash);
  assert.match(a.p_email_hash, /^[a-f0-9]{64}$/);
  assert.notEqual(guard.publicFormKeys("shoot", legitimate, "192.0.2.1", "date1").p_duplicate_hash, guard.publicFormKeys("shoot", legitimate, "192.0.2.1", "date2").p_duplicate_hash);
});

function actionHarness(result = { data: "allowed", error: null }, verify = async () => ({ isBot: false })) {
  const calls = { rpc: 0, insert: 0, email: 0 };
  const attemptedEmail = () => { calls.email++; };
  const inserts = [];
  const actions = loadTs(fileURLToPath(new URL("../app/actions.ts", import.meta.url)), {
    "next/headers": { headers: async () => new Headers() },
    "next/navigation": { redirect: (url) => { throw new Error(url); } },
    "botid/server": { checkBotId: (config) => {
      assert.equal(config.advancedOptions.checkLevel, "basic");
      return verify();
    } },
    "@/lib/email": { sendContactEmails: attemptedEmail, sendShootRequestEmails: attemptedEmail },
    "@/lib/rate-limit": { clientIpFromHeaders: () => "192.0.2.1", checkRateLimit: () => ({ allowed: true }) },
    "@/lib/form-abuse": guard,
    "@/lib/supabase/admin": { createSupabaseAdminClient: () => ({
      rpc: async () => { calls.rpc++; return result; },
      from: (table) => {
        const q = {
          select: () => q, eq: () => q, lt: () => q, gt: () => q,
          limit: async () => ({ data: [], error: null }),
          insert: async (row) => { calls.insert++; inserts.push({ table, row }); return { error: null }; },
        };
        return q;
      },
    }) }
  });
  return { calls, inserts, submit: async (values, action = "submitContactAction") => {
    const form = new FormData();
    for (const [key, value] of Object.entries(values)) form.set(key, value);
    await actions[action](form);
  } };
}
test("known spam never reaches database insert or either email notification", async () => {
  const h = actionHarness();
  await assert.rejects(h.submit({ ...legitimate, message: "Вам перевод 117709 руб. https://goo.su/example" }), /contact=sent/);
  assert.deepEqual(h.calls, { rpc: 0, insert: 0, email: 0 });
});
for (const status of ["duplicate", "rate-limited"]) test(`${status} never sends mail or saves an enquiry`, async () => {
  const h = actionHarness({ data: status, error: null });
  await assert.rejects(h.submit(legitimate), /contact=rate-limited/);
  assert.deepEqual(h.calls, { rpc: 1, insert: 0, email: 0 });
});
const booking = { ...legitimate, shoot_type: "Event", location: "Melbourne", preferred_start_at: "2027-03-01T09:00:00Z", preferred_end_at: "2027-03-01T10:00:00Z" };
for (const [action, values, table, notice] of [
  ["submitContactAction", legitimate, "contact_inquiries", "contact"],
  ["submitShootRequestAction", booking, "shoot_requests", "shoot"],
]) {
  test(`${action} saves a legitimate submission without consuming email quota`, async (t) => {
    const h = actionHarness();
    const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
    await assert.rejects(h.submit(values, action), new RegExp(`${notice}=sent`));
    assert.deepEqual(h.calls, { rpc: 1, insert: 1, email: 0 });
    assert.equal(h.inserts[0].table, table);
    assert.equal(h.inserts[0].row.email, values.email);
    assert.equal(network.mock.callCount(), 0);
  });
  test(`${action} asks for the full link and stores nothing for the blocked shortener`, async () => {
    const h = actionHarness();
    await assert.rejects(h.submit({ ...values, message: "Reference: https://tinyurl.com/example" }, action), /short-link/);
    assert.deepEqual(h.calls, { rpc: 0, insert: 0, email: 0 });
  });
  test(`${action} declines unverified or unavailable browser checks before saving`, async () => {
    for (const verify of [async () => ({ isBot: true }), async () => { throw new Error("check unavailable"); }]) {
      const h = actionHarness(undefined, verify);
      await assert.rejects(h.submit(values, action), /verification/);
      assert.deepEqual(h.calls, { rpc: 0, insert: 0, email: 0 });
    }
  });
}
test("guard outages fail closed without sending mail", async () => {
  const h = actionHarness({ data: null, error: { code: "TEST_UNAVAILABLE" } });
  await assert.rejects(h.submit(legitimate), /contact=error/);
  assert.deepEqual(h.calls, { rpc: 1, insert: 0, email: 0 });
});
