import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import Sharp from "sharp";

const s3 = new S3Client({});
const BUCKET = process.env.BUCKET;
const WIDTHS = [400, 800, 1600];

export const handler = async (event) => {
  const path = event.rawPath.replace(/^\//, "");
  const q = event.queryStringParameters ?? {};

  const want = parseInt(q.w, 10) || 800;
  const width = WIDTHS.find(w => w >= want) ?? 1600;
  const acceptsWebp = (event.headers.accept ?? "").includes("image/webp");

  // Fetch the original at most once, and only if we actually need to encode.
  let sourcePromise;
  const getSource = () => (sourcePromise ??= s3
    .send(new GetObjectCommand({ Bucket: BUCKET, Key: `original/${path}` }))
    .then(async r => Buffer.from(await r.Body.transformToByteArray())));

  // Choose the delivery format:
  //  - WebP when the browser accepts it — smallest, and it preserves alpha.
  //  - Otherwise fall back by source type: PNG keeps transparency for images
  //    with an alpha channel, JPEG for opaque photos.
  let fmt;
  if (acceptsWebp) {
    fmt = "webp";
  } else {
    const meta = await Sharp(await getSource()).metadata();
    fmt = meta.hasAlpha ? "png" : "jpeg";
  }

  const key = `optimized/${path}/${width}.${fmt}`;

  // Cache hit?
  try {
    const hit = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    return send(Buffer.from(await hit.Body.transformToByteArray()), fmt);
  } catch { }

  // Miss — resize and re-encode.
  const pipeline = Sharp(await getSource())
    .rotate()
    .resize({ width, withoutEnlargement: true });

  const buf = await (
    fmt === "png"
      ? pipeline.png({ compressionLevel: 9, palette: true })
      : pipeline[fmt]({ quality: 78 })
  ).toBuffer();

  await s3.send(new PutObjectCommand({
    Bucket: BUCKET, Key: key, Body: buf,
    ContentType: `image/${fmt}`, CacheControl: "max-age=31536000,public",
  }));

  return send(buf, fmt);
};

const send = (buf, fmt) => ({
  statusCode: 200,
  headers: {
    "content-type": `image/${fmt}`,
    "cache-control": "max-age=31536000,public",
    "vary": "Accept",
  },
  body: buf.toString("base64"),
  isBase64Encoded: true,
});
