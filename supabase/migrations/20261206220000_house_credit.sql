-- House credit: an admin grants prepaid balance to an account with no payment
-- behind it (our own accounts, goodwill, proving a paid path end to end).
--
-- It is a billing_topups row like any other, so the balance, the ledger and
-- billing_credit_topup need no second path, but it says what it is:
--   source = 'house'   never 'checkout' or 'x402': those mean money came in
--   note               why, and which admin granted it
-- Anything that counts revenue from top-ups must leave source = 'house' out.

alter table public.billing_topups drop constraint if exists billing_topups_source_check;
alter table public.billing_topups
    add constraint billing_topups_source_check check (source in ('checkout', 'x402', 'house'));

alter table public.billing_topups add column if not exists note text;

-- The API reads the table through PostgREST: make it see the new column now.
notify pgrst, 'reload schema';
