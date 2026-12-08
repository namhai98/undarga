-- Customer portal: who has proved they own a customer record's email.
--
-- `email_verified_at`       when the person last entered a code sent to it.
-- `email_ownership_pending` the email was typed by an anonymous online booker
--                           and nobody has proved it is theirs. The first
--                           portal sign-in for such a record must also confirm
--                           the phone number on it, so the owner of a mistyped
--                           (or deliberately wrong) address cannot open someone
--                           else's bookings with the emailed code alone.
--
-- Additive and backward compatible: both columns have defaults, no row is
-- removed, and every existing booking stays on its record.
-- Rollback: ALTER TABLE "company_customer" DROP COLUMN "email_verified_at",
--           DROP COLUMN "email_ownership_pending";

ALTER TABLE "company_customer"
  ADD COLUMN "email_verified_at" TIMESTAMPTZ(3),
  ADD COLUMN "email_ownership_pending" BOOLEAN NOT NULL DEFAULT false;

-- Records already linked to a portal identity signed in with a code: verified.
UPDATE "company_customer"
   SET "email_verified_at" = now()
 WHERE "customer_identity_id" IS NOT NULL
   AND "email" IS NOT NULL;

-- Records created by an online booking that nobody has ever signed in to:
-- their email is whatever the booker typed.
UPDATE "company_customer"
   SET "email_ownership_pending" = true
 WHERE "customer_identity_id" IS NULL
   AND "email" IS NOT NULL
   AND "source" = 'ONLINE';
