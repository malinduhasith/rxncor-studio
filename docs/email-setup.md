# Email Notifications

The app sends email from server actions only. The API key stays server-side in
Vercel and is never exposed to the browser.

## Recommended Provider

Use Resend with a sending subdomain such as:

```text
mail.rxncor.studio
```

Using a subdomain keeps app notifications separate from your main domain email
and avoids fighting the Squarespace/Mailgun forwarding records already on the
root domain.

## What The App Sends

- The contact and booking forms show an on-screen receipt. Read submissions in Admin under **Inquiries** or **Shoot requests**. These forms send no email.
- Both forms use Vercel BotID Basic, the honeypot and the existing database rate limits. Visitors using a TinyURL are asked for the original link.
- Billing sends PDFs through Resend. If the provider reaches its quota, open the document in Billing and select **Download client PDF** under **Send from my email**. Attach it in your preferred mail app. For a draft, select **Mark as sent** after delivery to activate its client link.
- Admin shoot request update: optional email when you tick "Email client this
  status update".
- Admin album manager: "Email clients" sends the gallery link to assigned
  clients with saved email addresses.
- Admin photo upload: one operational summary email to Malindu when a batch
  finishes or has failures.
- Admin ZIP upload: one operational email to Malindu when a full album ZIP is
  attached.

## Vercel Environment Variables

Add these in Vercel project settings:

```bash
RESEND_API_KEY=
EMAIL_FROM=rxncor.studio <hello@mail.rxncor.studio>
EMAIL_REPLY_TO=hello@rxncor.studio
ADMIN_NOTIFICATION_EMAIL=malinduhasith@gmail.com
```

`EMAIL_FROM` must use a domain or subdomain verified in Resend.

## DNS Setup

1. In Resend, add `mail.rxncor.studio` as a domain.
2. Resend will show DNS records for SPF and DKIM.
3. In Squarespace DNS, add exactly the records Resend gives you.
4. Wait for DNS to propagate, then click Verify in Resend.
5. Optional but recommended: add the DMARC TXT record Resend recommends.

## Test Checklist

1. Verify a contact form submission appears in the admin inbox with no email event.
2. Verify a shoot request appears in admin with no email event.
3. In admin, assign a client with an email to an album.
4. Click "Email clients" in the album manager.
5. Upload one small photo set and confirm the admin upload summary arrives.
6. Upload one small ZIP and confirm the ZIP upload summary arrives.
7. Check Resend logs if anything does not arrive.
