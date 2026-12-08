-- Refund idempotency.
--
-- The refund endpoint already accepted an `idempotencyKey`, but nothing stored
-- it, so a retried request recorded (and, through a gateway, sent) the refund
-- twice. The key is kept per payment; a repeat of the same key is answered
-- from the row it created.
--
-- Additive and backward compatible: a nullable column with no default (no
-- table rewrite) and a unique index over a column that is NULL on every
-- existing row. Rolling back is `DROP INDEX` + `DROP COLUMN`; no data depends
-- on it.

ALTER TABLE "refund" ADD COLUMN "idempotency_key" VARCHAR(128);

CREATE UNIQUE INDEX "refund_company_id_payment_id_idempotency_key_key"
  ON "refund" ("company_id", "payment_id", "idempotency_key");
