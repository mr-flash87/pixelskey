-- Paiements internationaux AfriPay (Mobile Money hors Burkina) à côté de FlashPay.
alter table public.payments add column if not exists provider text not null default 'flashpay'
  check (provider in ('flashpay', 'afripay'));
comment on column public.payments.id is 'Identifiant chez le fournisseur de paiement (FlashPay PAY-…, AfriPay afri_pay_…)';

alter table public.orders drop constraint if exists orders_pay_method_check;
alter table public.orders add constraint orders_pay_method_check check (pay_method in ('flashpay', 'balance', 'afripay'));

create or replace function public.confirm_payment(_payment_id text, _amount integer)
returns table (kind text, order_id uuid, telegram_id bigint, amount integer)
language plpgsql security definer set search_path = '' as $$
declare _p public.payments%rowtype;
begin
  select * into _p from public.payments where id = _payment_id for update;
  if not found or _p.status = 'paid' then return; end if;
  if _p.amount <> _amount then raise exception 'montant différent'; end if;
  update public.payments set status = 'paid', paid_at = now() where id = _payment_id;
  if _p.kind = 'topup' then
    perform public.wallet_apply(_p.telegram_id, _p.amount, 'topup', _p.id);
  else
    update public.orders set status = 'paid', paid_at = now(), pay_method = _p.provider
      where id = _p.order_id and status in ('pending', 'expired', 'cancelled');
  end if;
  return query select _p.kind, _p.order_id, _p.telegram_id, _p.amount;
end $$;
revoke all on function public.confirm_payment(text, integer) from public, anon, authenticated;
