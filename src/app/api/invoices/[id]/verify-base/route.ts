import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase-server';
import { settleHeader } from '@/lib/gloam-base';
import { sendPaymentNotification } from '@/lib/email';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }

  const { payment } = await request.json();
  if (!payment || typeof payment !== 'string') {
    return NextResponse.json({ error: 'Payment credential required' }, { status: 400 });
  }

  const { data: invoice } = await supabase
    .from('invoices').select('*').eq('id', id).single();
  if (!invoice || invoice.chain !== 'base' || !invoice.gloam_requirements) {
    return NextResponse.json({ error: 'Not a Base invoice' }, { status: 404 });
  }
  if (invoice.status === 'paid') return NextResponse.json({ status: 'paid' });

  // A credential can only ever settle one invoice.
  const { data: reused } = await supabase
    .from('invoices').select('id').eq('payment_ref', payment).maybeSingle();
  if (reused) {
    return NextResponse.json({ error: 'That payment was already used' }, { status: 409 });
  }

    let result;
  try {
    const requirements =
      typeof invoice.gloam_requirements === 'string'
        ? JSON.parse(invoice.gloam_requirements)
        : invoice.gloam_requirements;
    result = await settleHeader(requirements, payment);
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Verification failed' },
      { status: 502 }
    );
  }

  console.log('gloam_verify_payment result:', JSON.stringify(result));

  if (!result?.grantAccess) {
    return NextResponse.json({ status: 'pending', result });
  }

  const { error } = await supabase
    .from('invoices')
    .update({ status: 'paid', paid_at: new Date().toISOString(), payment_ref: payment })
    .eq('id', id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  await sendPaymentNotification({
    toEmail: user.email!,
    clientName: invoice.client_name,
    amountUsdc: invoice.amount_usdc,
  });

  return NextResponse.json({ status: 'paid', result });
}
