-- Booking idempotency.
--
-- A booking request that is retried (a lost response, a double tap, a client
-- retry) was a second booking: with "anyone" it took another person's time for
-- the same customer; with a named person it was refused as "slot taken" though
-- the first attempt had succeeded. The client may now send a key; a repeat of
-- the same key is answered with the appointment it created.
--
-- Additive and backward compatible: a nullable column with no default (no
-- table rewrite) and a unique index over a column that is NULL on every
-- existing row, so it builds over an index of nothing. Rolling back is
-- `DROP INDEX` + `DROP COLUMN`; no data depends on it.

ALTER TABLE "appointment" ADD COLUMN "idempotency_key" VARCHAR(64);

CREATE UNIQUE INDEX "appointment_company_id_idempotency_key_key"
  ON "appointment" ("company_id", "idempotency_key");
