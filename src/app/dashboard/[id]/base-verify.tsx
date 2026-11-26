'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

type Check = { status: string; reason?: string | null; error?: string };

// Base invoice panel: shows a pay link (opens the Gloam app with the amount and
// invoice note prefilled) and checks for the payment automatically. The invoice
// flips to Paid only after the sweep confirms on chain.
export default function BaseVerify({
  invoiceId,
  requirements,
}: {
  invoiceId: string;
  requirements: string;
}) {
  const [link, setLink] = useState<string | null>(null);
  const [status, setStatus] = useState('waiting');
  const [msg, setMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [payment, setPayment] = useState('');
  const [manualLoading, setManualLoading] = useState(false);
  const busy = useRef(false);
  const done = useRef(false);
  const router = useRouter();

  useEffect(() => {
    fetch(`/api/invoices/${invoiceId}/check-base`)
      .then((r) => r.json())
      .then((b) => (b.link ? setLink(b.link) : setMsg(b.error ?? 'Could not build the pay link')))
      .catch(() => setMsg('Could not build the pay link'));
  }, [invoiceId]);

  const check = useCallback(async () => {
    if (busy.current || done.current) return;
    busy.current = true;
    try {
      const res = await fetch(`/api/invoices/${invoiceId}/check-base`, { method: 'POST' });
      const body: Check = await res.json();
      if (body.error) {
        setMsg(body.error);
        return;
      }
      setMsg(body.reason ?? null);
      setStatus(body.status);
      if (body.status === 'paid') {
        done.current = true;
        router.refresh();
      }
    } catch {
      setMsg('Could not check for the payment. Retrying...');
    } finally {
      busy.current = false;
    }
  }, [invoiceId, router]);

  useEffect(() => {
    check();
    const t = setInterval(check, 10000);
    return () => clearInterval(t);
  }, [check]);

  async function verifyManual() {
    setManualLoading(true);
    setMsg(null);
    const res = await fetch(`/api/invoices/${invoiceId}/verify-base`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payment: payment.trim() }),
    });
    const body = await res.json();
    setManualLoading(false);
    if (body.status === 'paid') router.refresh();
    else setMsg(body.error ?? 'Not verified yet.');
  }

  const statusText =
    status === 'sweeping'
      ? 'Payment found. Securing it on chain, this takes a minute or two...'
      : status === 'paid'
        ? 'Paid.'
        : 'Waiting for the payment...';

  return (
    <div className="space-y-4 mt-4">
      <div>
        <p className="text-sm font-medium text-slate-700 mb-1">
          Ask your client to pay privately on Base (USDC via Gloam)
        </p>
        {link ? (
          <div className="flex gap-2">
            <a
              href={link}
              target="_blank"
              rel="noreferrer"
              className="flex-1 text-center bg-slate-900 text-white rounded-lg py-2 text-sm font-medium"
            >
              Open pay link
            </a>
            <button
              type="button"
              className="px-3 rounded-lg border border-slate-300 text-sm"
              onClick={() => {
                navigator.clipboard.writeText(link);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
        ) : (
          <p className="text-sm text-slate-500">Building the pay link...</p>
        )}
      </div>

      <p className="text-sm text-slate-600 bg-slate-50 rounded-lg px-3 py-2">{statusText}</p>
      {msg && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{msg}</p>}

      <details className="text-sm">
        <summary className="cursor-pointer text-slate-500">Advanced: paste a payment credential</summary>
        <div className="space-y-3 mt-3">
          <textarea readOnly value={requirements} rows={3} className="input font-mono text-xs w-full" />
          <textarea
            value={payment}
            onChange={(e) => setPayment(e.target.value)}
            rows={3}
            placeholder="Payment credential"
            className="input font-mono text-xs w-full"
          />
          <button
            type="button"
            onClick={verifyManual}
            disabled={manualLoading || !payment.trim()}
            className="w-full bg-slate-900 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-50"
          >
            {manualLoading ? 'Verifying...' : 'Verify payment'}
          </button>
        </div>
      </details>
    </div>
  );
}