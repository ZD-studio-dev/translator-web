alter table public.profiles
  add column if not exists stripe_customer_id text;

create unique index if not exists profiles_stripe_customer_id_idx
  on public.profiles (stripe_customer_id)
  where stripe_customer_id is not null;

alter table public.credit_transactions
  add column if not exists stripe_event_id text;

create unique index if not exists credit_transactions_stripe_event_id_idx
  on public.credit_transactions (stripe_event_id)
  where stripe_event_id is not null;
