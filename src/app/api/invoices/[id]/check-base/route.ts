import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase-server';
import { checkInvoicePayment, invoicePayLink } from '@/lib/gloam-base';
import { sendPaymentNotification } from '@/lib/email';

async function loadInvoice(id: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, user: null, invoice: null };
  const { data: invoice } = await supabase
    .from('invoices').select('*').eq('id', id).single();
  return { supabase, user, invoice };
}

// GET: the pay link (opens the Gloam app with the amount and invoice note prefilled).
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const { user, invoice } = await loadInvoice(id);
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  if (!invoice || invoice.chain !== 'base') {
    return NextResponse.json({ error: 'Not a Base invoice' }, { status: 404 });
  }
  const link = await invoicePayLink({
    amountUsdc: String(invoice.amount_usdc),
    invoiceId: id,
    name: invoice.client_name,
  });
  return NextResponse.json({ link });
}

// POST: look for the payment, sweep it, and mark the invoice paid only once the sweep confirms.
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const { supabase, user, invoice } = await loadInvoice(id);
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  if (!invoice || invoice.chain !== 'base') {
    return NextResponse.json({ error: 'Not a Base invoice' }, { status: 404 });
  }
  if (invoice.status === 'paid') return NextResponse.json({ status: 'paid' });

  let result;
  try {
    result = await checkInvoicePayment({
      invoiceId: id,
      amountUsdc: String(invoice.amount_usdc),
    });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Check failed' },
      { status: 502 }
    );
  }

  console.log('gloam check-base result:', JSON.stringify(result));
  if (result.status !== 'paid') return NextResponse.json(result);

  const { error } = await supabase
    .from('invoices')
    .update({
      status: 'paid',
      paid_at: new Date().toISOString(),
      payment_ref: result.sweepHash ?? result.paymentTx,
    })
    .eq('id', id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  await sendPaymentNotification({
    toEmail: user.email!,
    clientName: invoice.client_name,
    amountUsdc: invoice.amount_usdc,
  });

  return NextResponse.json(result);
}