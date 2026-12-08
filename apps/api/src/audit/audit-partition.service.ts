import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../config';
import { PlatformPrismaService } from '../database/platform-prisma.service';

/** How far ahead a partition must exist. */
const MONTHS_AHEAD = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Keeps `audit_log` partitioned ahead of the calendar.
 *
 * The table is range-partitioned by month and has no default partition, so a
 * row for a month nobody created a partition for is rejected — and AuditService
 * swallows its own failures, which turns "no partition" into "no audit trail",
 * silently. Partitions used to be created only when the hardening script ran:
 * this month and the next. Two months after a deploy, auditing stopped.
 *
 * On start and once a day this asks the database for the current month and the
 * next few (`ensure_audit_partition`, a SECURITY DEFINER function — the API's
 * roles cannot create tables). Idempotent, and safe to run from every instance.
 */
@Injectable()
export class AuditPartitionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AuditPartitionService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly platformDb: PlatformPrismaService,
  ) {}

  onApplicationBootstrap(): void {
    // Tests call ensure() directly.
    if (this.config.app.isTest) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), DAY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Create any missing partition from this month to `MONTHS_AHEAD` months on. */
  async ensure(now: Date = new Date()): Promise<void> {
    for (let ahead = 0; ahead <= MONTHS_AHEAD; ahead += 1) {
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + ahead, 1));
      await this.platformDb.$executeRaw(
        Prisma.sql`SELECT ensure_audit_partition(${month.toISOString().slice(0, 10)}::date)`,
      );
    }
  }

  private async tick(): Promise<void> {
    try {
      await this.ensure();
    } catch (error) {
      // Loud on purpose: left alone, this ends with audit rows being dropped.
      this.logger.error(
        `Could not prepare audit_log partitions — audit rows will be LOST once the existing ones run out: ${(error as Error).message}`,
      );
    }
  }
}
