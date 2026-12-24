import Link from "next/link";
import { CheckCircle2, CircleAlert, Clock3, Download } from "lucide-react";
import { notFound } from "next/navigation";
import { DocumentViewTracker } from "@/components/DocumentViewTracker";
import { PrintInvoiceButton } from "@/components/PrintInvoiceButton";
import {
  aud,
  billingDocumentKind,
  estimateDecision,
  estimateExpired,
  invoiceDate,
  invoiceVersionLabel,
  paymentTotals,
  snapshotValue,
  type InvoiceLedgerEvent,
} from "@/lib/invoices";
import { readClientInvoice } from "@/lib/invoice-document-access";
import { readInvoiceItems } from "@/lib/invoice-document";
import { readInvoiceLedger } from "@/lib/invoice-ledger";
import { estimateDecisionAction } from "./actions";
import styles from "./invoice.module.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "Billing document | RXNCOR", robots: { index: false, follow: false } };

const decisionMessages: Record<string, string> = {
  accepted: "Thank you. Your acceptance has been recorded and RXNCOR has been notified.",
  declined: "Your decision has been recorded and RXNCOR has been notified.",
  invalid: "Enter your name and tick the confirmation box before submitting.",
  "rate-limited": "Too many attempts were made. Please wait and try again.",
  unavailable: "This estimate can no longer accept a decision.",
  "already-recorded": "A decision has already been recorded for this estimate.",
  error: "The decision could not be recorded. Please try again or reply to the email.",
};

function prettyDate(value: string) {
  return new Intl.DateTimeFormat("en-AU", { dateStyle: "long", timeZone: "Australia/Melbourne" }).format(new Date(`${value}T00:00:00+10:00`));
}

export default async function InvoicePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ decision?: string }>;
}) {
  const [{ token }, query] = await Promise.all([params, searchParams]);
  const document = await readClientInvoice(token);
  if (!document) notFound();
  const { db, invoice, isAdmin } = document;
  const [items, { data: auditRows, error: ledgerError }] = await Promise.all([
    readInvoiceItems(db, invoice.id, invoice.updated_at),
    readInvoiceLedger(db, invoice.id),
  ]);
  if (ledgerError) throw new Error("Billing document is temporarily unavailable. Please try again.");
  const events = (auditRows ?? []) as InvoiceLedgerEvent[];
  const kind = billingDocumentKind(invoice);
  const isEstimate = kind === "estimate";
  const label = isEstimate ? "Estimate" : invoice.gst_cents > 0 && invoice.issuer_snapshot?.abn ? "Tax invoice" : "Invoice";
  const issuer = (invoice.issuer_snapshot || {}) as Record<string, string>;
  const payment = (invoice.payment_snapshot || {}) as Record<string, string>;
  const totals = paymentTotals(invoice, events);
  const decision = isEstimate ? estimateDecision(events) : null;
  const discountCents = snapshotValue<number>(invoice, "discount_cents", 0);
  const depositPercent = snapshotValue<number>(invoice, "deposit_percent", 0);
  const depositCents = Math.round(invoice.total_cents * depositPercent / 100);
  const purchaseOrder = snapshotValue<string>(invoice, "purchase_order", "");
  const finalDate = isEstimate ? snapshotValue(invoice, "valid_until", invoice.due_date) : invoice.due_date;
  const isOverdue = !isEstimate && totals.balance > 0 && invoice.status === "sent" && invoice.due_date < invoiceDate();
  const expired = isEstimate && estimateExpired(invoice);
  const canDecide = isEstimate && !decision && invoice.status === "sent" && !expired;
  const hasPaymentDetails = !isEstimate && (payment.pay_id || (payment.bsb && payment.account_number));

  return (
    <main className={styles.shell}>
      {!isAdmin && invoice.status !== "draft" && invoice.status !== "void" ? <DocumentViewTracker token={token} /> : null}
      <div className={styles.tools}>
        <Link className={styles.studioLink} href="/" aria-label="RXNCOR Studio home">RXNCOR <span>Client document</span></Link>
        <div className={styles.toolActions}>
          <PrintInvoiceButton />
          <a className={styles.downloadPdf} href={`/invoice/${token}/pdf`} download><Download size={17} aria-hidden="true" />Download PDF</a>
        </div>
      </div>
      {invoice.status === "draft" ? <div className={styles.message}>Draft preview — visible only to the studio. This document has not been sent.</div> : null}
      {expired && !decision && invoice.status === "sent" ? <div className={styles.message}>This estimate has expired. Contact RXNCOR for an updated estimate.</div> : null}
      {query.decision && decisionMessages[query.decision] ? <div className={styles.message} role="status">{decisionMessages[query.decision]}</div> : null}
      <article className={styles.invoice}>
        {invoice.status === "void" ? <div className={styles.void}>VOID</div> : null}
        <header className={styles.header}>
          <div className={styles.brand}><b>RXNCOR</b><span>PHOTO / VIDEO / PRODUCTION</span></div>
          <div className={styles.documentTitle}><span>{invoiceVersionLabel(invoice)}</span><h1>{label}</h1></div>
        </header>

        {decision || isOverdue || totals.balance === 0 && !isEstimate ? (
          <div className={`${styles.stateBanner} ${decision === "declined" || isOverdue ? styles.stateWarning : ""}`}>
            {decision === "accepted" || decision === "converted" || totals.balance === 0 ? <CheckCircle2 size={20} /> : decision === "declined" || isOverdue ? <CircleAlert size={20} /> : <Clock3 size={20} />}
            <div>
              <strong>{decision === "accepted" ? "Estimate accepted" : decision === "declined" ? "Estimate declined" : decision === "converted" ? "Converted to invoice" : totals.balance === 0 ? "Paid in full" : "Payment overdue"}</strong>
              <span>{decision ? "This client decision is recorded in the studio activity log." : totals.balance === 0 ? "Thank you. No balance remains on this invoice." : `The remaining balance is ${aud(totals.balance)}.`}</span>
            </div>
          </div>
        ) : null}

        <section className={styles.meta}>
          <div><small>FROM</small><strong>{issuer.business_name || "RXNCOR Studio"}</strong><span>{issuer.issuer_name || "Malindu Herath"}</span><span>{issuer.email}</span><span>{issuer.phone}</span><span>{issuer.address}</span>{issuer.abn ? <span>ABN {issuer.abn}</span> : null}</div>
          <div><small>{isEstimate ? "PREPARED FOR" : "BILL TO"}</small><strong>{invoice.client_name}</strong><span>{invoice.client_email}</span><span>{invoice.client_phone}</span><span>{invoice.client_address}</span></div>
          <dl><dt>{label}</dt><dd>{invoice.invoice_number}</dd><dt>Issued</dt><dd>{prettyDate(invoice.issue_date)}</dd><dt>{isEstimate ? "Valid until" : "Due"}</dt><dd>{prettyDate(finalDate)}</dd>{invoice.project_title ? <><dt>Project</dt><dd>{invoice.project_title}</dd></> : null}{purchaseOrder ? <><dt>PO / ref</dt><dd>{purchaseOrder}</dd></> : null}</dl>
        </section>

        <div className={styles.tableWrap}>
          <table><thead><tr><th>Description</th><th>Setting</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>{items.map((item) => <tr key={item.id}><td><strong>{item.description}</strong><small>{item.category}</small></td><td data-label="Setting">{item.work_context}</td><td data-label="Quantity">{item.quantity} {item.unit}</td><td data-label="Rate">{aud(item.unit_price_cents)}</td><td data-label="Amount">{aud(item.line_total_cents)}</td></tr>)}</tbody></table>
        </div>

        <div className={styles.summaryArea}>
          <div className={styles.commercialCopy}>{invoice.notes ? <div><small>PROJECT NOTE</small><p>{invoice.notes}</p></div> : null}{invoice.terms ? <div><small>TERMS</small><p>{invoice.terms}</p></div> : null}</div>
          <dl className={styles.totals}><dt>Subtotal</dt><dd>{aud(invoice.subtotal_cents)}</dd>{discountCents > 0 ? <><dt>Discount</dt><dd>−{aud(discountCents)}</dd></> : null}{invoice.gst_cents > 0 ? <><dt>GST ({invoice.gst_rate}%)</dt><dd>{aud(invoice.gst_cents)}</dd></> : null}<dt>Total AUD</dt><dd>{aud(invoice.total_cents)}</dd>{!isEstimate && totals.paid > 0 ? <><dt>Paid</dt><dd>−{aud(totals.paid)}</dd><dt className={styles.balance}>Balance</dt><dd className={styles.balance}>{aud(totals.balance)}</dd></> : null}{depositCents > 0 && totals.paid === 0 && !["draft", "void"].includes(invoice.status) ? <><dt className={styles.deposit}>Deposit requested</dt><dd className={styles.deposit}>{aud(depositCents)}</dd></> : null}</dl>
        </div>

        {!isEstimate && totals.entries.length ? (
          <section className={styles.payments}><small>PAYMENT HISTORY</small><div>{totals.entries.map((entry) => <div className={entry.reversed ? styles.reversed : undefined} key={entry.paymentId}><span><strong>{entry.receivedOn}</strong><small>{entry.method}{entry.reference ? ` · ${entry.reference}` : ""}{entry.reversed ? " · Reversed" : ""}</small></span><b>{aud(entry.amountCents)}</b></div>)}</div></section>
        ) : null}

        {canDecide ? (
          <section className={styles.decision}>
            <div><small>CLIENT DECISION</small><h2>Approve this estimate</h2><p>Confirm your name, then accept or decline. RXNCOR will receive a time-stamped record.</p></div>
            <form action={estimateDecisionAction}>
              <input name="token" type="hidden" value={token} />
              <label>Your name<input name="confirmed_by" defaultValue={invoice.client_name} required /></label>
              <label className={styles.confirm}><input name="confirm" type="checkbox" required /> I am authorised to make this decision.</label>
              <div><button name="decision" value="accepted" type="submit">Accept estimate</button><button className={styles.decline} name="decision" value="declined" type="submit">Decline</button></div>
            </form>
          </section>
        ) : null}

        <footer className={styles.footer}>
          <div><small>{isEstimate ? "NEXT STEP" : "PAYMENT"}</small>{invoice.status === "void" ? <span>This document is void. No payment is required.</span> : invoice.status === "draft" ? <span>Draft for review. No payment is requested.</span> : isEstimate ? <span>{canDecide ? "Accept the estimate above or reply to the email with any questions." : "Contact RXNCOR with any questions about this estimate."}</span> : hasPaymentDetails ? <>{payment.pay_id ? <strong>PayID {payment.pay_id}</strong> : null}{payment.bsb && payment.account_number ? <><span>{payment.bank_name || "Bank transfer"}</span><span>Account name {payment.account_name || issuer.issuer_name}</span><span>BSB {payment.bsb} · Account {payment.account_number}</span></> : null}<span>Reference {invoice.invoice_number}</span></> : <span>Contact RXNCOR for payment details.</span>}</div>
          <div><small>QUESTIONS</small><span>Reply to the delivery email or contact {issuer.email || "RXNCOR Studio"}.</span></div>
        </footer>
      </article>
    </main>
  );
}
