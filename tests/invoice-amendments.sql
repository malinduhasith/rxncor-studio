-- Run against a migrated database. All examples are isolated and rolled back.
begin;
set local plpgsql.check_asserts = on;
do $test$
declare
  original public.invoices%rowtype;
  current_invoice public.invoices%rowtype;
  archive public.invoice_revisions%rowtype;
  billing jsonb := '{"document_kind":"invoice"}';
  fields jsonb := '{"client_name":"Corrected name","subtotal_cents":12000,"total_cents":12000}';
  lines jsonb;
  result text;
  payment jsonb := '{"payment_id":"amendment-test-deposit","amount_cents":3000}';
begin
  insert into public.invoices(invoice_number,client_name,client_email,due_date,status,sent_at,
      subtotal_cents,total_cents,issuer_snapshot)
    values ('QA-'||gen_random_uuid(),'Test studio','fixture@example.invalid',current_date,'sent',now(),
      10000,10000,'{"billing":{"source_document_id":"earlier-estimate"}}') returning * into original;
  insert into public.invoice_items(invoice_id,description,category,quantity,unit,unit_price_cents,line_total_cents)
    values (original.id,'Original service','Editing',1,'hour',10000,10000);
  lines := jsonb_build_array(jsonb_build_object('invoice_id',original.id,'description','Revised service',
    'category','Editing','work_context','Any','quantity',2,'unit','hour','unit_price_cents',6000,
    'line_total_cents',12000,'sort_order',0));

  result := public.commit_invoice_payment(original.id,original.updated_at,'invoice.payment.record','Test deposit',payment,false);
  assert result='payment-recorded', result;
  assert public.save_invoice_document(original.id,original.updated_at,'amend',fields,billing,lines,'')='edit-stale';
  select * into current_invoice from public.invoices where id=original.id;
  assert public.save_invoice_document(original.id,current_invoice.updated_at,'amend',
    '{"total_cents":2000}',billing,lines,'')='below-payments';
  result := public.save_invoice_document(original.id,current_invoice.updated_at,'amend',fields,billing,lines,'Corrected hours');
  assert result='amended', result;
  assert public.commit_invoice_payment(original.id,current_invoice.updated_at,'invoice.payment.record','Test',payment,false)='payment-stale';
  select * into current_invoice from public.invoices where id=original.id;
  assert current_invoice.revision=1 and current_invoice.total_cents=12000 and current_invoice.status='sent';
  assert current_invoice.public_token=original.public_token and current_invoice.sent_at=original.sent_at;
  assert current_invoice.invoice_number=original.invoice_number and current_invoice.issuer_snapshot#>>'{billing,source_document_id}'='earlier-estimate';
  assert (select description from public.invoice_items where invoice_id=original.id)='Revised service';
  select * into strict archive from public.invoice_revisions where invoice_id=original.id and revision=0;
  assert archive.invoice_snapshot->>'client_name'='Test studio' and not archive.invoice_snapshot?'public_token';
  assert archive.items_snapshot->0->>'description'='Original service' and jsonb_array_length(archive.payments_snapshot)=1;
  assert (select metadata->>'note' from public.admin_audit_logs where entity_id=original.id::text and action='invoice.amend')='Corrected hours';
  assert public.save_invoice_document(original.id,current_invoice.updated_at,'amend',fields,billing,lines,'')='unchanged';
  assert public.confirm_invoice_revision_delivery(original.id,original.updated_at)='action-stale';
  assert public.confirm_invoice_revision_delivery(original.id,current_invoice.updated_at)='revision-delivered';
  assert public.confirm_invoice_revision_delivery(original.id,current_invoice.updated_at)='revision-delivered';
  assert (select count(*) from public.admin_audit_logs where entity_id=original.id::text and action='invoice.revision-delivered')=1;

  begin
    perform public.save_invoice_document(original.id,current_invoice.updated_at,'amend',fields,billing,
      jsonb_set(lines,'{0,quantity}','0'),'invalid line');
    raise exception 'An invalid line was saved';
  exception when check_violation then null;
  end;
  assert (select revision from public.invoices where id=original.id)=1;
  assert (select count(*) from public.invoice_revisions where invoice_id=original.id)=1;
  assert (select count(*) from public.admin_audit_logs where entity_id=original.id::text and action='invoice.amend')=1;
  assert (select quantity from public.invoice_items where invoice_id=original.id)=2;

  result := public.save_invoice_document(original.id,current_invoice.updated_at,'amend',
    fields||'{"client_email":"corrected@example.invalid","total_cents":3000}',billing,lines,'Corrected recipient');
  assert result='amended-recipient', result;
  select * into current_invoice from public.invoices where id=original.id;
  assert current_invoice.revision=2 and current_invoice.public_token<>original.public_token;
  assert current_invoice.status='paid' and current_invoice.paid_at is not null;
  assert public.commit_invoice_payment(original.id,current_invoice.updated_at,'invoice.payment.reverse','Test reversal',payment,false)='payment-reversed';
  select * into current_invoice from public.invoices where id=original.id;
  assert public.save_invoice_document(original.id,current_invoice.updated_at,'amend','{"total_cents":1000}',billing,lines,'')='amended';

  -- A historical paid invoice with no ledger carries its original settled amount forward.
  insert into public.invoices(invoice_number,client_name,client_email,due_date,status,total_cents)
    values ('QA-'||gen_random_uuid(),'Legacy','legacy@example.invalid',current_date,'paid',10000) returning * into original;
  insert into public.invoice_items(invoice_id,description,category,quantity,unit,unit_price_cents,line_total_cents)
    values (original.id,'Legacy service','Editing',1,'hour',10000,10000);
  assert public.save_invoice_document(original.id,original.updated_at,'amend',fields,billing,lines,'')='amended';
  select * into current_invoice from public.invoices where id=original.id;
  assert current_invoice.status='sent' and current_invoice.opening_paid_cents=10000 and current_invoice.total_cents=12000;
  update public.invoices set status='void' where id=original.id;
  assert public.save_invoice_document(original.id,current_invoice.updated_at,'amend',fields,billing,lines,'')='edit-locked';
  update public.invoices set status='draft' where id=original.id;
  assert public.save_invoice_document(original.id,current_invoice.updated_at,'amend',fields,billing,lines,'')='edit-locked';
  assert public.save_invoice_document(original.id,current_invoice.updated_at,'draft',fields||'{"notes":"Draft note"}',billing,lines,'')='updated';
  update public.invoices set status='sent',issuer_snapshot='{"billing":{"document_kind":"estimate"}}'
    where id=original.id returning * into current_invoice;
  assert public.save_invoice_document(original.id,current_invoice.updated_at,'amend',fields,'{"document_kind":"estimate"}',lines,'')='edit-locked';

  assert not has_table_privilege('anon','public.invoice_revisions','select');
  assert not has_table_privilege('authenticated','public.invoice_revisions','select');
  assert not has_function_privilege('authenticated',
    'public.save_invoice_document(uuid,timestamptz,text,jsonb,jsonb,jsonb,text)','execute');
  assert has_function_privilege('service_role',
    'public.save_invoice_document(uuid,timestamptz,text,jsonb,jsonb,jsonb,text)','execute');
end;
$test$;
rollback;
