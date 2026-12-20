# ACC: approved MP4 → R2 → Metricool

## Scope and status

This feature uses the existing private `acc-product-images` bucket via the Worker binding
`PRODUCT_IMAGES`. Only keys under `marketing/reels/v1/` are written or cleaned.
No changes to catalog JSON, product photos, D1, orders, production Pages, DNS, or
Metricool publication are needed. Do NOT expose the entire R2 bucket publicly.

The feature is **disabled by default**: the Worker must have the dedicated
`ACC_MARKETING_VIDEO_GRANT_KEY` secret (at least 32 random characters). No secret
value belongs in this public repository, logs, or chat. Do not reuse ACC_CONTENTS_TOKEN
or give the assistant an admin session or R2 account credential.

## Before enabling (owner/release operator)

1. Run `node --check src/index.js` and
   `node --test test/marketing-videos.test.mjs`. Perform the standard Worker
   dry-run and regression checks for existing admin/catalog/customer/checkout routes.
   The tests use in-memory R2, not a deployed Worker.
2. Verify current Cloudflare **account-wide** consumption, Standard storage,
   available free headroom and existing lifecycle rules. The application allows
   up to 20 videos of at most 16 MiB (about 320 MiB at a point in time);
   the prefix inventory check is not atomic across simultaneous uploads and
   is not an account billing cap. Upload sequentially. Leave at least 320 MiB
   of measured storage headroom plus a safety margin. Don't enable if insufficient.
3. In R2 dashboard → the existing bucket → Settings → Object lifecycle rules,
   **add** a delete-after-30-days rule for the exact prefix
   `marketing/reels/v1/`. Preserve all existing rules, check no broader expiry
   rule overlaps this prefix earlier, and do not apply to product-photo keys.
   This is a physical deletion backstop, not an upload deadline. A planned
   publication date may be up to 14 days after approval, and the Worker serves
   the media through seven additional days (≤21 days).
4. Obtain owner approval, release through the repository's existing,
   tested Worker release process. Only then install the separate signing
   secret in Cloudflare's secure settings (e.g. securely generate 32 random
   bytes in a password manager), as a Worker secret. Never paste it into chat.
   Confirm that no existing environment values were lost in release.
5. Use a private test environment or upload one **approved** promotional MP4
   from the owner session; verify anonymous HEAD, full GET and Range GET,
   then validate Metricool's media import without posting/publishing anything.
   Verify the old photo path, catalog and checkout again. If tests fail, stop.
   Do not remove/rotate the signing key or roll back the Worker route while
   scheduled content depends on the URLs, unless an emergency takedown is intended.

## Normal owner workflow

Open the existing ACC admin page, sign in via Telegram, use the new
**Рекламное видео для Metricool** panel. Choose the final MP4, set publication date
and time, confirm public access, click upload. The browser hashes the file,
requests an approval grant and uploads using the restricted grant. It verifies
an anonymous HEAD request and returns a public link of the form
`https://allacontactical-bot.allacontactical.workers.dev/marketing-videos/<random-id>.mp4`.
The grant never appears in the UI or local/session storage. The video URL is
intentionally accessible to anyone who possesses it; use no private material.
Send the public link and agreed schedule to the SMM assistant; only schedule
after the link has been validated by Metricool. No post is sent by this feature.

The panel accepts a future time within 14 days. The file is available immediately
and until seven days after planned publication. If a post is moved beyond
that date, approve and upload again and update Metricool BEFORE the old URL
expires. An admin cleanup button removes only expired marked video objects;
the lifecycle rule is the backstop. No catalog files are deleted.

## Scoped API (for a future automated uploader)

1. An authenticated owner calls `POST /admin/marketing-videos/approve`, JSON
   containing approved=true, SHA-256 lowercase hex of exact bytes, integer size
   in bytes, and publish_at ISO timestamp. Existing Telegram admin authorization
   is required, not an ordinary customer session.
2. The signed, short-lived upload grant is bound to hash, size, randomly
   generated object ID and schedule. It expires after at most 30 minutes
   and does not allow other files/keys. Securely provision ONLY this grant
   into an approved uploader's `ACC_MARKETING_UPLOAD_GRANT` environment
   (not command-line args, public logs or chat). Never provide a broad admin
   bearer or the signing secret.
3. The executable reference client:
   `python3 _tools/upload_marketing_video.py APPROVED.mp4`.
   It POSTs raw bytes over HTTPS, checks the returned SHA and size and
   confirms unauthenticated HEAD and bounded Range GET before returning the URL.
   No redirects are followed. Replaying the same approved bytes returns the
   same immutable object and cannot overwrite another key.
4. The current assistant connector has no Cloudflare credential store or
   authenticated upload capability. Anonymous HTTPS from the development
   shell to the existing /catalog/products endpoint returned HTTP 200.
   Secure scoped-grant delivery and deployed upload behavior must still be
   separately confirmed before calling the client from unattended sessions. No video bytes are committed to the public repository.
   Until that is confirmed, the authenticated admin panel is the actual
   supported transfer mechanism, and the assistant only handles the public URL.

The Worker validates size, content type, SHA-256 and bounded MP4 container
structure; it does not transcode or inspect codecs. Export a tested H.264/AAC MP4
and verify with ffprobe / Metricool requirements separately.

## Costs (official documentation, 20 Dec 2026)

- [R2 pricing](https://developers.cloudflare.com/r2/pricing/): Standard free
  allowance 10 GB-month, 1 million Class A, 10 million Class B requests/month;
  Internet egress free. These are shared account allowances, not a hard cap.
  Storage above allowance is chargeable (price change announced for 2027).
- [Worker limits](https://developers.cloudflare.com/workers/platform/limits/):
  our 16 MiB cap is below the Cloudflare Free-plan 100 MB request body
  limit; no paid Worker feature or Stream product is required. Existing Worker
  free request/CPU limits still apply.
- [R2 Worker API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/):
  explicit Standard storage, conditional put, range reads, prefix lists.
- [Object lifecycle](https://developers.cloudflare.com/r2/buckets/object-lifecycles/):
  prefix deletion rules and delayed physical removal.

These limits do not establish the current ACC bill or remaining capacity.
The implementation is prepared for review; it is not a live release or
successful Metricool import until verified by the release operator.
