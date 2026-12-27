-- Бізнес-частину прибрано: лишається облік людей і їхніх грошей.
--
-- Кошти учасників лежали не на гаманцях, а боргом бізнесу перед ними
-- (member_claim). Ця міграція переносить кожен такий борг на гаманець людини,
-- тож «у кого скільки» після неї те саме, що й до неї, до копійки.
--
-- Таблиці бізнесу (businesses, business_members, registers, cash_counts, …) і
-- колонка users.capabilities НАВМИСНО не видаляються: код їх більше не читає,
-- але DROP незворотний. Коли вони точно не потрібні, їх прибирають окремо.

DROP INDEX "idx_accounts_identity";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_accounts_identity" ON "accounts" USING btree ("owner_type","owner_id","kind","currency") WHERE kind NOT IN ('business_register', 'member_claim');--> statement-breakpoint

-- Рахунок вкладу стає рахунком самої людини: його історія лишається в її
-- виписці без жодного звертання до таблиць бізнесу.
UPDATE accounts a
   SET owner_type = 'user', owner_id = m.user_id
  FROM business_members m
 WHERE a.owner_type = 'membership' AND a.owner_id = m.id AND a.kind = 'member_claim';--> statement-breakpoint

DO $$
DECLARE
  claim record;
  wallet_id text;
  external_id text;
  tx_id text;
BEGIN
  FOR claim IN
    SELECT a.id, a.owner_id AS user_id, a.currency, -b.balance AS amount
      FROM accounts a
      JOIN account_balances b ON b.account_id = a.id
     WHERE a.kind = 'member_claim' AND a.owner_type = 'user' AND b.balance <> 0
     ORDER BY a.id
  LOOP
    INSERT INTO accounts (id, owner_type, owner_id, kind, currency)
    VALUES ('acc_' || left(replace(gen_random_uuid()::text, '-', ''), 24), 'user', claim.user_id, 'user_wallet', claim.currency)
    ON CONFLICT DO NOTHING;
    SELECT id INTO STRICT wallet_id FROM accounts
     WHERE owner_type = 'user' AND owner_id = claim.user_id AND kind = 'user_wallet' AND currency = claim.currency;

    INSERT INTO accounts (id, owner_type, owner_id, kind, currency)
    VALUES ('acc_' || left(replace(gen_random_uuid()::text, '-', ''), 24), 'platform', 'platform', 'external', claim.currency)
    ON CONFLICT DO NOTHING;
    SELECT id INTO STRICT external_id FROM accounts
     WHERE owner_type = 'platform' AND owner_id = 'platform' AND kind = 'external' AND currency = claim.currency;

    tx_id := 'txn_' || left(replace(gen_random_uuid()::text, '-', ''), 24);
    INSERT INTO transactions (id, type, meta)
    VALUES (tx_id, 'claim_closing', jsonb_build_object('userId', claim.user_id, 'currency', claim.currency));

    -- Борг жив від'ємним, тож закривається плюсом; external тримає суму
    -- транзакції нульовою, як і при будь-якому поповненні.
    INSERT INTO ledger_entries (id, transaction_id, account_id, currency, amount, entry_type)
    SELECT 'led_' || left(replace(gen_random_uuid()::text, '-', ''), 24),
           tx_id, leg.account_id, claim.currency, leg.amount, 'claim_closing'
      FROM (VALUES (claim.id, claim.amount),
                   (wallet_id, claim.amount),
                   (external_id, -2 * claim.amount)) AS leg(account_id, amount);

    INSERT INTO account_balances (account_id, balance)
    VALUES (claim.id, 0), (wallet_id, claim.amount), (external_id, -2 * claim.amount)
    ON CONFLICT (account_id) DO UPDATE
      SET balance = CASE WHEN account_balances.account_id = claim.id THEN 0
                         ELSE account_balances.balance + EXCLUDED.balance END,
          updated_at = now();
  END LOOP;
END $$;
