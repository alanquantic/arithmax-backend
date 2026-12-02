import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { StoreOfficeMailService } from './storeOfficeMailService';
import { hashPassword } from '../utils/passwords';
import { parseDateOnlyInput } from '../utils/date';
import { issueOfficePasswordLink } from './passwordResetLinks';

type LicenseItem = {
  id?: string;
  sku?: string;
  access?: {
    planCode?: string;
    durationMonths?: number;
    duration?: { value: number; unit: string };
  } | null;
};

export type StoreWebhookPayload = {
  event?: string;
  kind?: string;
  deliveryId?: string;
  sentAt?: string;
  customer?: {
    email?: string;
    firstName?: string;
    lastName?: string;
    fullName?: string;
    phone?: string;
    birthDate?: string;
  };
  order?: { id?: string; paidAt?: string; createdBy?: unknown };
  triggeredBy?: LicenseItem[];
};

type PurchaseResult = {
  itemId: string;
  action: 'created' | 'renewed' | 'already_applied';
  accountId: string;
  email: string;
  planCode: string | null;
  expiresAt: string | null;
  accessEmailSent: boolean;
};

export class StoreWebhookError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string
  ) {
    super(message ?? code);
  }
}

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const accountFields = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  license: {
    select: {
      expirationDate: true,
      startsAt: true,
      status: true,
      planId: true,
    },
  },
} as const;

export function normalizeEmail(input: unknown) {
  const email = typeof input === 'string' ? input.trim().toLowerCase() : '';
  if (email.length > 320 || !emailPattern.test(email)) {
    throw new StoreWebhookError(400, 'invalid_payload', 'Correo inválido.');
  }
  return email;
}

export class StoreOfficePurchaseService {
  private readonly mailService = new StoreOfficeMailService();

  async process(payload: StoreWebhookPayload) {
    const deliveryId =
      typeof payload.deliveryId === 'string' ? payload.deliveryId.trim() : '';
    if (!deliveryId)
      throw new StoreWebhookError(
        400,
        'invalid_payload',
        'deliveryId es requerido.'
      );
    if (payload.event !== 'purchase.completed' || payload.kind !== 'license')
      return { ok: true, results: [] };
    const email = normalizeEmail(payload.customer?.email);
    if (payload.triggeredBy && !Array.isArray(payload.triggeredBy)) {
      throw new StoreWebhookError(
        400,
        'invalid_payload',
        'triggeredBy debe ser una lista.'
      );
    }
    const chosen = chooseLicense(payload.triggeredBy ?? []);
    if (!chosen) return { ok: true, results: [] };

    const itemId =
      typeof chosen.id === 'string' && chosen.id
        ? chosen.id
        : (payload.order?.id ?? deliveryId);
    const itemKey = chosen.id
      ? `store:purchase-item:${itemId}`
      : `store:legacy-purchase:${itemId}`;
    const planCode = chosen.access?.planCode ?? chosen.sku ?? null;
    const months = licenseMonths(chosen);
    const paidAt = payload.order?.paidAt
      ? new Date(payload.order.paidAt)
      : new Date();
    if (Number.isNaN(paidAt.getTime()))
      throw new StoreWebhookError(400, 'invalid_payload', 'paidAt inválido.');

    const prepared = await prisma.$transaction(async tx => {
      await lock(tx, [deliveryId, itemKey, `store:email:${email}`]);
      const delivery = await tx.storeOfficeEvent.findUnique({
        where: { deliveryId },
      });
      const previous = delivery?.payload as
        | { results?: PurchaseResult[] }
        | undefined;
      if (delivery?.status === 'processed' && previous?.results)
        return { results: previous.results };
      const item = await tx.storeOfficeEvent.findUnique({
        where: { deliveryId: itemKey },
      });
      const itemResult = (
        item?.payload as { result?: PurchaseResult } | undefined
      )?.result;
      if (itemResult) {
        const results: PurchaseResult[] = [
          { ...itemResult, action: 'already_applied' },
        ];
        await record(
          tx,
          deliveryId,
          'purchase.completed',
          { request: payload, results },
          item?.userId ?? undefined
        );
        return { results };
      }
      const account = await findAccount(tx, email);
      const legacyDelivery = await tx.purchaseEvent.findUnique({
        where: { deliveryId },
      });
      const legacy =
        legacyDelivery && legacyDelivery.status !== 'failed'
          ? legacyDelivery
          : chosen.id
            ? await legacyPurchase(tx, chosen.id)
            : undefined;
      if (legacy) {
        const results: PurchaseResult[] = [];
        if (legacy.userId && account && account.id === legacy.userId) {
          results.push({
            itemId,
            action: 'already_applied',
            accountId: String(account.id),
            email: account.email,
            planCode: account.license?.planId ?? planCode,
            expiresAt: account.license?.expirationDate?.toISOString() ?? null,
            accessEmailSent: false,
          });
          await record(
            tx,
            itemKey,
            'purchase.item',
            { result: results[0] },
            account.id
          );
        }
        if (legacy.status === 'processed') {
          await record(
            tx,
            deliveryId,
            'purchase.completed',
            { request: payload, results },
            legacy.userId ?? undefined
          );
        }
        return { results };
      }

      const customer = payload.customer ?? {};
      const now = new Date();
      const currentExpiry = account?.license?.expirationDate;
      const expiresAt = addMonths(
        account
          ? currentExpiry && currentExpiry > now
            ? currentExpiry
            : now
          : paidAt,
        months
      );
      const license = {
        status: 1,
        planId: planCode,
        startsAt: account?.license?.startsAt ?? paidAt,
        expirationDate: expiresAt,
      };
      let userId: number;
      let resetUrl: string | undefined;
      if (account) {
        userId = account.id;
        await tx.license.upsert({
          where: { userId },
          update: license,
          create: { userId, ...license },
        });
      } else {
        const created = await tx.user.create({
          data: {
            email,
            passwordHash: await hashPassword(randomBytes(32).toString('hex')),
            firstName: customer.firstName ?? customer.fullName ?? null,
            lastName: customer.lastName ?? null,
            phone: customer.phone ?? null,
            birthDate: parseDateOnlyInput(customer.birthDate) ?? null,
            license: { create: license },
          },
          select: { id: true },
        });
        userId = created.id;
        resetUrl = await issueOfficePasswordLink(tx, userId);
      }
      const result: PurchaseResult = {
        itemId,
        action: account ? 'renewed' : 'created',
        accountId: String(userId),
        email: account?.email ?? email,
        planCode,
        expiresAt: expiresAt.toISOString(),
        accessEmailSent: false,
      };
      await record(tx, itemKey, 'purchase.item', { result }, userId);
      await record(
        tx,
        deliveryId,
        'purchase.completed',
        { request: payload, results: [result] },
        userId
      );
      return {
        results: [result],
        delivery: {
          userId,
          expiresAt,
          resetUrl,
          firstName: account?.firstName ?? customer.firstName,
        },
      };
    });

    if (prepared.delivery) {
      const { userId, expiresAt, resetUrl, firstName } = prepared.delivery;
      const result = prepared.results[0];
      const mail = resetUrl
        ? await this.mailService.sendOfficeAccess(result.email, {
            firstName,
            planCode,
            expiresAt,
            resetUrl,
            welcome: true,
          })
        : await this.mailService.sendOfficeRenewal(result.email, {
            firstName,
            planCode,
            expiresAt,
          });
      if (mail.ok) {
        result.accessEmailSent = true;
        await prisma.$transaction(async tx => {
          await lock(tx, [deliveryId, itemKey]);
          await record(tx, itemKey, 'purchase.item', { result }, userId);
          await record(
            tx,
            deliveryId,
            'purchase.completed',
            { request: payload, results: [result] },
            userId
          );
        });
        await this.mailService.sendThankYou(result.email, { firstName });
      }
    }
    return { ok: true, results: prepared.results };
  }

  async lookup(email: string) {
    const account = await findAccount(prisma, email);
    if (!account) return { ok: true, exists: false };
    const { license } = account;
    const active =
      license?.status === 1 &&
      Boolean(license.expirationDate && license.expirationDate > new Date());
    return {
      ok: true,
      exists: true,
      accountId: String(account.id),
      email: account.email,
      name:
        [account.firstName, account.lastName].filter(Boolean).join(' ') || null,
      planCode: license?.planId ?? null,
      expiresAt: license?.expirationDate?.toISOString() ?? null,
      status: license ? (active ? 'active' : 'expired') : 'none',
    };
  }

  async resend(email: string, requestId: string) {
    const key = `store:resend:${requestId}`;
    const prepared = await prisma.$transaction(async tx => {
      await lock(tx, [key, `store:email:${email}`]);
      const previous = await tx.storeOfficeEvent.findUnique({
        where: { deliveryId: key },
      });
      if (previous) {
        const receipt = previous.payload as {
          email: string;
          status: number;
          response: Prisma.JsonObject;
        };
        if (receipt.email !== email)
          throw new StoreWebhookError(409, 'request_conflict');
        return receipt;
      }
      const account = await findAccount(tx, email);
      if (!account) {
        const receipt = {
          email,
          status: 404,
          response: { ok: false, error: 'account_not_found' },
        };
        await record(tx, key, 'access.resend.rejected', receipt);
        return receipt;
      }
      const count = await tx.storeOfficeEvent.count({
        where: {
          event: 'access.resend',
          createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
          payload: { path: ['email'], equals: email },
        },
      });
      if (count >= 5)
        return { status: 429, response: { ok: false, error: 'rate_limited' } };
      const resetUrl = await issueOfficePasswordLink(tx, account.id);
      const planCode = account.license?.planId ?? null;
      const expiresAt = account.license?.expirationDate ?? null;
      await record(
        tx,
        key,
        'access.resend',
        {
          email,
          status: 409,
          response: { ok: false, error: 'delivery_pending' },
        },
        account.id
      );
      return {
        status: 200,
        response: {
          ok: true,
          status: 'sent',
          email: account.email,
          accountId: String(account.id),
          planCode,
          expiresAt: expiresAt?.toISOString() ?? null,
        },
        mail: {
          email: account.email,
          firstName: account.firstName,
          planCode,
          expiresAt,
          resetUrl,
          welcome: false,
        },
        userId: account.id,
      };
    });
    if (!('mail' in prepared) || !prepared.mail)
      return { status: prepared.status, response: prepared.response };
    const mail = await this.mailService.sendOfficeAccess(
      prepared.mail.email,
      prepared.mail
    );
    const status = mail.ok ? 200 : 502;
    const response = mail.ok
      ? prepared.response
      : { ok: false, error: 'email_delivery_failed' };
    await record(
      prisma,
      key,
      'access.resend',
      { email, status, response },
      prepared.userId
    );
    return { status, response };
  }
}

function findAccount(tx: Prisma.TransactionClient, email: string) {
  return tx.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: accountFields,
  });
}

async function lock(tx: Prisma.TransactionClient, keys: string[]) {
  for (const key of [...new Set(keys)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }
}

function record(
  tx: Prisma.TransactionClient,
  deliveryId: string,
  event: string,
  payload: object,
  userId?: number
) {
  const receipt = (payload as { results?: PurchaseResult[] }).results?.[0];
  const action =
    receipt?.action === 'created'
      ? 'user_created'
      : receipt?.action === 'renewed'
        ? 'license_renewed'
        : undefined;
  const data = {
    event,
    payload: payload as Prisma.InputJsonValue,
    status: 'processed',
    processedAt: new Date(),
    userId,
    action,
  };
  return tx.storeOfficeEvent.upsert({
    where: { deliveryId },
    update: data,
    create: { deliveryId, ...data },
  });
}

function licenseMonths(item: LicenseItem) {
  const access = item?.access;
  const duration = access?.duration;
  const months = Number(
    access?.durationMonths ??
      (duration &&
        {
          month: duration.value,
          year: duration.value * 12,
        }[duration.unit as 'month' | 'year'])
  );
  return Number.isInteger(months) && months > 0 ? months : 0;
}

function chooseLicense(items: LicenseItem[]) {
  return items.reduce<LicenseItem | undefined>(
    (best, item) =>
      licenseMonths(item) > (best ? licenseMonths(best) : 0) ? item : best,
    undefined
  );
}

async function legacyPurchase(tx: Prisma.TransactionClient, itemId: string) {
  const matches = await tx.$queryRaw<
    Array<{
      payload: StoreWebhookPayload;
      userId: number | null;
      status: string;
    }>
  >`
    SELECT payload, user_id AS "userId", status FROM purchase_events
    WHERE event = 'purchase.completed' AND status = 'processed'
      AND payload->'triggeredBy' @> ${JSON.stringify([{ id: itemId }])}::jsonb
  `;
  return matches.find(
    ({ payload }) => chooseLicense(payload.triggeredBy ?? [])?.id === itemId
  );
}

// Si el día no existe en el mes de destino, se conserva el último día del mes.
function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  const day = result.getDate();
  result.setDate(1);
  result.setMonth(result.getMonth() + months);
  const lastDay = new Date(
    result.getFullYear(),
    result.getMonth() + 1,
    0
  ).getDate();
  result.setDate(Math.min(day, lastDay));
  return result;
}
