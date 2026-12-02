import { createHmac, timingSafeEqual } from 'node:crypto';

export function hasValidStoreSignature(
  rawBody: Buffer | undefined,
  input: unknown
): boolean {
  const secret = process.env.STORE_WEBHOOK_SECRET;
  const signature = String(input ?? '')
    .trim()
    .toLowerCase();
  if (!secret || !signature || !rawBody) return false;

  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const actualBytes = Buffer.from(signature, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}
