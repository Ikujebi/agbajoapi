import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { GivingType, Payment, PaymentMethod, Prisma } from "@prisma/client";
import { randomBytes } from "crypto";
import { applyToInvoice } from "../estates/invoice-ledger";
import { PrismaService } from "../prisma/prisma.service";
import { OrdersService } from "../orders/orders.service";
import { WalletService } from "../wallet/wallet.service";
import { PermissionsService } from "../common/permissions/permissions.service";
import { AuthUser } from "../common/decorators/current-user.decorator";
import { GiveOnlineDto } from "../church/dto/church.dto";

import { MailService } from "../mail/mail.service";
import { MailTemplatesService } from "../mail/mail-templates.service";

import {
  walletTopupTemplate,
  givingConfirmationTemplate,
} from "../mail/templates";

const CHANNEL_TO_METHOD: Record<string, PaymentMethod> = {
  card: "CARD",
  bank_transfer: "BANK_TRANSFER",
  bank: "BANK_TRANSFER",
  ussd: "USSD",
};

@Injectable()
export class PaymentsService {
  private readonly log = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly orders: OrdersService,
    private readonly wallet: WalletService,
    private readonly permissions: PermissionsService,
    private readonly mail: MailService,
    private readonly mailTemplates: MailTemplatesService,
  ) {}

  get secret(): string {
    const key = this.config.get<string>("PAYSTACK_SECRET_KEY");

    if (!key) {
      throw new BadGatewayException("Online payments are not configured");
    }

    return key;
  }

  private async paystack<T>(
    path: string,
    init: { method?: string; body?: string } = {},
  ): Promise<T> {
    const res = await fetch(`https://api.paystack.co${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.secret}`,
        "Content-Type": "application/json",
      },
    });

    const json: any = await res.json().catch(() => null);

    if (!res.ok || !json?.status) {
      throw new BadGatewayException(json?.message ?? "Payment provider error");
    }

    return json.data as T;
  }

  /**
   * Sends an email without allowing email-provider failures
   * to interfere with successful payment settlement.
   */
  private async sendEmailSafely(
    to: string,
    subject: string,
    html: string,
  ): Promise<void> {
    try {
      const sent = await this.mail.send(to, subject, html);

      if (!sent) {
        this.log.warn(`Payment email was not accepted for ${to}`);
      }
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Unknown email error";

      this.log.error(`Payment email failed for ${to}: ${message}`);
    }
  }

  /**
   * Sends an estate dues/levy confirmation after the settlement transaction
   * has committed. Email failures must never undo a successful payment.
   */
  private async sendEstatePaymentEmail(
    payment: Payment,
    paymentMethod: PaymentMethod,
  ): Promise<void> {
    if (!payment.payerId || !payment.organizationId) {
      this.log.warn(
        `Estate payment ${payment.id} is missing its payer or organization`,
      );
      return;
    }

    try {
      const metadata = (payment.metadata ?? {}) as { invoiceId?: string };
      if (!metadata.invoiceId) {
        this.log.warn(`Estate payment ${payment.id} has no invoiceId for email`);
        return;
      }

      const [payer, organization, invoice] = await Promise.all([
        this.prisma.user.findUnique({
          where: { id: payment.payerId },
          select: { email: true, firstName: true },
        }),
        this.prisma.organization.findUnique({
          where: { id: payment.organizationId },
          select: { name: true },
        }),
        this.prisma.estateInvoice.findUnique({
          where: { id: metadata.invoiceId },
          select: { amount: true, amountPaid: true, currency: true, status: true },
        }),
      ]);

      const email = payer?.email?.trim();
      if (!email || email.toLowerCase().endsWith('@pay.neighborhood.app')) {
        return;
      }
      if (!invoice) {
        this.log.warn(
          `Invoice ${metadata.invoiceId} not found while preparing payment email ${payment.id}`,
        );
        return;
      }

      const escapeHtml = (value: string) =>
        value.replace(/[&<>"']/g, (character) => {
          const entities: Record<string, string> = {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;',
          };
          return entities[character];
        });

      const recipientName = escapeHtml(payer?.firstName || 'Resident');
      const organizationName = escapeHtml(organization?.name || 'your estate');
      const invoiceReference = escapeHtml(metadata.invoiceId);
      const paymentReference = escapeHtml(payment.providerRef ?? payment.id);
      const amount = payment.amount.toFixed(2);
      const currency = payment.currency || invoice.currency || 'NGN';
      const outstanding = invoice.amount.sub(invoice.amountPaid).gt(0)
        ? invoice.amount.sub(invoice.amountPaid).toFixed(2)
        : '0.00';
      const paidAt = (payment.paidAt ?? new Date()).toLocaleString('en-NG', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Africa/Lagos',
      });

      const html = `
        <div style="font-family:Arial,sans-serif;line-height:1.6;color:#242424;max-width:600px;margin:0 auto">
          <h2 style="color:#7c2d5b">Payment received</h2>
          <p>Hello ${recipientName},</p>
          <p>We have received your estate ${payment.purpose === 'ESTATE_LEVY' ? 'levy' : 'dues'} payment for <strong>${organizationName}</strong>.</p>
          <table style="border-collapse:collapse;width:100%">
            <tr><td style="padding:8px;border-bottom:1px solid #eee">Amount paid</td><td style="padding:8px;border-bottom:1px solid #eee"><strong>${escapeHtml(currency)} ${amount}</strong></td></tr>
            <tr><td style="padding:8px;border-bottom:1px solid #eee">Invoice reference</td><td style="padding:8px;border-bottom:1px solid #eee">${invoiceReference}</td></tr>
            <tr><td style="padding:8px;border-bottom:1px solid #eee">Payment reference</td><td style="padding:8px;border-bottom:1px solid #eee">${paymentReference}</td></tr>
            <tr><td style="padding:8px;border-bottom:1px solid #eee">Payment method</td><td style="padding:8px;border-bottom:1px solid #eee">${escapeHtml(paymentMethod.replaceAll('_', ' ').toLowerCase())}</td></tr>
            <tr><td style="padding:8px;border-bottom:1px solid #eee">Payment date</td><td style="padding:8px;border-bottom:1px solid #eee">${escapeHtml(paidAt)}</td></tr>
            <tr><td style="padding:8px;border-bottom:1px solid #eee">Outstanding invoice balance</td><td style="padding:8px;border-bottom:1px solid #eee">${escapeHtml(currency)} ${outstanding}</td></tr>
          </table>
          <p>Thank you.</p>
          <p>${organizationName}</p>
        </div>
      `;

      await this.sendEmailSafely(
        email,
        'Your estate payment has been received',
        html,
      );
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'Unknown email error';
      this.log.error(
        `Could not prepare estate payment confirmation email for ${payment.id}: ${message}`,
      );
    }
  }

  /**
   * Sends wallet top-up or online giving confirmation emails.
   * Called only after successful payment settlement.
   */
  private async sendNonOrderPaymentEmail(
    payment: Payment,
    walletBalance?: string,
  ): Promise<void> {
    if (!payment.payerId || !payment.organizationId) {
      return;
    }

    try {
      const [payer, organization] = await Promise.all([
        this.prisma.user.findUnique({
          where: { id: payment.payerId },
          select: {
            email: true,
            firstName: true,
          },
        }),

        this.prisma.organization.findUnique({
          where: { id: payment.organizationId },
          select: {
            name: true,
          },
        }),
      ]);

      // Fix: payer may be null.
      if (!payer) {
        this.log.warn(
          `Payer ${payment.payerId} not found for payment ${payment.id}`,
        );
        return;
      }

      const email = payer.email?.trim();

      // Do not send to synthetic addresses used for Paystack.
      if (!email || email.toLowerCase().endsWith("@pay.neighborhood.app")) {
        return;
      }

      const recipientName = payer.firstName || undefined;

      const organizationName = organization?.name || "your organization";

      const amount = payment.amount.toFixed(2);
      const currency = payment.currency || "NGN";

      // WALLET TOP-UP CONFIRMATION
      if (payment.purpose === "WALLET_FUNDING") {
        if (walletBalance === undefined) {
          this.log.warn(`Wallet balance unavailable for payment ${payment.id}`);
          return;
        }

        const html = this.mailTemplates.render(walletTopupTemplate, {
          recipientName,
          organizationName,
          amount,
          currency,
          newBalance: walletBalance,

          // Fix: providerRef may be null.
          paymentReference: payment.providerRef ?? payment.id,

          paidAt: payment.paidAt ?? new Date(),
        });

        await this.sendEmailSafely(
          email,
          "Your AdugboHub wallet top-up was successful",
          html,
        );

        return;
      }

      // ONLINE GIVING CONFIRMATION
      if (payment.purpose === "GIVING") {
        const metadata = (payment.metadata ?? {}) as {
          type?: GivingType;
          isAnonymous?: boolean;
          pledgeId?: string | null;
        };

        const givingType = metadata.pledgeId
          ? "PLEDGE"
          : (metadata.type ?? "DONATION");

        const html = this.mailTemplates.render(givingConfirmationTemplate, {
          recipientName,
          organizationName,
          givingType,
          amount,
          currency,

          // Fix: providerRef may be null.
          paymentReference: payment.providerRef ?? payment.id,

          paidAt: payment.paidAt ?? new Date(),
          isPledgePayment: !!metadata.pledgeId,
        });

        await this.sendEmailSafely(
          email,
          "Your online giving payment has been confirmed",
          html,
        );
      }
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Unknown email error";

      this.log.error(
        `Could not prepare payment confirmation email for ${payment.id}: ${message}`,
      );
    }
  }

  /** Start an online payment for a PENDING order. */
  async initialize(userId: string, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        payments: true,
        customer: true,
      },
    });

    if (!order) {
      throw new NotFoundException("Order not found");
    }

    if (order.customerId !== userId) {
      throw new ForbiddenException();
    }

    if (order.status !== "PENDING") {
      throw new BadRequestException("This order can no longer be paid");
    }

    if (order.payments.some((p) => p.method === "CASH")) {
      throw new BadRequestException("This order is pay-on-delivery");
    }

    if (order.payments.some((p) => p.status === "SUCCEEDED")) {
      throw new BadRequestException("Order is already paid");
    }

    // Abandon earlier attempts.
    // Paystack references must be unique per attempt.
    await this.prisma.payment.updateMany({
      where: {
        orderId,
        status: "PENDING",
      },
      data: {
        status: "FAILED",
      },
    });

    const reference = `${order.orderNumber}-${randomBytes(3).toString("hex")}`;

    const payment = await this.prisma.payment.create({
      data: {
        organizationId: order.organizationId,
        orderId,
        payerId: userId,
        amount: order.totalAmount,
        method: "CARD",
        status: "PENDING",
        provider: "paystack",
        providerRef: reference,
        purpose: "ORDER",
      },
    });

    try {
      const data = await this.paystack<{
        authorization_url: string;
        access_code: string;
        reference: string;
      }>("/transaction/initialize", {
        method: "POST",
        body: JSON.stringify({
          email:
            order.customer.email ??
            `user-${order.customer.id}@pay.neighborhood.app`,
          amount: order.totalAmount.mul(100).toFixed(0),
          currency: order.currency,
          reference,
          callback_url: this.config.get("PAYSTACK_CALLBACK_URL") || undefined,
          metadata: {
            orderId,
            orderNumber: order.orderNumber,
          },
        }),
      });

      return {
        reference,
        authorizationUrl: data.authorization_url,
        accessCode: data.access_code,
      };
    } catch (error) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: "FAILED" },
      });

      throw error;
    }
  }

  /** Start a card payment that adds credit to an organization's wallet. */
  async initializeTopup(
    user: AuthUser,
    organizationId: string,
    amount: number,
  ) {
    await this.permissions.assert(user, organizationId, "wallet.manage");

    const payer = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });

    const decimal = new Prisma.Decimal(amount.toFixed(2));

    const reference = `TOPUP-${randomBytes(6).toString("hex")}`;

    const payment = await this.prisma.payment.create({
      data: {
        organizationId,
        payerId: user.id,
        amount: decimal,
        method: "CARD",
        status: "PENDING",
        provider: "paystack",
        providerRef: reference,
        purpose: "WALLET_FUNDING",
      },
    });

    try {
      const data = await this.paystack<{
        authorization_url: string;
        access_code: string;
        reference: string;
      }>("/transaction/initialize", {
        method: "POST",
        body: JSON.stringify({
          email: payer.email ?? `user-${payer.id}@pay.neighborhood.app`,
          amount: decimal.mul(100).toFixed(0),
          currency: payment.currency,
          reference,
          callback_url: this.config.get("PAYSTACK_CALLBACK_URL") || undefined,
          metadata: {
            purpose: "wallet_topup",
            organizationId,
          },
        }),
      });

      return {
        reference,
        authorizationUrl: data.authorization_url,
        accessCode: data.access_code,
      };
    } catch (error) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: "FAILED" },
      });

      throw error;
    }
  }

  /** Start a card payment for giving: tithe, offering, donation or pledge. */
  async initializeGiving(
    user: AuthUser,
    organizationId: string,
    dto: GiveOnlineDto,
  ) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        type: true,
        isActive: true,
      },
    });

    if (!org?.isActive || (org.type !== "CHURCH" && org.type !== "MOSQUE")) {
      throw new BadRequestException(
        "Online giving is only available for churches and mosques.",
      );
    }

    const membership = await this.prisma.membership.findUnique({
      where: {
        userId_organizationId: {
          userId: user.id,
          organizationId,
        },
      },
      select: {
        status: true,
      },
    });

    if (membership?.status !== "APPROVED") {
      throw new ForbiddenException("Only approved members can give online.");
    }

    if (dto.pledgeId) {
      const pledge = await this.prisma.pledge.findFirst({
        where: {
          id: dto.pledgeId,
          organizationId,
          churchMember: {
            userId: user.id,
          },
          status: {
            in: ["OPEN", "PARTIALLY_PAID"],
          },
        },
        select: {
          id: true,
        },
      });

      if (!pledge) {
        throw new BadRequestException("Pledge not found or already closed.");
      }
    }

    const payer = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });

    const decimal = new Prisma.Decimal(dto.amount.toFixed(2));

    const reference = `GIVE-${randomBytes(6).toString("hex")}`;

    const payment = await this.prisma.payment.create({
      data: {
        organizationId,
        payerId: user.id,
        amount: decimal,
        method: "CARD",
        status: "PENDING",
        provider: "paystack",
        providerRef: reference,
        purpose: "GIVING",
        metadata: {
          type: dto.pledgeId ? "PLEDGE" : (dto.type ?? "DONATION"),
          isAnonymous: !!dto.isAnonymous,
          pledgeId: dto.pledgeId ?? null,
        },
      },
    });

    try {
      const data = await this.paystack<{
        authorization_url: string;
        access_code: string;
        reference: string;
      }>("/transaction/initialize", {
        method: "POST",
        body: JSON.stringify({
          email: payer.email ?? `user-${payer.id}@pay.neighborhood.app`,
          amount: decimal.mul(100).toFixed(0),
          currency: payment.currency,
          reference,
          callback_url: this.config.get("PAYSTACK_CALLBACK_URL") || undefined,
          metadata: {
            purpose: "giving",
            organizationId,
          },
        }),
      });

      return {
        reference,
        authorizationUrl: data.authorization_url,
        accessCode: data.access_code,
      };
    } catch (error) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: "FAILED" },
      });

      throw error;
    }
  }

  /** Runs inside the settle transaction once Paystack confirms a gift. */
  private async recordOnlineGiving(
    tx: Prisma.TransactionClient,
    payment: Payment,
  ) {
    if (!payment.organizationId || !payment.payerId) {
      throw new Error(
        `Giving payment ${payment.id} is missing its organization or payer`,
      );
    }

    const meta = (payment.metadata ?? {}) as {
      type?: GivingType;
      isAnonymous?: boolean;
      pledgeId?: string | null;
    };

    const member = await tx.churchMember.upsert({
      where: {
        userId_organizationId: {
          userId: payment.payerId,
          organizationId: payment.organizationId,
        },
      },
      create: {
        userId: payment.payerId,
        organizationId: payment.organizationId,
        joinedAt: new Date(),
      },
      update: {},
    });

    await tx.givingRecord.create({
      data: {
        organizationId: payment.organizationId,
        churchMemberId: member.id,
        type: meta.pledgeId ? "PLEDGE" : (meta.type ?? "DONATION"),
        amount: payment.amount,
        currency: payment.currency,
        reference: `paystack:${payment.id}`,
        isAnonymous: !!meta.isAnonymous,
        notes: "Online giving",
      },
    });

    if (meta.pledgeId) {
      const pledge = await tx.pledge.findFirst({
        where: {
          id: meta.pledgeId,
          organizationId: payment.organizationId,
          churchMemberId: member.id,
          status: {
            in: ["OPEN", "PARTIALLY_PAID"],
          },
        },
      });

      if (pledge) {
        const paid = pledge.amountPaid.add(payment.amount);

        await tx.pledge.update({
          where: { id: pledge.id },
          data: {
            amountPaid: paid,
            status: paid.gte(pledge.targetAmount)
              ? "FULFILLED"
              : "PARTIALLY_PAID",
          },
        });
      }
    }
  }
  /** Start a Paystack payment for an estate invoice. */
  async initializeDues(
    user: AuthUser,
    invoiceId: string,
    requestedAmount?: number,
  ) {
    const invoice = await this.prisma.estateInvoice.findUnique({
      where: { id: invoiceId },
      include: {
        charge: { select: { type: true } },
        organization: { select: { isActive: true } },
      },
    });

    if (!invoice) {
      throw new NotFoundException("Invoice not found.");
    }

    if (!invoice.organization.isActive) {
      throw new BadRequestException("This estate is inactive.");
    }

    if (invoice.billedToId !== user.id) {
      throw new ForbiddenException(
        "You are not authorized to pay this invoice.",
      );
    }

    if (invoice.status === "PAID" || invoice.status === "VOID") {
      throw new BadRequestException("This invoice is no longer payable.");
    }

    const balance = invoice.amount.sub(invoice.amountPaid);

    if (balance.lte(0)) {
      throw new BadRequestException("This invoice has no outstanding balance.");
    }

    const amount =
      requestedAmount === undefined
        ? balance
        : new Prisma.Decimal(requestedAmount.toFixed(2));

    if (amount.lte(0) || amount.gt(balance)) {
      throw new BadRequestException(
        "Payment amount exceeds the outstanding balance.",
      );
    }

    const payer = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });

    const reference = `DUES-${randomBytes(6).toString("hex")}`;

    const payment = await this.prisma.payment.create({
      data: {
        organizationId: invoice.organizationId,
        payerId: user.id,
        amount,
        currency: invoice.currency,
        method: "CARD",
        status: "PENDING",
        provider: "paystack",
        providerRef: reference,
        purpose: invoice.charge.type === "LEVY" ? "ESTATE_LEVY" : "ESTATE_DUES",
        metadata: {
          invoiceId: invoice.id,
          estateUnitId: invoice.estateUnitId,
          chargeId: invoice.chargeId,
        },
      },
    });

    try {
      const data = await this.paystack<{
        authorization_url: string;
        access_code: string;
        reference: string;
      }>("/transaction/initialize", {
        method: "POST",
        body: JSON.stringify({
          email: payer.email ?? `user-${payer.id}@pay.neighborhood.app`,
          amount: amount.mul(100).toFixed(0),
          currency: invoice.currency,
          reference,
          callback_url: this.config.get("PAYSTACK_CALLBACK_URL") || undefined,
          metadata: {
            purpose: "estate_dues",
            invoiceId: invoice.id,
            paymentId: payment.id,
            organizationId: invoice.organizationId,
          },
        }),
      });

      return {
        reference,
        authorizationUrl: data.authorization_url,
        accessCode: data.access_code,
        paymentId: payment.id,
        invoiceId: invoice.id,
        amount: amount.toFixed(2),
        currency: invoice.currency,
      };
    } catch (error) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: "FAILED" },
      });

      throw error;
    }
  }
  /**
   * Verifies with Paystack and settles.
   * Safe to call repeatedly from webhook and app callback.
   */
  async settle(reference: string) {
    const payment = await this.prisma.payment.findUnique({
      where: {
        providerRef: reference,
      },
    });

    if (!payment) {
      throw new NotFoundException("Payment not found");
    }

    if (payment.status === "SUCCEEDED") {
      return payment;
    }

    const data = await this.paystack<{
      status: string;
      amount: number;
      currency: string;
      channel: string;
      paid_at?: string;
    }>(`/transaction/verify/${encodeURIComponent(reference)}`);

    if (data.status !== "success") {
      if (
        ["failed", "abandoned", "reversed"].includes(data.status) &&
        payment.status === "PENDING"
      ) {
        return this.prisma.payment.update({
          where: { id: payment.id },
          data: {
            status: "FAILED",
          },
        });
      }

      return payment;
    }

    if (
      String(data.amount) !== payment.amount.mul(100).toFixed(0) ||
      data.currency !== payment.currency
    ) {
      this.log.error(
        `Amount mismatch for ${reference}: got ${data.amount} ${data.currency}, expected ${payment.amount} ${payment.currency}`,
      );

      throw new BadRequestException("Payment amount mismatch");
    }

    let late: string | undefined;

    const result = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.payment.updateMany({
        where: {
          id: payment.id,
          status: {
            not: "SUCCEEDED",
          },
        },
        data: {
          status: "SUCCEEDED",
          paidAt: new Date(data.paid_at ?? Date.now()),
          method: CHANNEL_TO_METHOD[data.channel] ?? "OTHER",
        },
      });

      if (claimed.count === 0) {
        return {
          fresh: false as const,
        };
      }

      let walletBalance: string | undefined;

      // WALLET FUNDING
      if (payment.purpose === "WALLET_FUNDING") {
        if (!payment.organizationId) {
          throw new Error(`Top-up ${payment.id} has no organization`);
        }

        const wallet = await this.wallet.credit(
          tx,
          payment.organizationId,
          payment.amount,
          "TOPUP",
          "Wallet top-up",
          `topup:${payment.id}`,
        );

        walletBalance = wallet.balance.toFixed(2);
      }

      // ONLINE GIVING
      else if (payment.purpose === "GIVING") {
        await this.recordOnlineGiving(tx, payment);
      }

      // ESTATE DUES / LEVY PAYMENT
      else if (
        payment.purpose === "ESTATE_DUES" ||
        payment.purpose === "ESTATE_LEVY"
      ) {
        const metadata = (payment.metadata ?? {}) as {
          invoiceId?: string;
        };

        if (!metadata.invoiceId) {
          throw new Error(
            `Estate payment ${payment.id} is missing its invoiceId`,
          );
        }

        const applied = await applyToInvoice(tx, {
          invoiceId: metadata.invoiceId,
          amount: payment.amount,
          method: CHANNEL_TO_METHOD[data.channel] ?? "OTHER",
          paymentId: payment.id,
          reference: payment.providerRef ?? reference,
          paidAt: new Date(data.paid_at ?? Date.now()),
          allowOverpay: true,
          note: "Online estate dues payment",
        });

        if (applied.excess.gt(0)) {
          const excess = applied.excess.toFixed(2);
          late = `Estate invoice ${metadata.invoiceId} received excess payment of ${excess} ${payment.currency}. Refund or reconciliation required.`;

          // Persist the excess so administrators can identify and reconcile it.
          const existingMetadata =
            payment.metadata &&
            typeof payment.metadata === "object" &&
            !Array.isArray(payment.metadata)
              ? (payment.metadata as Prisma.JsonObject)
              : {};
          await tx.payment.update({
            where: { id: payment.id },
            data: {
              metadata: {
                ...existingMetadata,
                excess,
                reconciliationRequired: true,
              },
            },
          });
        }
      }

      // ORDER PAYMENT
      else if (payment.orderId) {
        const r = await this.orders.confirmOrderTx(tx, payment.orderId);

        if (!r.confirmed) {
          late = String(r.reason);
        }
      }

      return {
        fresh: true as const,
        walletBalance,
      };
    });

    if (result.fresh) {
      // ESTATE PAYMENT EXCESS / RECONCILIATION
      if (
        (payment.purpose === "ESTATE_DUES" ||
          payment.purpose === "ESTATE_LEVY") &&
        late
      ) {
        this.log.error(`Estate payment reconciliation required: ${late}`);
      }

      // ORDER PAYMENT EMAIL
      if (payment.purpose === "ORDER" && payment.orderId) {
        try {
          await this.orders.notifyPaid(payment.orderId, late);
        } catch (error: unknown) {
          const message =
            error instanceof Error
              ? error.message
              : "Unknown order notification error";

          this.log.error(
            `Order payment notification failed for ${payment.id}: ${message}`,
          );
        }
      }

      // ESTATE DUES / LEVY CONFIRMATION EMAIL
      if (
        payment.purpose === "ESTATE_DUES" ||
        payment.purpose === "ESTATE_LEVY"
      ) {
        const settledPayment = await this.prisma.payment.findUniqueOrThrow({
          where: { id: payment.id },
        });
        await this.sendEstatePaymentEmail(
          settledPayment,
          CHANNEL_TO_METHOD[data.channel] ?? "OTHER",
        );
      }

      // WALLET TOP-UP / GIVING EMAIL
      if (
        payment.purpose === "WALLET_FUNDING" ||
        payment.purpose === "GIVING"
      ) {
        const settledPayment = await this.prisma.payment.findUniqueOrThrow({
          where: {
            id: payment.id,
          },
        });

        await this.sendNonOrderPaymentEmail(
          settledPayment,
          result.walletBalance,
        );
      }
    }

    return this.prisma.payment.findUniqueOrThrow({
      where: {
        id: payment.id,
      },
    });
  }

  async status(userId: string, reference: string) {
    const payment = await this.prisma.payment.findUnique({
      where: {
        providerRef: reference,
      },
    });

    if (!payment || payment.payerId !== userId) {
      throw new NotFoundException("Payment not found");
    }

    return this.settle(reference);
  }
}
