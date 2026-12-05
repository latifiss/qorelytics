import { headers } from 'next/headers';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { auth } from '@/src/lib/auth/auth';
import { runAnalysis } from '@/src/lib/ai/analyzer';
import type { AnalysisMessage } from '@/src/lib/ai/analyzer';
import type { DatasetProfile } from '@/src/types/dataset';

export const runtime = 'nodejs';
export const maxDuration = 60;

const MAX_REQUEST_BYTES = 1_000_000;
const requestSchema = z.object({
  dataset: z.record(z.string(), z.unknown()),
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().min(1).max(12_000),
  })).max(40).optional().default([]),
  userQuestion: z.string().trim().max(4_000).optional(),
}).strict();

export async function POST(request: NextRequest) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_REQUEST_BYTES) {
    return NextResponse.json({ success: false, error: 'Request payload is too large.' }, { status: 413 });
  }

  try {
    const rawBody = await request.text();
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_REQUEST_BYTES) {
      return NextResponse.json({ success: false, error: 'Request payload is too large.' }, { status: 413 });
    }

    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ success: false, error: 'Invalid JSON payload.' }, { status: 400 });
    }

    const parsed = requestSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json({
        success: false,
        error: 'Invalid analysis request.',
        issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
      }, { status: 400 });
    }

    const messages = parsed.data.messages as AnalysisMessage[];
    const result = await runAnalysis({
      dataset: parsed.data.dataset as DatasetProfile,
      messages,
      userQuestion: parsed.data.userQuestion,
    });

    return NextResponse.json({ success: true, data: result }, {
      status: 200,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    console.error('[POST /api/analysis]', error);
    return NextResponse.json({
      success: false,
      error: 'Analysis could not be completed. Please try again.',
    }, { status: 500 });
  }
}
