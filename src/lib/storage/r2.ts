import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

let client: S3Client | undefined;

function getConfig() {
  const endpoint = process.env.R2_ENDPOINT;
  const accessKeyId = process.env.R2_ACCESS_KEY;
  const secretAccessKey = process.env.R2_SECRET_KEY;
  const bucket = process.env.R2_BUCKET;

  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
    throw new Error("Object storage is not configured. Set R2_ENDPOINT, R2_ACCESS_KEY, R2_SECRET_KEY and R2_BUCKET.");
  }

  return { endpoint, accessKeyId, secretAccessKey, bucket };
}

function getClient(): S3Client {
  if (client) return client;
  const { endpoint, accessKeyId, secretAccessKey } = getConfig();

  client = new S3Client({
    region: "auto",
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 3,
  });

  return client;
}

export async function uploadToR2(key: string, body: Buffer, contentType: string): Promise<void> {
  const { bucket } = getConfig();
  await getClient().send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentType: contentType,
    ContentLength: body.byteLength,
  }));
}

export async function getFromR2(key: string): Promise<Buffer> {
  const { bucket } = getConfig();
  const response = await getClient().send(new GetObjectCommand({ Bucket: bucket, Key: key }));

  if (!response.Body) throw new Error("Object storage returned an empty response.");
  return Buffer.from(await response.Body.transformToByteArray());
}

export async function deleteFromR2(key: string): Promise<void> {
  const { bucket } = getConfig();
  await getClient().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export function createStorageKey(userId: string, fileName: string): string {
  const extension = fileName.split(".").pop()?.toLowerCase() ?? "file";
  const safeExtension = /^[a-z0-9]{1,10}$/.test(extension) ? extension : "file";
  return `datasets/${userId}/${crypto.randomUUID()}.${safeExtension}`;
}
