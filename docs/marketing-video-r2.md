# ACC: approved media → R2 → Metricool

## Scope and status

Existing private `acc-product-images` bucket via the Worker binding
`PRODUCT_IMAGES`. All new files and cleanup use the isolated prefix
`marketing/media/v1/`. No change to catalog JSON, product photos, D1,
orders, production Pages, DNS, or social publishing. Do NOT expose the
entire R2 bucket publicly.

Supported formats: MP4 up to 16 MiB; PNG, JPEG, WebP up to 8 MiB.
Still images have bounded dimensions/structure; videos have bounded MP4
container checks. The Worker does not decode or transcode the media.

The route is **disabled by default** until a dedicated signing secret is
installed on the Worker. The optional unattended upload key only authorizes
a marketing-media approval grant; it does not authorize administration,
catalog, R2 credentials, deletion or other Worker endpoints. Never reuse
an existing admin or ACC_CONTENTS token.

## One-time release and activation (owner/release operator)

1. Verify the PR's real GitHub CI, plus the existing Worker dry-run, admin,
   photo, catalog and customer/checkout regressions. Do not deploy over
   failures. Local tests use in-memory R2, not a live deployment.
2. Open Cloudflare Dashboard → **R2 Object Storage → Overview** and confirm
   current **account-wide** Standard usage/free headroom including
   operations. Before activation, require at least 320 MiB of measured
   storage headroom plus a safety margin. The application permits up to
   20 files × 16 MiB at a point in time. The prefix check is not atomic
   across concurrent uploads and is not an account billing cap; use one
   sequential uploader. Review usage regularly.
3. Open existing bucket **acc-product-images → Settings → Object lifecycle
   rules**, add a **delete after 30 days** rule ONLY for
   `marketing/media/v1/`. Preserve every existing rule and verify no
   broader earlier rule overlaps the prefix. Do not apply this to product
   photos. Publication may be scheduled up to 14 days ahead, and links
   remain available another seven days (≤21 days).
4. Release the reviewed PR by the established Worker process (no new
   paid service). Confirm old production settings are preserved.
5. Open **Workers & Pages → allacontactical-bot → Settings → Variables and
   Secrets**, add a separate secret `ACC_MARKETING_VIDEO_GRANT_KEY` using
   at least 32 random characters. Generate through a secure password
   manager/operator credential mechanism, never paste it into chat, source,
   public PR, command arguments, or logs. This key stays only in Worker.
6. For autonomous upload, create a **distinct** 32-byte random lowercase
   hexadecimal (64 characters) secret named `ACC_MARKETING_UPLOAD_KEY` on
   the Worker and provision that same optional key to the trusted assistant
   execution environment via its secure secret settings/credential manager.
   Never give the assistant the signing key, admin session, broad Cloudflare
   token or R2 credentials. Do not proceed if the secure execution credential
   mechanism is absent. The optional key can be revoked separately without
   interrupting existing public media URLs.
7. Upload one approved promotional media file in a private/review
   environment or controlled live route, verify anonymous HTTPS HEAD,
   full GET/Range GET, then verify Metricool media acceptance as a draft
   **without publication**. Re-check old product images, catalog, and
   checkout. If any validation fails, stop. Do not rotate/remove the signing
   key or roll back routing while scheduled posts need existing URLs.

No credentials, lifecycle rules, billing settings, Worker deployment or
actual media uploads have been modified by preparing this PR. The direct
HTTPS development-shell GET to existing `/catalog/products` returned 200,
but there is no Cloudflare credential in this session, no authenticated gh
CLI, and no deployed media route or confirmed secure provision mechanism.
Do not claim automated publishing or production upload before validating
those prerequisites.

## Normal unattended workflow after the one-time setup

The SMM assistant generates a specific file and shows it for explicit
owner approval with its planned publication time. Only after that approval,
run from the repository root with the trusted scoped key in the secure
execution environment:

```sh
python3 _tools/upload_marketing_video.py APPROVED.mp4 --approved \
  --publish-at 2026-12-22T18:00:00+02:00
```

The same command accepts a final `*.png`, `*.jpg`, `*.jpeg` or `*.webp`.
The client computes SHA-256 and byte length, attests approval and requests
a **30-minute, exact-file** grant using the media-only key. It then POSTs
raw bytes using that short grant, verifies returned MIME/hash/size and
performs anonymous HEAD and bounded Range GET. It prints only the link,
MIME, hash, size and expiry. Redirects are refused; no credential is logged
or printed. Metricool receives that verified public URL, not a credential.

The separate delegated key authorizes the trusted automation to attest
explicit owner approval; the Worker cannot itself read or prove approval
from a conversation. Never set `--approved` automatically for unreviewed
content. This authorization cannot write arbitrary R2 keys, overwrite files,
delete media/photos, or operate the storefront. It must remain secret and
revocable. If secure provisioning is not possible, use the owner workflow.

## Owner workflow and manual fallback

Sign in via Telegram at the existing ACC admin page, use
**Рекламные материалы для Metricool**, select the final file, set publication
date/time (device timezone is explicit), confirm public access, and click
upload. The browser hashes the media, requests an owner-approved grant,
uploads raw bytes and verifies an anonymous HEAD response. It returns a
public link of the form:

`https://allacontactical-bot.allacontactical.workers.dev/marketing-media/<random-id>.<ext>`

The short grant never appears in the UI or browser storage. Only use media
intended for public release; anyone possessing the output link can fetch
it. The link is available immediately and until seven days after the
planned publication. If rescheduling beyond this date, approve/upload
again and update Metricool before expiry. The admin cleanup button deletes
only expired marked marketing objects; the prefix lifecycle rule provides
a physical deletion backstop. Canonical product photo links remain intact.

## API and scoped grants

- Owner session: `POST /admin/marketing-media/approve`.
- Trusted delegated automation: `POST /internal/marketing-media/approve`
  with the dedicated optional upload key. This key cannot authorize admin
  status or cleanup and cannot directly upload bytes.
- Both require JSON `approved=true`, lowercase SHA-256, integer size,
  exact MIME and ISO publication timestamp within 14 days.
- The signed short grant allows only `POST /internal/marketing-media/upload`,
  auth Bearer grant, matching Content-Type and exact bytes. It is bound to
  the hash, size, MIME, random 128-bit object key and schedule. Reuse of the
  same grant with exact bytes is idempotent; conditional write prevents
  overwrites.
- Public path supports GET/HEAD and single byte ranges; no index/cache,
  no directory listing or arbitrary names. Expired/unapproved/foreign
  requests return not found.
- The reference client can alternatively accept a one-off owner-approved
  grant through secure environment `ACC_MARKETING_UPLOAD_GRANT` instead of
  the delegated key, for cases where the owner issues grants separately.

## Tests and limits

Run `node --test tests/marketing-media.test.mjs` (included by the existing
`tests/*.test.mjs` regression command). An optional local real video fixture
can be supplied via `ACC_TEST_MP4`; never commit production media to this
public repository. CLI: `python3 -m py_compile _tools/upload_marketing_video.py`.

- [R2 pricing](https://developers.cloudflare.com/r2/pricing/): Standard free
  allowance 10 GB-month, 1 million Class A, 10 million Class B requests/month;
  Internet egress free. These are shared account allowances, not a hard cap.
  Charges above the allowance apply (2027 Standard storage price change announced).
- [Worker limits](https://developers.cloudflare.com/workers/platform/limits/):
  16 MiB cap below the Cloudflare Free-plan 100 MB request body limit.
  Existing Worker free request/CPU limits apply.
- [R2 Worker API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/):
  explicit Standard storage, conditional put, range reads, prefix lists.
- [Object lifecycle](https://developers.cloudflare.com/r2/buckets/object-lifecycles/):
  prefix deletion rules and delayed physical removal.

These limits do not establish ACC's actual billing or remaining capacity.
No paid Worker feature or Stream product is needed. Metricool's actual
format/size acceptance is only confirmed by a draft import after release.
