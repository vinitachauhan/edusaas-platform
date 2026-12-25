# Runbook: the status page

The status page is one static file, hosted apart from the product (the `status` Terraform stack in us-east-1), so it stays up when the product is down. The on-call engineer updates it by hand. Design: [ADR 0015 section 10](../adr/0015-launch-hardening.md).

**Update it within 15 minutes of declaring a SEV1 or SEV2**, then at least every hour until resolved, and once more when resolved.

## Update

1. Edit `status/status.json`:
   - set the affected components' `state`: `operational`, `degraded`, `partial_outage`, `major_outage` or `maintenance`
   - add or update the incident in `incidents`: `title`, `impact` (`minor`, `major`, `critical` or `maintenance`), the affected `components` by name, and a new entry in `updates` (the page sorts them, newest first) with `at`, `status` (`investigating`, `identified`, `monitoring`, `resolved`; for planned work `scheduled`, `in_progress`, `completed`) and `message` in plain words: what users see, what we are doing, when the next update is
   - when resolved, set the incident's `resolvedAt` and put the components back to `operational`
   - set `updatedAt` to now (UTC)

   ```json
   {
     "title": "Attendance cannot be saved in India",
     "impact": "major",
     "components": ["School data (India)"],
     "resolvedAt": null,
     "updates": [
       {
         "at": "2027-01-04T04:10:00Z",
         "status": "identified",
         "message": "Saving attendance fails for schools in India. Registers taken on the app are kept on the phone and will be sent when this is fixed. Next update by 05:00 UTC."
       }
     ]
   }
   ```

2. Build the page: `pnpm status:build`. It refuses invalid JSON and writes `status/dist/index.html`.
3. Publish it (credentials for the status account; outputs from the `status` stack):
   ```sh
   aws s3 cp status/dist/index.html s3://<bucket>/index.html --content-type "text/html; charset=utf-8" --cache-control "max-age=30"
   aws cloudfront create-invalidation --distribution-id <distribution_id> --paths "/index.html" "/"
   ```
4. Open `https://status.<base domain>` in a private window and check it.
5. Commit `status/status.json` afterwards, so the history is kept. Do not wait for review to publish.

## Writing for parents and teachers

- Say what they see ("Attendance cannot be saved in India"), not what broke ("RDS failover").
- Never name a school or a person, and never post a guess at the cause.
- Give the time of the next update, and keep to it.

## If the build tooling is unavailable

The page is plain HTML. Download the current `index.html` from the bucket, edit the text by hand, and upload it with the same commands. Fix the JSON afterwards.
