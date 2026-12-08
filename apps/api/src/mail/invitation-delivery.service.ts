import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../config';
import { MailerService } from './mailer.service';

export interface InvitationDelivery {
  /**
   * `EMAILED` once a mail provider accepted the message; `NOT_SENT` when it
   * did not (the administrator rotates the invitation to send it again).
   */
  delivery: 'EMAILED' | 'NOT_SENT';
  /**
   * NON-PRODUCTION ONLY. The plaintext token, so a developer or a test can
   * follow the link without a mailbox. Never present in production.
   */
  token?: string;
  /** NON-PRODUCTION ONLY, and only when WEB_APP_URL is configured. */
  acceptUrl?: string;
}

/**
 * How an invitation link reaches the person it is for.
 *
 * ---------------------------------------------------------------------------
 * THE LINK GOES TO THE INVITED MAILBOX, AND NOWHERE ELSE
 * ---------------------------------------------------------------------------
 *
 * An invitation link is a credential: whoever opens it first for an address
 * with no account chooses that account's password. It used to be returned to
 * the administrator (or operator) who created the invitation, "to pass on". That
 * made the creator able to accept it themselves — to become the person they
 * invited, with whatever roles they attached — and put a live credential in
 * browser history, proxies and chat.
 *
 * Now the link is emailed to the invited address, so holding it is evidence of
 * holding the mailbox. In production the API response carries no token and no
 * link at all; production also refuses to start without a mail provider
 * (env.schema.ts), so "we could not send it, here is the link instead" is not
 * a path that exists.
 *
 * Outside production the token is still returned, because there may be no
 * mailbox to read: that is the development-only delivery, and it is decided
 * here in one place.
 */
@Injectable()
export class InvitationDeliveryService {
  private readonly logger = new Logger(InvitationDeliveryService.name);

  constructor(
    private readonly config: AppConfig,
    private readonly mailer: MailerService,
  ) {}

  async deliver(input: {
    to: string;
    companyName: string;
    token: string;
    expiresAt: Date;
  }): Promise<InvitationDelivery> {
    const base = this.config.app.webAppUrl;
    // Built from CONFIGURED origin, never from the request Host header: a
    // forged Host would otherwise mail out a link to someone else's domain.
    const acceptUrl = base
      ? `${base.replace(/\/+$/, '')}/invitations/accept?token=${encodeURIComponent(input.token)}`
      : undefined;

    let emailed = false;
    try {
      emailed = await this.mailer.sendInvitation({
        to: input.to,
        companyName: input.companyName,
        // Without a web origin (development) the recipient gets the bare token.
        link: acceptUrl ?? input.token,
        expiresAt: input.expiresAt,
      });
    } catch (error) {
      // Never the token, never the body.
      this.logger.error(
        `Could not send an invitation: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const delivery = emailed ? 'EMAILED' : 'NOT_SENT';
    if (this.config.app.isProduction) return { delivery };
    return { delivery, token: input.token, ...(acceptUrl ? { acceptUrl } : {}) };
  }
}
