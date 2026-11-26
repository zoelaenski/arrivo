alter table invoices
  add column if not exists chain text not null default 'solana' check (chain in ('solana','base')),
  add column if not exists payment_ref text,
  add column if not exists gloam_requirements text,
  add column if not exists paid_tx_signature text;

alter table invoices alter column recipient_wallet drop not null;
alter table invoices alter column reference_pubkey drop not null;

drop function if exists get_public_invoice(uuid);
create function public.get_public_invoice(p_id uuid)
returns table (
  id uuid, client_name text, description text, amount_usdc numeric,
  recipient_wallet text, reference_pubkey text, status text, due_date date,
  paid_at timestamptz, chain text, gloam_requirements text
)
language sql security definer set search_path to 'public' as $$
  select i.id, i.client_name, i.description, i.amount_usdc,
         i.recipient_wallet, i.reference_pubkey, i.status,
         i.due_date, i.paid_at, i.chain, i.gloam_requirements
  from invoices i
  where i.id = p_id;
$$;

grant execute on function public.get_public_invoice(uuid) to anon, authenticated;