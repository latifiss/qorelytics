import { NextResponse } from 'next/server';

import { prisma } from '@/src/lib/db/prisma';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const startedAt = Date.now();

  try {
    await prisma.$queryRaw`SELECT 1`;
    return NextResponse.json({
      status: 'ok',
      checks: { database: 'ok' },
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
    }, {
      status: 200,
      headers: { 'Cache-Control': 'no-store, max-age=0' },
    });
  } catch (error) {
    console.error('[GET /api/health] Database readiness check failed:', error);
    return NextResponse.json({
      status: 'degraded',
      checks: { database: 'error' },
      timestamp: new Date().toISOString(),
    }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store, max-age=0' },
    });
  }
}
