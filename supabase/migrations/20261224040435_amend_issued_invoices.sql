alter table public.invoices
  add column revision integer not null default 0 check (revision >= 0),
  add column opening_paid_cents integer not null default 0 check (opening_paid_cents >= 0);

create table public.invoice_revisions (
  invoice_id uuid not null references public.invoices(id) on delete restrict,
  revision integer not null check (revision >= 0),
  invoice_snapshot jsonb not null,
  items_snapshot jsonb not null,
  payments_snapshot jsonb not null,
  primary key (invoice_id, revision)
);
alter table public.invoice_revisions enable row level security;
revoke all on public.invoice_revisions from public, anon, authenticated, service_role;
grant select, insert on public.invoice_revisions to service_role;

-- Header, line items, historical copy and audit entry commit together.
create function public.save_invoice_document(
  p_id uuid, p_version timestamptz, p_mode text, p_fields jsonb, p_billing jsonb,
  p_items jsonb, p_note text
) returns text language plpgsql security invoker set search_path = '' as $$
declare
  original public.invoices%rowtype;
  edited public.invoices%rowtype;
  kind text;
  old_items jsonb;
  comparable_items jsonb;
  payments jsonb;
  paid bigint;
  next_revision integer;
  recipient_changed boolean;
begin
  select * into original from public.invoices where id=p_id for update;
  if not found then return 'missing'; end if;
  if original.updated_at is distinct from p_version then return 'edit-stale'; end if;
  kind := coalesce(original.issuer_snapshot #>> '{billing,document_kind}', 'invoice');
  if kind is distinct from (p_billing->>'document_kind') then return 'type-locked'; end if;
  if not ((p_mode='draft' and original.status='draft')
       or (p_mode='amend' and kind='invoice' and original.status in ('sent','paid')))
       or p_mode is null then return 'edit-locked'; end if;
  if jsonb_typeof(p_items) is distinct from 'array' then return 'invalid'; end if;
  if jsonb_array_length(p_items) not between 1 and 100 then return 'invalid'; end if;

  edited := jsonb_populate_record(original, p_fields);
  edited.status := original.status;
  edited.paid_at := original.paid_at;
  edited.public_token := original.public_token;
  edited.opening_paid_cents := original.opening_paid_cents;
  edited.issuer_snapshot := (case when jsonb_typeof(original.issuer_snapshot)='object' then original.issuer_snapshot else '{}'::jsonb end)
    || jsonb_build_object('billing', (case when jsonb_typeof(original.issuer_snapshot->'billing')='object'
      then original.issuer_snapshot->'billing' else '{}'::jsonb end) || p_billing);
  select coalesce(jsonb_agg(to_jsonb(i) order by i.sort_order,i.id),'[]'),
         coalesce(jsonb_agg(to_jsonb(i)-'id' order by i.sort_order,i.id),'[]')
    into old_items, comparable_items from public.invoice_items i where i.invoice_id=p_id;
  if to_jsonb(original) @> p_fields and edited.issuer_snapshot=original.issuer_snapshot
     and comparable_items=p_items then return 'unchanged'; end if;

  next_revision := original.revision;
  if p_mode='amend' then
    select coalesce(jsonb_agg(to_jsonb(a) order by a.created_at desc,a.id desc),'[]')
      into payments from public.admin_audit_logs a where a.entity_type='invoice' and a.entity_id=p_id::text
        and a.action in ('invoice.payment.record','invoice.payment.reverse');
    -- Older settled invoices predate the payment ledger. Carry the known amount forward.
    if original.status='paid' and not jsonb_path_exists(payments,'$[*] ? (@.action == "invoice.payment.record")') then
      edited.opening_paid_cents := original.total_cents;
    end if;
    select edited.opening_paid_cents + coalesce(sum(greatest(0,(entry#>>'{metadata,amount_cents}')::integer)),0)
      into paid from jsonb_array_elements(payments) entry where entry->>'action'='invoice.payment.record'
      and not exists (select from jsonb_array_elements(payments) reversal
        where reversal->>'action'='invoice.payment.reverse' and reversal#>>'{metadata,payment_id}' =
          coalesce(nullif(entry#>>'{metadata,payment_id}',''),entry->>'id'));
    if edited.total_cents < paid then return 'below-payments'; end if;
    insert into public.invoice_revisions values
      (p_id,original.revision,to_jsonb(original)-'public_token',old_items,payments);
    next_revision := original.revision+1;
    edited.status := case when paid>0 and paid=edited.total_cents then 'paid' else 'sent' end;
    edited.paid_at := case when edited.status='paid' then coalesce(original.paid_at,now()) end;
    recipient_changed := original.client_id is distinct from edited.client_id
      or lower(trim(original.client_email))<>lower(trim(edited.client_email));
    if recipient_changed then edited.public_token := gen_random_uuid(); end if;
  end if;

  update public.invoices set
    client_id=edited.client_id, client_name=edited.client_name, client_email=edited.client_email,
    client_phone=edited.client_phone, client_address=edited.client_address, project_title=edited.project_title,
    issue_date=edited.issue_date, due_date=edited.due_date, notes=edited.notes, terms=edited.terms,
    subtotal_cents=edited.subtotal_cents, gst_rate=edited.gst_rate, gst_cents=edited.gst_cents,
    total_cents=edited.total_cents, issuer_snapshot=edited.issuer_snapshot,
    revision=next_revision, public_token=edited.public_token, opening_paid_cents=edited.opening_paid_cents,
    status=edited.status, paid_at=edited.paid_at, updated_at=clock_timestamp()
    where id=p_id;
  delete from public.invoice_items where invoice_id=p_id;
  insert into public.invoice_items
    (invoice_id,description,category,work_context,quantity,unit,unit_price_cents,line_total_cents,sort_order)
    select p_id,i.description,i.category,i.work_context,i.quantity,i.unit,i.unit_price_cents,i.line_total_cents,i.sort_order
    from jsonb_populate_recordset(null::public.invoice_items,p_items) i;
  insert into public.admin_audit_logs(action,entity_type,entity_id,summary,metadata)
    values (case when p_mode='amend' then 'invoice.amend' else kind||'.update' end,'invoice',p_id::text,
      case when p_mode='amend' then 'Saved revision '||next_revision||' of '||original.invoice_number
        else 'Updated '||original.invoice_number end,
      case when p_mode='amend' then jsonb_build_object('previous_revision',original.revision,'revision',next_revision,
        'previous_total_cents',original.total_cents,'total_cents',edited.total_cents,'note',nullif(left(trim(p_note),320),''))
        else '{}'::jsonb end);
  if recipient_changed then return 'amended-recipient'; end if;
  return case when p_mode='amend' then 'amended' else 'updated' end;
end $$;

-- A payment and an amendment use the same invoice lock and version.
create function public.commit_invoice_payment(
  p_id uuid, p_version timestamptz, p_action text, p_summary text, p_metadata jsonb, p_settled boolean
) returns text language plpgsql security invoker set search_path = '' as $$
declare original public.invoices%rowtype;
begin
  select * into original from public.invoices where id=p_id for update;
  if not found then return 'missing'; end if;
  if original.updated_at is distinct from p_version then return 'payment-stale'; end if;
  if original.status='void' or coalesce(original.issuer_snapshot #>> '{billing,document_kind}','invoice')<>'invoice'
    then return 'payment-locked'; end if;
  if p_action is null or p_action not in ('invoice.payment.record','invoice.payment.reverse') then return 'invalid'; end if;
  insert into public.admin_audit_logs(action,entity_type,entity_id,summary,metadata)
    values (p_action,'invoice',p_id::text,p_summary,p_metadata);
  update public.invoices set status=case when p_settled then 'paid' else 'sent' end,
    paid_at=case when p_settled then coalesce(paid_at,now()) end, updated_at=clock_timestamp() where id=p_id;
  return case when p_action='invoice.payment.record' then 'payment-recorded' else 'payment-reversed' end;
end $$;

create function public.confirm_invoice_revision_delivery(p_id uuid, p_version timestamptz)
returns text language plpgsql security invoker set search_path = '' as $$
declare current_invoice public.invoices%rowtype;
begin
  select * into current_invoice from public.invoices where id=p_id for update;
  if not found then return 'missing'; end if;
  if current_invoice.updated_at is distinct from p_version or current_invoice.revision=0
    or current_invoice.status not in ('sent','paid') then return 'action-stale'; end if;
  if not exists (select from public.admin_audit_logs where entity_type='invoice' and entity_id=p_id::text
    and action='invoice.revision-delivered' and metadata->>'revision'=current_invoice.revision::text) then
    insert into public.admin_audit_logs(action,entity_type,entity_id,summary,metadata) values
      ('invoice.revision-delivered','invoice',p_id::text,'Confirmed manual delivery of revision '||current_invoice.revision,
        jsonb_build_object('revision',current_invoice.revision));
  end if;
  return 'revision-delivered';
end $$;

revoke all on function public.save_invoice_document(uuid,timestamptz,text,jsonb,jsonb,jsonb,text),
  public.confirm_invoice_revision_delivery(uuid,timestamptz),
  public.commit_invoice_payment(uuid,timestamptz,text,text,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.save_invoice_document(uuid,timestamptz,text,jsonb,jsonb,jsonb,text),
  public.confirm_invoice_revision_delivery(uuid,timestamptz),
  public.commit_invoice_payment(uuid,timestamptz,text,text,jsonb,boolean) to service_role;
