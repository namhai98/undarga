import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  Prisma,
  type ActorType,
  type AppointmentPaymentStatus,
  type LedgerAccount,
  type PaymentMethod,
  type PaymentStatus,
} from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import {
  ConflictError,
  PaymentProviderError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '../common/errors';
import { GiftCardsService } from '../giftcards/giftcards.service';
import { NotificationEventService } from '../notifications/notification-event.service';
import { RequestContextService } from '../tenancy/context/request-context.service';
import { TenantPrismaService, type TenantTx } from '../database/tenant-prisma.service';
import {
  TenantScopedRepository,
  type PrismaDelegateLike,
} from '../database/tenant-scoped.repository';
import { PaymentGateway } from './gateway/payment-gateway';
import { PaymentProviderRegistry } from './providers/provider.registry';
import type { CreatePaymentDto, PaymentQueryDto, RefundPaymentDto } from './dto/payment.dto';
import { addDays, parsePlainDate, startOfLocalDay } from '../common/time/zoned-time';

interface PaymentRow {
  id: string;
  companyId: string;
  amountMinor: bigint;
}

@Injectable()
export class PaymentRepository extends TenantScopedRepository<PaymentRow> {
  protected readonly modelName = 'Payment';

  constructor(db: TenantPrismaService, context: RequestContextService) {
    super(db, context);
  }

  protected delegate(tx: TenantTx): PrismaDelegateLike<PaymentRow> {
    return tx.payment;
  }
}

/**
 * What step 1 of `create` hands to step 3.
 *
 * A set `replayOf` means the whole call is a retry of a payment that already
 * exists, and the other fields are then meaningless and never read. A
 * discriminated union would be tidier in the type, and would make every field
 * access below conditional on a narrowing the code has already performed once —
 * so the flag is checked in exactly one place instead.
 */
interface Prepared {
  replayOf: string | null;
  currencyCode: string;
  amountMinor: bigint;
  branchId: string | null;
  customerId: string | null;
  appointmentId: string | null;
}

/** Which clearing account a method lands in. Every method must have one. */
const CLEARING_ACCOUNT: Record<PaymentMethod, LedgerAccount> = {
  CASH: 'CASH_CLEARING',
  CARD: 'CARD_CLEARING',
  BANK_TRANSFER: 'BANK_CLEARING',
  ONLINE: 'ONLINE_CLEARING',
  GIFT_CARD: 'GIFT_CARD_LIABILITY',
  WALLET: 'ONLINE_CLEARING',
  OTHER: 'CASH_CLEARING',
};

/**
 * Money in and money back out.
 *
 * ===========================================================================
 * ONE TRANSACTION, OR IT DID NOT HAPPEN
 * ===========================================================================
 *
 * Taking a payment touches four things:
 *
 *   1. the `payment` row
 *   2. possibly a gift-card balance and its append-only ledger
 *   3. two `ledger_entry` rows (double entry)
 *   4. the appointment's `paid_minor` and `payment_status` projection
 *
 * All four happen in ONE database transaction. Any split produces a failure
 * mode somebody has to reconcile by hand: a gift card debited against a payment
 * that rolled back is money the customer simply lost, and an appointment marked
 * PAID with no payment row is a service given away.
 *
 * The provider call sits OUTSIDE that transaction — see `create` — because
 * holding a database transaction open across a network round trip is how a
 * connection pool dies under load.
 *
 * ===========================================================================
 * IDEMPOTENCY
 * ===========================================================================
 *
 * `payment.idempotency_key` is GLOBALLY unique. A retried checkout finds the
 * existing row and returns it unchanged rather than charging twice. The check
 * happens twice on purpose: a fast path before doing any work, and the unique
 * constraint catching whatever the race between two concurrent retries let
 * through. A service-layer check alone is a lie under concurrency.
 *
 * ===========================================================================
 * THE APPOINTMENT PROJECTION IS DERIVED, NEVER ACCUMULATED
 * ===========================================================================
 *
 * `paid_minor` is recomputed as the SUM of succeeded payments, not incremented.
 * An increment is correct exactly until one write is lost or replayed, and then
 * it is wrong forever with nothing to compare against. A sum can be recomputed
 * from the payments table at any time and is self-healing.
 */
/**
 * How long a refund the provider never confirmed stays reserved before a
 * payment the provider still reports as paid is taken to mean it did not happen.
 */
const UNCONFIRMED_REFUND_RELEASE_MS = 15 * 60_000;

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly payments: PaymentRepository,
    private readonly providers: PaymentProviderRegistry,
    private readonly giftCards: GiftCardsService,
    private readonly events: NotificationEventService,
    private readonly context: RequestContextService,
    private readonly audit: AuditService,
    private readonly gateway: PaymentGateway,
  ) {}

  /**
   * Settle a provider-confirmed online payment into the books, inside the
   * caller's transaction (PaymentTransactionsService, under its row lock).
   *
   * Exactly what `create` does for money taken at the till — a `payment` row,
   * balanced ledger entries with the gateway fee, the appointment's derived
   * totals — plus the receipt event in the SAME transaction (`emitWithin`), so
   * a settled payment and its notification commit or fail together.
   *
   * The payment's idempotency key is derived from the transaction id. The key
   * is globally unique, so even a bug that let one transaction settle twice
   * would hit the constraint instead of booking the money twice.
   */
  async recordSettledOnlineWithin(
    tx: TenantTx,
    companyId: string,
    args: {
      transactionId: string;
      appointmentId: string;
      customerId: string | null;
      amountMinor: bigint;
      feeMinor: bigint;
      currencyCode: string;
      provider: string;
      providerTransactionId: string | null;
      providerPaymentId: string | null;
      purpose: CreatePaymentDto['purpose'];
    },
  ) {
    const appointment = await tx.appointment.findFirst({
      where: { id: args.appointmentId, companyId },
      select: { branchId: true, customerId: true },
    });
    const feeMinor = args.feeMinor > args.amountMinor ? 0n : args.feeMinor;

    const payment = await this.insertPayment(tx, companyId, {
      input: { method: 'ONLINE', purpose: args.purpose, note: null },
      prepared: {
        currencyCode: args.currencyCode,
        amountMinor: args.amountMinor,
        branchId: appointment?.branchId ?? null,
        customerId: args.customerId ?? appointment?.customerId ?? null,
        appointmentId: args.appointmentId,
      },
      outcome: {
        status: 'SUCCEEDED',
        provider: args.provider,
        providerIntentId: args.providerTransactionId ?? undefined,
        providerChargeId: args.providerPaymentId ?? undefined,
      },
      feeMinor,
      idempotencyKey: `ptx:${args.transactionId}`,
      actorId: null,
    });

    await this.postLedger(tx, companyId, {
      paymentId: payment.id,
      method: 'ONLINE',
      amountMinor: args.amountMinor,
      feeMinor,
      currencyCode: args.currencyCode,
      description: `Online payment ${payment.paymentNumber}`,
    });
    await this.refreshAppointmentTotals(tx, companyId, args.appointmentId);

    await this.events.emitWithin(tx, companyId, 'payment.completed', {
      paymentId: payment.id,
      appointmentId: args.appointmentId,
      customerId: payment.customerId,
      amountMinor: args.amountMinor.toString(),
      currencyCode: args.currencyCode,
    });

    return payment;
  }

  async list(query: PaymentQueryDto) {
    return this.payments.transaction(async (tx, companyId) => {
      const company = await tx.company.findFirstOrThrow({
        where: { id: companyId },
        select: { defaultTimezoneName: true },
      });
      const where = buildPaymentWhere(companyId, query, company.defaultTimezoneName);

      const [rows, total, totals] = await Promise.all([
        tx.payment.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: query.offset,
          take: query.limit,
          include: paymentInclude,
        }),
        tx.payment.count({ where }),
        // The number the person looking at this screen actually wants, and it
        // is one aggregate rather than a sum over the page they can see.
        tx.payment.aggregate({
          where: { ...where, status: 'SUCCEEDED' },
          _sum: { amountMinor: true, refundedMinor: true },
        }),
      ]);

      return {
        items: rows.map(toPaymentResponse),
        total,
        limit: query.limit,
        offset: query.offset,
        summary: {
          collectedMinor: (totals._sum.amountMinor ?? 0n).toString(),
          refundedMinor: (totals._sum.refundedMinor ?? 0n).toString(),
          netMinor: (
            (totals._sum.amountMinor ?? 0n) - (totals._sum.refundedMinor ?? 0n)
          ).toString(),
        },
      };
    });
  }

  async findById(paymentId: string) {
    return this.payments.transaction(async (tx, companyId) => {
      const payment = await tx.payment.findFirst({
        where: { id: paymentId, companyId },
        include: { ...paymentInclude, refunds: { orderBy: { createdAt: 'desc' } } },
      });
      if (!payment) throw new ResourceNotFoundError('Payment', paymentId);

      return {
        ...toPaymentResponse(payment),
        refunds: payment.refunds.map((refund) => ({
          id: refund.id,
          amountMinor: refund.amountMinor.toString(),
          status: refund.status,
          destination: refund.destination,
          reason: refund.reason,
          createdAt: refund.createdAt,
          processedAt: refund.processedAt,
        })),
      };
    });
  }

  /**
   * What is still owed on an appointment.
   *
   * The single most-asked question at a till, and it must be answered from the
   * payments table rather than from the appointment's cached `paid_minor` — the
   * cache is what this endpoint exists to double-check.
   */
  async appointmentBalance(appointmentId: string) {
    return this.payments.transaction(async (tx, companyId) => {
      const appointment = await tx.appointment.findFirst({
        where: { id: appointmentId, companyId },
        select: {
          id: true,
          totalMinor: true,
          discountMinor: true,
          subtotalMinor: true,
          currencyCode: true,
          paymentStatus: true,
        },
      });
      if (!appointment) throw new ResourceNotFoundError('Appointment', appointmentId);

      const { paidMinor, refundedMinor } = await this.sumSettled(tx, companyId, appointmentId);
      const outstanding = appointment.totalMinor - (paidMinor - refundedMinor);

      return {
        appointmentId,
        currencyCode: appointment.currencyCode,
        subtotalMinor: appointment.subtotalMinor.toString(),
        discountMinor: appointment.discountMinor.toString(),
        totalMinor: appointment.totalMinor.toString(),
        paidMinor: paidMinor.toString(),
        refundedMinor: refundedMinor.toString(),
        // Clamped: an overpayment (a tip recorded against the booking) must not
        // show as a negative balance owed.
        outstandingMinor: (outstanding > 0n ? outstanding : 0n).toString(),
        isSettled: outstanding <= 0n,
        paymentStatus: appointment.paymentStatus,
      };
    });
  }

  /**
   * Take a payment.
   *
   * The provider is called BETWEEN two transactions rather than inside one:
   *
   *   1. tx: validate, resolve the idempotency key, reserve a payment number
   *   2. no tx: ask the provider (a network call for a real gateway)
   *   3. tx: write the payment, redeem the gift card, post the ledger, update
   *      the appointment
   *
   * Holding a database transaction open across step 2 is how a connection pool
   * dies the first time a gateway is slow. The cost is that a crash between 2
   * and 3 leaves a charge with no row — which is exactly what the idempotency
   * key makes recoverable: the retry finds the same provider outcome and
   * completes step 3.
   */
  async create(input: CreatePaymentDto) {
    const actor = this.actor();
    const idempotencyKey = input.idempotencyKey ?? null;

    // -- 1. Validate and check for a replay -----------------------------------
    const prepared = await this.payments.transaction(async (tx, companyId): Promise<Prepared> => {
      if (idempotencyKey) {
        const existing = await tx.payment.findFirst({
          where: { companyId, idempotencyKey },
          select: { id: true },
        });
        if (existing) {
          return {
            replayOf: existing.id,
            currencyCode: '',
            amountMinor: 0n,
            branchId: null,
            customerId: null,
            appointmentId: null,
          };
        }
      }

      const currencyCode = await this.resolveCurrency(tx, companyId, input.currencyCode);
      const amountMinor = BigInt(input.amountMinor);

      let appointment: {
        id: string;
        branchId: string;
        customerId: string;
        currencyCode: string;
      } | null = null;

      if (input.appointmentId) {
        appointment = await tx.appointment.findFirst({
          where: { id: input.appointmentId, companyId },
          select: { id: true, branchId: true, customerId: true, currencyCode: true },
        });
        if (!appointment) throw new ResourceNotFoundError('Appointment', input.appointmentId);

        if (appointment.currencyCode !== currencyCode) {
          // No FX. Converting silently at an invented rate is worse than
          // refusing, and the appointment's own currency is the authority.
          throw new ValidationFailedError({
            currencyCode: `That appointment is priced in ${appointment.currencyCode}.`,
          });
        }
      }

      if (input.customerId) await this.assertCustomerExists(tx, companyId, input.customerId);
      if (input.branchId) await this.assertBranchExists(tx, companyId, input.branchId);

      return {
        replayOf: null,
        currencyCode,
        amountMinor,
        // Inherit from the appointment when the caller did not say, so a
        // payment is attributed to the right branch for the drawer count.
        branchId: input.branchId ?? appointment?.branchId ?? null,
        customerId: input.customerId ?? appointment?.customerId ?? null,
        appointmentId: appointment?.id ?? null,
      };
    });

    if (prepared.replayOf) {
      this.logger.log(`Replayed payment for idempotency key; returning the existing row.`);
      return this.findById(prepared.replayOf);
    }

    // -- 2. Ask the provider --------------------------------------------------
    // A gift card is not a charge: no money enters the business, a liability the
    // company already owes is drawn down instead. It is settled inside step 3.
    const chargeKey = idempotencyKey ?? randomUUID();
    const outcome =
      input.method === 'GIFT_CARD'
        ? { status: 'SUCCEEDED' as const, provider: 'gift-card', feeMinor: 0n }
        : await this.providers.forMethod(input.method).charge({
            amountMinor: prepared.amountMinor,
            currencyCode: prepared.currencyCode,
            method: input.method,
            idempotencyKey: chargeKey,
            reference: prepared.appointmentId ?? 'walk-in',
            metadata: input.metadata,
          });

    // -- 3. Write everything, atomically -------------------------------------
    const created = await this.payments.transaction(async (tx, companyId) => {
      const settled = outcome.status === 'SUCCEEDED';

      const feeMinor = outcome.feeMinor ?? 0n;

      /**
       * The payment row goes FIRST, before the gift-card redemption.
       *
       * Not an ordering preference — a hard constraint. `gift_card_transaction`
       * is append-only (a trigger in 001_hardening.sql refuses UPDATE for
       * everyone, superusers included), so a redemption row cannot have its
       * `payment_id` backfilled afterwards. The link has to be correct at
       * INSERT, which means the payment id must already exist.
       *
       * Atomicity is unaffected: an insufficient balance below aborts the whole
       * transaction, so the payment row written a moment ago disappears with
       * it. A test asserts that an overspend leaves no payment behind.
       */
      const payment = await this.insertPayment(tx, companyId, {
        input,
        prepared,
        outcome,
        feeMinor,
        idempotencyKey,
        actorId: actor.id,
      });

      if (input.method === 'GIFT_CARD' && settled) {
        await this.giftCards.redeemWithin(tx, companyId, {
          code: input.giftCardCode!,
          amountMinor: prepared.amountMinor,
          currencyCode: prepared.currencyCode,
          appointmentId: prepared.appointmentId,
          paymentId: payment.id,
          branchId: prepared.branchId,
          actor,
        });
      }

      if (settled) {
        await this.postLedger(tx, companyId, {
          paymentId: payment.id,
          method: input.method,
          amountMinor: prepared.amountMinor,
          feeMinor,
          currencyCode: prepared.currencyCode,
          description: `Payment ${payment.paymentNumber}`,
        });

        if (prepared.appointmentId) {
          await this.refreshAppointmentTotals(tx, companyId, prepared.appointmentId);
        }
      }

      return payment;
    });

    await this.audit.record({
      action: 'payment.created',
      resourceType: 'payment',
      resourceId: created.id,
      after: {
        paymentNumber: created.paymentNumber,
        method: created.method,
        purpose: created.purpose,
        status: created.status,
        amountMinor: created.amountMinor.toString(),
        currencyCode: created.currencyCode,
      },
    });

    if (created.status === 'SUCCEEDED') {
      // Outbox, in a separate call rather than inside the payment transaction:
      // see NotificationEventService for why that trade is made deliberately.
      await this.events.emit('payment.completed', {
        paymentId: created.id,
        appointmentId: created.appointmentId,
        customerId: created.customerId,
        amountMinor: created.amountMinor.toString(),
        currencyCode: created.currencyCode,
      });
    }

    return this.findById(created.id);
  }

  /**
   * Give money back.
   *
   * Refusals worth naming:
   *
   *   - more than is left on the payment. `payment_refund_within_amount` in
   *     001_hardening.sql would refuse it too, as a 500 nobody planned.
   *   - a payment that never settled. There is nothing to reverse; the right
   *     operation is a cancellation, and pretending otherwise creates a refund
   *     row for money that never arrived.
   *
   * `destination: GIFT_CARD` credits stored value instead of moving cash, which
   * is what a shop actually does weeks after a cash sale. It is also the only
   * destination that can reverse a GIFT_CARD payment — putting cash in
   * somebody's hand for a card they were given is a different transaction.
   */
  async refund(paymentId: string, input: RefundPaymentDto) {
    const actor = this.actor();

    // Money a gateway took goes back through that gateway. Recording a refund
    // here without asking it would show money returned that never moved.
    // (A gift-card credit is ours to give, so it keeps the local path.)
    if (input.destination === 'ORIGINAL_METHOD') {
      const taken = await this.payments.transaction((tx, companyId) =>
        tx.payment.findFirst({
          where: { id: paymentId, companyId },
          select: { provider: true },
        }),
      );
      if (taken && this.gateway.isGatewayProvider(taken.provider)) {
        return this.refundThroughGateway(paymentId, input);
      }
    }

    const result = await this.payments.transaction(async (tx, companyId) => {
      // Lock the payment row: two refund clicks must not both see the same
      // remaining amount and both succeed.
      const locked = await this.lockPayment(tx, companyId, paymentId);

      // A retry of a request that already went through: answer it, do nothing.
      // Checked under the lock, so the first attempt has either committed or
      // not started.
      if (await this.findRefundByKey(tx, companyId, locked.id, input.idempotencyKey)) return null;

      if (locked.status !== 'SUCCEEDED') {
        throw new ValidationFailedError({
          paymentId: 'Only a settled payment can be refunded.',
        });
      }

      // A gateway refund still in flight has already claimed its share.
      const inFlight = await tx.refund.aggregate({
        where: { companyId, paymentId: locked.id, status: 'PENDING' },
        _sum: { amountMinor: true },
      });
      const remaining =
        locked.amountMinor - locked.refundedMinor - (inFlight._sum.amountMinor ?? 0n);
      const amount = input.amountMinor ? BigInt(input.amountMinor) : remaining;

      if (amount <= 0n) {
        throw new ValidationFailedError({ amountMinor: 'A refund must be a positive amount.' });
      }
      if (amount > remaining) {
        throw new ValidationFailedError({
          amountMinor: `Only ${remaining.toString()} is still refundable on this payment.`,
        });
      }

      const destination =
        input.destination === 'ORIGINAL_METHOD' && locked.method === 'GIFT_CARD'
          ? 'GIFT_CARD'
          : input.destination;

      let issuedGiftCardId: string | null = null;
      if (destination === 'GIFT_CARD') {
        const original = await tx.giftCardTransaction.findFirst({
          where: { companyId, paymentId: locked.id, type: 'REDEEM' },
          select: { giftCardId: true },
        });
        if (!original) {
          throw new ValidationFailedError({
            destination:
              'This payment did not come from a gift card, so there is no card to credit.',
          });
        }
        await this.giftCards.refundWithin(tx, companyId, {
          giftCardId: original.giftCardId,
          amountMinor: amount,
          appointmentId: locked.appointmentId,
          paymentId: locked.id,
          reason: input.reason,
          actor,
        });
        issuedGiftCardId = original.giftCardId;
      }

      const refund = await tx.refund.create({
        data: {
          companyId,
          paymentId: locked.id,
          appointmentId: locked.appointmentId,
          amountMinor: amount,
          currencyCode: locked.currencyCode,
          destination,
          status: 'SUCCEEDED',
          reason: input.reason,
          idempotencyKey: input.idempotencyKey ?? null,
          issuedGiftCardId,
          requestedByType: actor.type,
          requestedById: actor.id,
          processedAt: new Date(),
        },
      });

      await tx.payment.updateMany({
        where: { id: locked.id, companyId },
        data: { refundedMinor: locked.refundedMinor + amount },
      });

      await this.postLedger(tx, companyId, {
        paymentId: locked.id,
        refundId: refund.id,
        method: locked.method,
        amountMinor: amount,
        feeMinor: 0n,
        currencyCode: locked.currencyCode,
        description: `Refund of ${locked.paymentNumber}`,
        reverse: true,
      });

      if (locked.appointmentId) {
        await this.refreshAppointmentTotals(tx, companyId, locked.appointmentId);
      }

      return { refund, payment: locked };
    });

    if (!result) return this.findById(paymentId);

    await this.audit.record({
      action: 'payment.refunded',
      resourceType: 'refund',
      resourceId: result.refund.id,
      after: {
        paymentId,
        amountMinor: result.refund.amountMinor.toString(),
        destination: result.refund.destination,
        reason: input.reason,
      },
    });

    return this.findById(paymentId);
  }

  /**
   * Refund an online payment through the provider that took it.
   *
   * Three steps, like `create`, so no transaction is held open across the
   * provider call:
   *
   *   1. tx, payment row locked: check what is refundable — counting refunds
   *      already IN FLIGHT, so two clicks cannot both send the full amount —
   *      and write a PENDING refund. Its id is the provider idempotency key.
   *   2. no tx: ask the provider.
   *   3. tx, locked again: on success the refund settles exactly as a local one
   *      does (ledger reversal, payment and appointment totals) and the online
   *      transaction is marked; on failure the refund is FAILED and nothing
   *      else moves.
   *
   * Only `payment:refund` reaches here — the controller requires it — and the
   * row is found through the tenant transaction, so another company's payment
   * is a 404 before any provider is called.
   */
  private async refundThroughGateway(paymentId: string, input: RefundPaymentDto) {
    const actor = this.actor();

    // A refund left in flight by an earlier attempt (the provider did not
    // answer) is settled or released first, so this request is judged against
    // what actually happened.
    await this.reconcilePendingRefunds(paymentId);

    const pending = await this.payments.transaction(async (tx, companyId) => {
      const locked = await this.lockPayment(tx, companyId, paymentId);

      const replay = await this.findRefundByKey(tx, companyId, locked.id, input.idempotencyKey);
      if (replay) return { replay };

      if (locked.status !== 'SUCCEEDED') {
        throw new ValidationFailedError({ paymentId: 'Only a settled payment can be refunded.' });
      }
      const provider = this.gateway.byName(locked.provider);
      if (!provider || !locked.providerChargeId) {
        throw new ValidationFailedError({
          paymentId: 'This payment cannot be refunded online. Record the refund another way.',
        });
      }

      const inFlight = await tx.refund.aggregate({
        where: { companyId, paymentId: locked.id, status: 'PENDING' },
        _sum: { amountMinor: true },
      });
      const remaining =
        locked.amountMinor - locked.refundedMinor - (inFlight._sum.amountMinor ?? 0n);
      const amount = input.amountMinor ? BigInt(input.amountMinor) : remaining;

      if (amount <= 0n || remaining <= 0n) {
        throw new ValidationFailedError({
          amountMinor: 'Nothing is left to refund on this payment.',
        });
      }
      if (amount > remaining) {
        throw new ValidationFailedError({
          amountMinor: `Only ${remaining.toString()} is still refundable on this payment.`,
        });
      }
      if (
        !provider.supportsPartialRefund &&
        (amount !== locked.amountMinor || locked.refundedMinor > 0n)
      ) {
        throw new ValidationFailedError({
          amountMinor: `${provider.name} refunds whole payments only.`,
        });
      }

      const transaction = await tx.paymentTransaction.findFirst({
        where: { companyId, paymentId: locked.id },
        select: { id: true, providerTransactionId: true },
      });
      const currency = await tx.currency.findUniqueOrThrow({
        where: { code: locked.currencyCode },
        select: { minorUnit: true },
      });

      const refund = await tx.refund.create({
        data: {
          companyId,
          paymentId: locked.id,
          appointmentId: locked.appointmentId,
          amountMinor: amount,
          currencyCode: locked.currencyCode,
          destination: 'ORIGINAL_METHOD',
          status: 'PENDING',
          reason: input.reason,
          idempotencyKey: input.idempotencyKey ?? null,
          requestedByType: actor.type,
          requestedById: actor.id,
        },
        select: { id: true },
      });

      return {
        replay: null,
        refundId: refund.id,
        provider,
        amount,
        paymentAmount: locked.amountMinor,
        currencyCode: locked.currencyCode,
        minorUnit: currency.minorUnit,
        providerChargeId: locked.providerChargeId,
        providerTransactionId: transaction?.providerTransactionId ?? null,
        transactionId: transaction?.id ?? null,
      };
    });

    if (pending.replay) {
      // The same request again. A declined attempt stays declined — retrying
      // it needs a new key — and anything else is reported as it stands.
      if (pending.replay.status === 'FAILED') {
        throw new PaymentProviderError('The provider declined the refund. Nothing was refunded.');
      }
      return this.findById(paymentId);
    }

    let outcome: {
      status: 'SUCCEEDED' | 'PENDING' | 'FAILED';
      providerRefundId?: string | null;
      failureReason?: string | null;
      /** No answer from the provider: the refund may or may not have happened. */
      unknown?: boolean;
    };
    try {
      outcome = await pending.provider.refundPayment({
        providerTransactionId: pending.providerTransactionId,
        providerPaymentId: pending.providerChargeId,
        amountMinor: pending.amount,
        paymentAmountMinor: pending.paymentAmount,
        currencyCode: pending.currencyCode,
        minorUnit: pending.minorUnit,
        idempotencyKey: pending.refundId,
        reason: input.reason,
      });
    } catch {
      // A timeout or a dropped connection is not a decline. Booking it as one
      // would say no money moved when the provider may well have paid it out,
      // and the desk would then refund a second time. It stays in flight.
      outcome = { status: 'PENDING', unknown: true };
    }

    await this.payments.transaction(async (tx, companyId) => {
      const locked = await this.lockPayment(tx, companyId, paymentId);

      if (outcome.status === 'FAILED') {
        await tx.refund.updateMany({
          where: { id: pending.refundId, companyId, status: 'PENDING' },
          data: { status: 'FAILED', processedAt: new Date() },
        });
        return;
      }

      if (outcome.status === 'PENDING') {
        // Accepted but settling later, or no answer at all; either way the
        // refund stays PENDING (and counts as in flight) until reconciled.
        await tx.refund.updateMany({
          where: { id: pending.refundId, companyId, status: 'PENDING' },
          data: { providerRefundId: outcome.providerRefundId ?? null },
        });
        return;
      }

      await this.settleGatewayRefund(tx, companyId, locked, {
        refundId: pending.refundId,
        amount: pending.amount,
        providerRefundId: outcome.providerRefundId ?? null,
      });
    });

    // Ask once straight away: most "no answer" cases are a lost response to a
    // refund that did go through.
    let settled = outcome.status === 'SUCCEEDED';
    if (outcome.unknown) {
      const resolved = await this.reconcilePendingRefunds(paymentId);
      settled = resolved.settled.includes(pending.refundId);
    }

    await this.audit.record({
      action:
        outcome.status === 'FAILED'
          ? 'payment.refund_failed'
          : outcome.unknown && !settled
            ? 'payment.refund_unconfirmed'
            : 'payment.refunded',
      resourceType: 'refund',
      resourceId: pending.refundId,
      after: {
        paymentId,
        amountMinor: pending.amount.toString(),
        provider: pending.provider.name,
        outcome: outcome.unknown && !settled ? 'UNKNOWN' : outcome.status,
        reason: input.reason,
      },
    });

    if (outcome.status === 'FAILED') {
      throw new PaymentProviderError(
        outcome.failureReason ?? 'The provider declined the refund. Nothing was refunded.',
      );
    }
    if (outcome.unknown && !settled) {
      throw new PaymentProviderError(
        'The provider did not confirm the refund. It is held as pending and will be checked ' +
          'again; do not refund this payment another way until it is resolved.',
      );
    }
    return this.findById(paymentId);
  }

  /** The refund an earlier request with this key created, if there was one. */
  private async findRefundByKey(
    tx: TenantTx,
    companyId: string,
    paymentId: string,
    idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey) return null;
    return tx.refund.findFirst({
      where: { companyId, paymentId, idempotencyKey },
      select: { id: true, status: true },
    });
  }

  /** A gateway refund the provider confirmed: the books move, exactly once. */
  private async settleGatewayRefund(
    tx: TenantTx,
    companyId: string,
    locked: Awaited<ReturnType<PaymentsService['lockPayment']>>,
    refund: { refundId: string; amount: bigint; providerRefundId: string | null },
  ): Promise<void> {
    const now = new Date();
    const claimed = await tx.refund.updateMany({
      where: { id: refund.refundId, companyId, status: 'PENDING' },
      data: { status: 'SUCCEEDED', providerRefundId: refund.providerRefundId, processedAt: now },
    });
    // Already settled (or released) by a concurrent reconciliation.
    if (claimed.count === 0) return;

    const refundedMinor = locked.refundedMinor + refund.amount;
    await tx.payment.updateMany({ where: { id: locked.id, companyId }, data: { refundedMinor } });
    locked.refundedMinor = refundedMinor;
    await this.postLedger(tx, companyId, {
      paymentId: locked.id,
      refundId: refund.refundId,
      method: locked.method,
      amountMinor: refund.amount,
      feeMinor: 0n,
      currencyCode: locked.currencyCode,
      description: `Refund of ${locked.paymentNumber}`,
      reverse: true,
    });
    if (locked.appointmentId) {
      await this.refreshAppointmentTotals(tx, companyId, locked.appointmentId);
    }

    const transaction = await tx.paymentTransaction.findFirst({
      where: { companyId, paymentId: locked.id },
      select: { id: true },
    });
    if (transaction) {
      const full = refundedMinor >= locked.amountMinor;
      await tx.paymentTransaction.updateMany({
        where: { id: transaction.id, companyId },
        data: { refundedMinor, ...(full ? { status: 'REFUNDED', refundedAt: now } : {}) },
      });
    }
  }

  /**
   * Resolve refunds left PENDING because the provider never answered.
   *
   * The provider is asked what state the payment is in — read back, never
   * assumed. REFUNDED means the refund went through and the books follow. A
   * payment the provider still shows as paid, some minutes on, means it did
   * not; the refund is released so the money can be returned another way. In
   * between, nothing changes and the amount stays reserved.
   *
   * Best effort: an unreachable provider leaves everything as it was.
   */
  async reconcilePendingRefunds(paymentId: string): Promise<{ settled: string[]; released: string[] }> {
    const none = { settled: [] as string[], released: [] as string[] };

    const open = await this.payments.transaction(async (tx, companyId) => {
      const stuck = await tx.refund.count({ where: { companyId, paymentId, status: 'PENDING' } });
      if (stuck === 0) return null;
      const payment = await tx.payment.findFirst({
        where: { id: paymentId, companyId },
        select: { provider: true },
      });
      const transaction = await tx.paymentTransaction.findFirst({
        where: { companyId, paymentId },
        select: { providerTransactionId: true },
      });
      return { provider: payment?.provider ?? null, id: transaction?.providerTransactionId ?? null };
    });
    const provider = open ? this.gateway.byName(open.provider) : null;
    if (!open?.id || !provider) return none;

    let state: Awaited<ReturnType<typeof provider.getPayment>>;
    try {
      state = await provider.getPayment(open.id);
    } catch {
      return none;
    }

    return this.payments.transaction(async (tx, companyId) => {
      const locked = await this.lockPayment(tx, companyId, paymentId);
      const pending = await tx.refund.findMany({
        where: { companyId, paymentId, status: 'PENDING' },
        select: { id: true, amountMinor: true, providerRefundId: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      });
      const result = { settled: [] as string[], released: [] as string[] };

      for (const refund of pending) {
        if (state.status === 'REFUNDED') {
          await this.settleGatewayRefund(tx, companyId, locked, {
            refundId: refund.id,
            amount: refund.amountMinor,
            providerRefundId: refund.providerRefundId,
          });
          result.settled.push(refund.id);
        } else if (
          state.status === 'SUCCEEDED' &&
          Date.now() - refund.createdAt.getTime() > UNCONFIRMED_REFUND_RELEASE_MS
        ) {
          await tx.refund.updateMany({
            where: { id: refund.id, companyId, status: 'PENDING' },
            data: { status: 'FAILED', processedAt: new Date() },
          });
          result.released.push(refund.id);
        }
      }
      return result;
    });
  }

  // ---------------------------------------------------------------------------

  /**
   * Two rows, always balancing.
   *
   * Taking money debits a clearing account (an asset rises) and credits revenue
   * (income earned). A refund is the same two rows the other way round, against
   * REFUNDS rather than REVENUE so the gross and the reversals stay separately
   * reportable — netting them would make "we refunded 12% of takings last
   * month" unanswerable.
   *
   * A gateway fee is a third pair: the clearing account only receives the net,
   * and the commission is an expense. Skipping it makes revenue look like cash
   * and the two never reconcile.
   *
   * `ledger_single_sided` and the append-only trigger in 001_hardening.sql mean
   * a row with both sides, or an edit to a posted row, is refused by the
   * database rather than caught here.
   */
  private async postLedger(
    tx: TenantTx,
    companyId: string,
    entry: {
      paymentId: string;
      refundId?: string;
      method: PaymentMethod;
      amountMinor: bigint;
      feeMinor: bigint;
      currencyCode: string;
      description: string;
      reverse?: boolean;
    },
  ) {
    const journalId = randomUUID();
    const clearing = CLEARING_ACCOUNT[entry.method];
    const income: LedgerAccount = entry.reverse ? 'REFUNDS' : 'REVENUE';
    const refType = entry.reverse ? 'refund' : 'payment';
    const refId = entry.reverse ? (entry.refundId ?? entry.paymentId) : entry.paymentId;

    const rows: Prisma.LedgerEntryCreateManyInput[] = entry.reverse
      ? [
          { debitMinor: entry.amountMinor, creditMinor: 0n, account: income },
          { debitMinor: 0n, creditMinor: entry.amountMinor, account: clearing },
        ].map((side) => ({
          companyId,
          journalId,
          currencyCode: entry.currencyCode,
          refType,
          refId,
          paymentId: entry.paymentId,
          refundId: entry.refundId ?? null,
          description: entry.description,
          ...side,
        }))
      : [
          { debitMinor: entry.amountMinor - entry.feeMinor, creditMinor: 0n, account: clearing },
          { debitMinor: 0n, creditMinor: entry.amountMinor, account: income },
        ].map((side) => ({
          companyId,
          journalId,
          currencyCode: entry.currencyCode,
          refType,
          refId,
          paymentId: entry.paymentId,
          description: entry.description,
          ...side,
        }));

    if (!entry.reverse && entry.feeMinor > 0n) {
      rows.push({
        companyId,
        journalId,
        currencyCode: entry.currencyCode,
        refType,
        refId,
        paymentId: entry.paymentId,
        account: 'PROCESSING_FEES',
        debitMinor: entry.feeMinor,
        creditMinor: 0n,
        description: `${entry.description} — processing fee`,
      });
    }

    await tx.ledgerEntry.createMany({ data: rows });
  }

  /**
   * Recompute an appointment's money from the payments themselves.
   *
   * Derived, never incremented — an increment is correct until one write is
   * lost or replayed, and then it is wrong forever with nothing to compare
   * against. This is cheap (`(company_id, appointment_id)` is indexed) and it
   * is self-healing.
   */
  private async refreshAppointmentTotals(tx: TenantTx, companyId: string, appointmentId: string) {
    const appointment = await tx.appointment.findFirst({
      where: { id: appointmentId, companyId },
      select: { totalMinor: true, status: true },
    });
    if (!appointment) return;

    const { paidMinor, refundedMinor } = await this.sumSettled(tx, companyId, appointmentId);
    const net = paidMinor - refundedMinor;

    await tx.appointment.updateMany({
      where: { id: appointmentId, companyId },
      data: {
        paidMinor,
        refundedMinor,
        paymentStatus: derivePaymentStatus(appointment.totalMinor, paidMinor, refundedMinor),
      },
    });

    void net;
  }

  private async sumSettled(tx: TenantTx, companyId: string, appointmentId: string) {
    const totals = await tx.payment.aggregate({
      where: { companyId, appointmentId, status: 'SUCCEEDED' },
      _sum: { amountMinor: true, refundedMinor: true },
    });

    return {
      paidMinor: totals._sum.amountMinor ?? 0n,
      refundedMinor: totals._sum.refundedMinor ?? 0n,
    };
  }

  /**
   * Insert with a generated payment number, retrying a collision.
   *
   * The number is `PAY-YYYYMMDD-XXXXXX` with a random suffix rather than a
   * per-company counter. A counter needs either a serialisable read or a lock
   * on every payment, and buys a property nobody has asked for — the numbers
   * only have to be unique, stable and readable down a phone.
   */
  private async insertPayment(
    tx: TenantTx,
    companyId: string,
    args: {
      input: { method: PaymentMethod; purpose: CreatePaymentDto['purpose']; note?: string | null };
      prepared: {
        currencyCode: string;
        amountMinor: bigint;
        branchId: string | null;
        customerId: string | null;
        appointmentId: string | null;
      };
      outcome: {
        status: 'SUCCEEDED' | 'AUTHORIZED' | 'PENDING' | 'FAILED';
        provider: string;
        providerIntentId?: string;
        providerChargeId?: string;
        failureReason?: string;
      };
      feeMinor: bigint;
      idempotencyKey: string | null;
      actorId: string | null;
    },
  ) {
    const { input, prepared, outcome, feeMinor } = args;
    const now = new Date();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await tx.payment.create({
          data: {
            companyId,
            branchId: prepared.branchId,
            appointmentId: prepared.appointmentId,
            customerId: prepared.customerId,
            paymentNumber: generatePaymentNumber(),
            method: input.method,
            purpose: input.purpose,
            status: outcome.status as PaymentStatus,
            amountMinor: prepared.amountMinor,
            feeMinor,
            netMinor: prepared.amountMinor - feeMinor,
            currencyCode: prepared.currencyCode,
            provider: outcome.provider,
            providerIntentId: outcome.providerIntentId ?? null,
            providerChargeId: outcome.providerChargeId ?? null,
            idempotencyKey: args.idempotencyKey,
            receivedByCompanyUserId: args.actorId,
            failureReason: outcome.failureReason ?? null,
            metadata: input.note ? { note: input.note } : undefined,
            capturedAt: outcome.status === 'SUCCEEDED' ? now : null,
            authorizedAt:
              outcome.status === 'AUTHORIZED' || outcome.status === 'SUCCEEDED' ? now : null,
            failedAt: outcome.status === 'FAILED' ? now : null,
          },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          const target = JSON.stringify(error.meta?.target ?? '');
          if (target.includes('idempotency')) {
            // Another request with the same key won the race. Its row is the
            // one that counts.
            throw new ConflictError('That payment has already been recorded.', {
              field: 'idempotencyKey',
            });
          }
          // A payment-number collision. Try another.
          continue;
        }
        throw error;
      }
    }

    throw new ConflictError('Could not allocate a payment number. Try again.', {
      field: 'paymentNumber',
    });
  }

  private async lockPayment(tx: TenantTx, companyId: string, paymentId: string) {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        payment_number: string;
        status: PaymentStatus;
        method: PaymentMethod;
        amount_minor: bigint;
        refunded_minor: bigint;
        currency_code: string;
        appointment_id: string | null;
        provider: string | null;
        provider_charge_id: string | null;
      }>
    >`
      SELECT id, payment_number, status, method, amount_minor, refunded_minor,
             currency_code, appointment_id, provider, provider_charge_id
        FROM payment
       WHERE id = ${paymentId}::uuid AND company_id = ${companyId}::uuid
       FOR UPDATE
    `;

    const row = rows[0];
    if (!row) throw new ResourceNotFoundError('Payment', paymentId);

    return {
      id: row.id,
      paymentNumber: row.payment_number,
      status: row.status,
      method: row.method,
      amountMinor: BigInt(row.amount_minor),
      refundedMinor: BigInt(row.refunded_minor),
      currencyCode: row.currency_code,
      appointmentId: row.appointment_id,
      provider: row.provider,
      providerChargeId: row.provider_charge_id,
    };
  }

  /** Who is taking the money, for the ledger and the audit trail. */
  private actor(): { type: ActorType; id: string | null } {
    const membership = this.context.tenantOrNull()?.membership;
    return { type: 'COMPANY_USER', id: membership?.companyUserId ?? null };
  }

  private async resolveCurrency(tx: TenantTx, companyId: string, requested?: string) {
    const company = await tx.company.findFirstOrThrow({
      where: { id: companyId },
      select: { currencyCode: true },
    });
    if (!requested) return company.currencyCode;

    const currency = await tx.currency.findUnique({ where: { code: requested } });
    if (!currency) throw new ValidationFailedError({ currencyCode: 'Unknown currency.' });
    // One currency per company. Prices, the ledger and every revenue total are
    // in it, and those totals add minor units without converting — a payment
    // recorded in another currency would be summed as if it were this one.
    if (currency.code !== company.currencyCode) {
      throw new ValidationFailedError({
        currencyCode: `This company takes payments in ${company.currencyCode}.`,
      });
    }
    return currency.code;
  }

  private async assertCustomerExists(tx: TenantTx, companyId: string, customerId: string) {
    const found = await tx.companyCustomer.findFirst({
      where: { id: customerId, companyId, deletedAt: null },
      select: { id: true },
    });
    if (!found) throw new ResourceNotFoundError('CompanyCustomer', customerId);
  }

  private async assertBranchExists(tx: TenantTx, companyId: string, branchId: string) {
    const found = await tx.branch.findFirst({
      where: { id: branchId, companyId, deletedAt: null },
      select: { id: true },
    });
    if (!found) throw new ResourceNotFoundError('Branch', branchId);
  }
}

/**
 * What the appointment's payment status should be, given the money.
 *
 * Derived from three numbers rather than set by whichever code path last
 * touched it — that is what stops "PAID" and a non-zero balance coexisting.
 */
export function derivePaymentStatus(
  totalMinor: bigint,
  paidMinor: bigint,
  refundedMinor: bigint,
): AppointmentPaymentStatus {
  const net = paidMinor - refundedMinor;

  if (paidMinor > 0n && net <= 0n) return 'REFUNDED';
  if (refundedMinor > 0n) return 'PARTIALLY_REFUNDED';
  if (net <= 0n) return 'UNPAID';
  if (net >= totalMinor) return 'PAID';
  return 'PARTIALLY_PAID';
}

function generatePaymentNumber(): string {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  // Crockford-ish: no O/0/I/1 confusion when somebody reads it down a phone.
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  let suffix = '';
  for (const byte of bytes) suffix += alphabet[byte % alphabet.length];
  return `PAY-${day}-${suffix}`;
}

function buildPaymentWhere(
  companyId: string,
  query: PaymentQueryDto,
  timezone: string,
): Prisma.PaymentWhereInput {
  // `from`/`to` are calendar days in the company's timezone, the same days the
  // revenue reports use — so the till screen and the report agree about which
  // payments belong to "today". (UTC days put a morning in Ulaanbaatar on the
  // day before.)
  const createdAt: Prisma.DateTimeFilter = {};
  if (query.from) createdAt.gte = startOfLocalDay(parsePlainDate(query.from), timezone);
  // Exclusive upper bound on the following day, so "to" includes its whole day
  // rather than only its midnight.
  if (query.to) createdAt.lt = startOfLocalDay(addDays(parsePlainDate(query.to), 1), timezone);

  return {
    companyId,
    ...(query.appointmentId ? { appointmentId: query.appointmentId } : {}),
    ...(query.customerId ? { customerId: query.customerId } : {}),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.method ? { method: query.method } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.from || query.to ? { createdAt } : {}),
    ...(query.search ? { paymentNumber: { contains: query.search.toUpperCase() } } : {}),
  };
}

const paymentInclude = {
  customer: { select: { id: true, firstName: true, lastName: true } },
  branch: { select: { id: true, name: true } },
  appointment: { select: { id: true, appointmentNumber: true } },
} satisfies Prisma.PaymentInclude;

type PaymentWithRelations = Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>;

function toPaymentResponse(payment: PaymentWithRelations) {
  return {
    id: payment.id,
    paymentNumber: payment.paymentNumber,
    method: payment.method,
    purpose: payment.purpose,
    status: payment.status,
    // Money as strings throughout: the columns are BigInt.
    amountMinor: payment.amountMinor.toString(),
    feeMinor: payment.feeMinor.toString(),
    netMinor: payment.netMinor.toString(),
    refundedMinor: payment.refundedMinor.toString(),
    refundableMinor: (payment.amountMinor - payment.refundedMinor).toString(),
    currencyCode: payment.currencyCode,
    appointmentId: payment.appointmentId,
    appointmentNumber: payment.appointment?.appointmentNumber ?? null,
    customerId: payment.customerId,
    customerName: payment.customer
      ? [payment.customer.firstName, payment.customer.lastName].filter(Boolean).join(' ')
      : null,
    branchId: payment.branchId,
    branchName: payment.branch?.name ?? null,
    provider: payment.provider,
    /**
     * The gateway's own id, so a dispute can be traced from this screen to the
     * provider's dashboard. Deliberately exposed — it is a reference, not a
     * secret, and its absence is what makes reconciliation manual.
     */
    providerReference: payment.providerChargeId ?? payment.providerIntentId,
    failureReason: payment.failureReason,
    createdAt: payment.createdAt,
    capturedAt: payment.capturedAt,
  };
}
