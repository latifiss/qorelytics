import { headers } from "next/headers";
import { NextResponse } from "next/server";

import { auth } from "@/src/lib/auth/auth";
import { prisma } from "@/src/lib/db/prisma";

import {
  createStorageKey,
  uploadToR2,
} from "@/src/lib/storage/r2";

import { getFileExtension, datasetUploadSchema } from "@/src/lib/validation/dataset";
import {
  getTierLimits,
  normalizeBillingTier,
  validateFileForTier,
} from "@/src/lib/billing/tierLimits";

import { parseDataset } from "@/src/lib/data/parser";
import { profileDataset } from "@/src/lib/data/profiler";

export const runtime = "nodejs";

export async function POST(request: Request) {
  let uploadedStorageKey: string | null = null;

  try {
    const declaredLength = Number(request.headers.get("content-length") || 0);
    // Reject obviously oversized requests before parsing multipart form data.
    if (declaredLength > 210 * 1024 * 1024) {
      return NextResponse.json({ error: "Upload request is too large." }, { status: 413 });
    }

    const session = await auth.api.getSession({
      headers: await headers(),
    });

    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, tier: true },
    });

    if (!user) {
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }

    const tier = normalizeBillingTier(user.tier);
    const limits = getTierLimits(tier);

    if (limits.maxUploadsPerMonth !== null) {
      const startOfMonth = new Date();
      startOfMonth.setUTCDate(1);
      startOfMonth.setUTCHours(0, 0, 0, 0);

      const uploadsThisMonth = await prisma.dataset.count({
        where: {
          userId: user.id,
          createdAt: { gte: startOfMonth },
        },
      });

      if (uploadsThisMonth >= limits.maxUploadsPerMonth) {
        return NextResponse.json(
          {
            error: `You have reached your ${limits.maxUploadsPerMonth} uploads per month on the ${tier} plan. Upgrade your plan to continue uploading.`,
            code: "UPLOAD_LIMIT_REACHED",
            tier,
            limit: limits.maxUploadsPerMonth,
          },
          { status: 403 },
        );
      }
    }

    const formData = await request.formData();
    const fileValue = formData.get("file");
    const nameValue = formData.get("name");

    if (!(fileValue instanceof File)) {
      return NextResponse.json({ error: "A dataset file is required." }, { status: 400 });
    }

    const parsedName = datasetUploadSchema.safeParse({
      name:
        typeof nameValue === "string"
          ? nameValue
          : fileValue.name.replace(/\.[^/.]+$/, ""),
    });

    if (!parsedName.success) {
      return NextResponse.json(
        { error: parsedName.error.issues[0]?.message ?? "Invalid dataset name." },
        { status: 400 },
      );
    }

    try {
      validateFileForTier(fileValue, tier);
    } catch (error) {
      return NextResponse.json(
        {
          error: error instanceof Error ? error.message : "File does not meet your plan limits.",
          code: "TIER_FILE_LIMIT",
          tier,
        },
        { status: 403 },
      );
    }

    const extension = getFileExtension(fileValue.name);
    const arrayBuffer = await fileValue.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const storageKey = createStorageKey(user.id, fileValue.name);

    const parseFile = new File([buffer], fileValue.name, {
      type: fileValue.type,
    });

    const parsedDataset = await parseDataset(parseFile, extension);

    if (parsedDataset.rows.length === 0) {
      return NextResponse.json({ error: "The uploaded dataset contains no rows." }, { status: 400 });
    }

    if (parsedDataset.columns.length === 0) {
      return NextResponse.json({ error: "The uploaded dataset contains no columns." }, { status: 400 });
    }

    const profile = profileDataset(parsedDataset.rows, parsedDataset.columns);

    await uploadToR2(storageKey, buffer, fileValue.type || "application/octet-stream");
    uploadedStorageKey = storageKey;

    const dataset = await prisma.dataset.create({
      data: {
        userId: user.id,
        name: parsedName.data.name,
        originalFileName: fileValue.name,
        fileUrl: storageKey,
        fileType: fileValue.type || extension,
        fileSize: fileValue.size,
        rowCount: profile.rowCount,
        columnCount: profile.columnCount,
        profile,
        status: "COMPLETED",
      },
      select: {
        id: true,
        name: true,
        originalFileName: true,
        fileType: true,
        fileSize: true,
        rowCount: true,
        columnCount: true,
        status: true,
        createdAt: true,
      },
    });

    uploadedStorageKey = null; // The database now owns this object reference.\n    return NextResponse.json({ dataset, profile }, { status: 201, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (uploadedStorageKey) {
      try {
        const { deleteFromR2 } = await import("@/src/lib/storage/r2");
        await deleteFromR2(uploadedStorageKey);
      } catch (cleanupError) {
        console.error("Failed to clean up orphaned dataset upload:", cleanupError);
      }
    }

    console.error("POST /api/datasets/upload failed:", error);
    return NextResponse.json(
      { error: "Failed to upload and process the dataset. Please check the file and try again." },
      { status: 500, headers: { "Cache-Control": "private, no-store" } },
    );
  }
}
