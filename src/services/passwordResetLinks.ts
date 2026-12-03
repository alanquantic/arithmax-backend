import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import {
  hashPassword,
  passwordChangeStamp,
  sha256Hex,
} from '../utils/passwords';

const ttlMs = 72 * 60 * 60 * 1000;
const tokenPattern = /^[a-f0-9]{64}$/;

export async function issueOfficePasswordLink(
  tx: Prisma.TransactionClient,
  userId: number
) {
  const link = new URL(
    process.env.STORE_OFFICE_RESET_URL ??
      'https://arithmax-backend-production.up.railway.app/webhooks/store/office/password'
  );
  const token = randomBytes(32).toString('hex');
  const record = {
    tokenHash: sha256Hex(token),
    expiresAt: new Date(Date.now() + ttlMs),
  };
  await tx.storeOfficePasswordLink.upsert({
    where: { userId },
    create: { userId, ...record },
    update: record,
  });
  link.searchParams.set('token', token);
  return link.toString();
}

export async function consumeOfficePasswordLink(
  token: string,
  password: string
) {
  const tokenHash = sha256Hex(token);
  const link = await prisma.storeOfficePasswordLink.findUnique({
    where: { tokenHash },
  });
  if (!link || link.expiresAt <= new Date()) return false;

  const passwordHash = await hashPassword(password);
  return prisma.$transaction(async tx => {
    const consumed = await tx.storeOfficePasswordLink.deleteMany({
      where: { userId: link.userId, tokenHash, expiresAt: { gt: new Date() } },
    });
    if (consumed.count !== 1) return false;
    await tx.user.update({
      where: { id: link.userId },
      data: {
        passwordHash,
        mustChangePassword: false,
        passwordChangedAt: passwordChangeStamp(),
      },
    });
    return true;
  });
}

export function isOfficePasswordToken(token: unknown): token is string {
  return typeof token === 'string' && tokenPattern.test(token);
}
