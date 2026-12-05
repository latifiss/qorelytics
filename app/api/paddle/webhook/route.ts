import { createHmac, timingSafeEqual } from 'node:crypto';
import { Prisma } from '@/src/generated/prisma/client';
import { NextResponse } from 'next/server';

import { prisma } from '@/src/lib/db/prisma';
import { getTierFromPriceId } from '@/src/lib/paddle';

export const runtime = 'nodejs';

const MAX_WEBHOOK_BYTES = 1_000_000;
const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

function verifyPaddleSignature(rawBody: string, signature: string, secret: string): boolean {
  const parts = signature.split(';').reduce<Record<string, string[]>>((acc, part) => {
    const separator = part.indexOf('=');
    if (separator <= 0) return acc;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key && value) acc[key] = [...(acc[key] ?? []), value];
    return acc;
  }, {});

  const timestamp = parts.ts?.[0];
  const signatures = parts.h1 ?? [];
  if (!timestamp || signatures.length === 0 || !/^\d+$/.test(timestamp)) return false;

  const timestampNumber = Number(timestamp);
  if (!Number.isSafeInteger(timestampNumber)) return false;
  if (Math.abs(Date.now() / 1000 - timestampNumber) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const expected = createHmac('sha256', secret)
    .update(`${timestamp}:${rawBody}`)
    .digest();

  return signatures.some((candidate) => {
    if (!/^[a-f0-9]{64}$/i.test(candidate)) return false;
    const supplied = Buffer.from(candidate, 'hex');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}

export async function POST(request: Request) {
  const secret = process.env.PADDLE_WEBHOOK_SECRET;
  const signature = request.headers.get('paddle-signature');

  if (!secret || !signature) {
    return NextResponse.json({ error: 'Webhook verification is not configured.' }, { status: 500 });
  }

  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > MAX_WEBHOOK_BYTES) {
    return NextResponse.json({ error: 'Webhook payload is too large.' }, { status: 413 });
  }

  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_WEBHOOK_BYTES) {
    return NextResponse.json({ error: 'Webhook payload is too large.' }, { status: 413 });
  }

  if (!verifyPaddleSignature(rawBody, signature, secret)) {
    return NextResponse.json({ error: 'Invalid webhook signature.' }, { status: 401 });
  }

  let event: Record<string, any>;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Invalid webhook payload.' }, { status: 400 });
    }
    event = parsed as Record<string, any>;
  } catch {
    return NextResponse.json({ error: 'Invalid webhook payload.' }, { status: 400 });
  }

  const eventId = event.event_id;
  const eventType = event.event_type;
  if (typeof eventId !== 'string' || !eventId || typeof eventType !== 'string' || !eventType) {
    return NextResponse.json({ error: 'Missing event metadata.' }, { status: 400 });
  }

  try {
    await prisma.$transaction(async (tx) => {
      // The unique eventId constraint is the idempotency lock. The event and
      // associated account update commit together, so retries cannot lose work.
      if (eventType === 'transaction.completed') {
        const transaction = event.data;
        const userId = typeof transaction?.custom_data?.userId === 'string'
          ? transaction.custom_data.userId
          : null;
        const priceId = transaction?.items?.[0]?.price?.id;
        if (!userId || typeof priceId !== 'string') {
          throw new Error('INVALID_BILLING_METADATA');
        }

        await tx.user.update({
          where: { id: userId },
          data: {
            tier: getTierFromPriceId(priceId),
            ...(typeof transaction.customer_id === 'string' ? { paddleCustomerId: transaction.customer_id } : {}),
            ...(typeof transaction.subscription_id === 'string' ? { paddleSubscriptionId: transaction.subscription_id } : {}),
            paddlePriceId: priceId,
          },
        });
      } else if (eventType.startsWith('subscription.')) {
        const subscription = event.data;
        const userId = typeof subscription?.custom_data?.userId === 'string'
          ? subscription.custom_data.userId
          : null;
        if (!userId || typeof subscription?.id !== 'string') {
          throw new Error('INVALID_BILLING_METADATA');
        }

        const priceId = subscription?.items?.[0]?.price?.id;
        const currentPeriodEnd = subscription?.current_billing_period?.ends_at
          ? new Date(subscription.current_billing_period.ends_at)
          : null;
        if (currentPeriodEnd && Number.isNaN(currentPeriodEnd.getTime())) {
          throw new Error('INVALID_BILLING_METADATA');
        }

        await tx.user.update({
          where: { id: userId },
          data: {
            tier: ['active', 'trialing'].includes(subscription.status) ? getTierFromPriceId(priceId) : 'free',
            paddleCustomerId: typeof subscription.customer_id === 'string' ? subscription.customer_id : null,
            paddleSubscriptionId: subscription.id,
            paddleSubscriptionStatus: typeof subscription.status === 'string' ? subscription.status : null,
            paddlePriceId: typeof priceId === 'string' ? priceId : null,
            paddleCurrentPeriodEnd: currentPeriodEnd,
          },
        });
      }

      await tx.paddleEvent.create({ data: { eventId, eventType } });
    });

    return NextResponse.json({ received: true });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return NextResponse.json({ received: true, duplicate: true });
    }
    if (error instanceof Error && error.message === 'INVALID_BILLING_METADATA') {
      return NextResponse.json({ error: 'Missing or invalid billing metadata.' }, { status: 400 });
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      return NextResponse.json({ error: 'Billing account was not found.' }, { status: 404 });
    }

    console.error('[POST /api/paddle/webhook] Failed to process event:', error);
    return NextResponse.json({ error: 'Webhook processing failed. Paddle may retry this event.' }, { status: 500 });
  }
}
