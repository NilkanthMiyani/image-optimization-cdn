# Image Optimization — S3 + Lambda + CloudFront

On-the-fly image resizing and format conversion. A Lambda reads originals from
S3, resizes with [sharp](https://sharp.pixelplumbing.com/), serves WebP or JPEG
based on the browser's `Accept` header, and caches every variant back in S3.
CloudFront sits in front so each variant hits Lambda only once.

```
Browser ──► CloudFront ──► Lambda Function URL ──► S3
                              │  hit? serve optimized/…
                              └─ miss? read original/… → resize → write optimized/… → serve
```

## Layout

| File          | Purpose                                    |
|---------------|--------------------------------------------|
| `index.mjs`   | Lambda handler                             |
| `trust.json`  | IAM trust policy (lets Lambda assume role) |
| `policy.json` | IAM permissions (S3 + CloudWatch Logs)     |

## How it works

- Request path `photos/hero.jpg?w=800` maps to `original/photos/hero.jpg`.
- `w` snaps up to the nearest of `[400, 800, 1600]`.
- Format is chosen per request:
  - `Accept: image/webp` → **WebP** (quality 78) — smallest, and it preserves transparency.
  - Otherwise → **PNG** if the original has an alpha channel (transparency survives), else **JPEG** (quality 78).
- Result is cached at `optimized/photos/hero.jpg/800.webp` and reused.
- Ceiling of 6 Lambda runs per image (3 widths × 2 formats — a given image is either WebP+JPEG or WebP+PNG); everything else is a CloudFront hit.

## What quality do users get?

Web quality, not the original. Delivered images are resized (max 1600px wide) and
lossily re-encoded at **quality 78** (WebP/JPEG) — the usual "looks clean on screen,
much smaller file" sweet spot. Transparent images keep their alpha (WebP, or PNG on
old browsers). The pristine original is never served; it stays in `original/`. Tune
fidelity vs. size via `quality` and the `WIDTHS` array in `index.mjs`.

## Prerequisites

- AWS CLI configured (`aws configure`)
- Node.js 20+ and `zip`

Set a region once so every command lands in the same place:

---

## 1. Create the S3 bucket and upload an original

```bash
aws s3 mb s3://my-images
aws s3 cp hero.jpg s3://my-images/original/photos/hero.jpg
```

## 2. Create the IAM role

```bash
aws iam create-role --role-name img-fn \
  --assume-role-policy-document file://trust.json

aws iam put-role-policy --role-name img-fn \
  --policy-name img-fn-policy --policy-document file://policy.json
```

## 3. Build the deployment package

`sharp` ships native binaries, so build for the Lambda platform (`linux/x64`):

```bash
mkdir build && cd build
npm init -y && npm pkg set type=module
npm i --cpu=x64 --os=linux sharp
cp ../index.mjs .
zip -r ../fn.zip . && cd ..
```

## 4. Create the Lambda + Function URL

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)

aws lambda create-function \
  --function-name img-optimizer \
  --runtime nodejs20.x \
  --role arn:aws:iam::$ACCOUNT:role/img-fn \
  --handler index.handler \
  --zip-file fileb://fn.zip \
  --memory-size 1536 \
  --timeout 30 \
  --environment "Variables={BUCKET=my-images}"

aws lambda create-function-url-config \
  --function-name img-optimizer \
  --auth-type NONE

aws lambda add-permission \
  --function-name img-optimizer \
  --statement-id FunctionURLAllowPublicAccess \
  --action lambda:InvokeFunctionUrl \
  --principal "*" \
  --function-url-auth-type NONE
```

Grab the URL and test before wiring up CloudFront:

```bash
aws lambda get-function-url-config \
  --function-name img-optimizer --query FunctionUrl --output text

curl -H "Accept: image/webp" \
  "https://xxxx.lambda-url.ap-south-1.on.aws/photos/hero.jpg?w=800" -o out.webp
```

> **Redeploying code:** rebuild `fn.zip` (step 3), then
> `aws lambda update-function-code --function-name img-optimizer --zip-file fileb://fn.zip`.

## 5. Put CloudFront in front (console)

**CloudFront → Create distribution:**

- **Origin domain** — the Function URL host only, e.g. `xxxx.lambda-url.ap-south-1.on.aws`
  (strip `https://` and the trailing `/`)
- **Protocol** — HTTPS only
- **Viewer protocol policy** — Redirect HTTP to HTTPS
- **Allowed methods** — GET, HEAD
- **Compress objects automatically** — Yes
- **Cache policy** — create a new one:
  - Headers → Include the following → `Accept`
  - Query strings → Include the following → `w`
  - Cookies → None
  - Min TTL 1, Default 86400, Max 31536000

Save and wait for the deploy to finish.

**Why these cache settings:** including `Accept` is what lets WebP and JPEG
variants coexist — without it CloudFront caches one and serves WebP bytes to a
browser that asked for JPEG. Including only `w` (not all query strings) stops
random params from fragmenting the cache.

## 6. Use it

```html
<img src="https://d123abc.cloudfront.net/photos/hero.jpg?w=800">
```