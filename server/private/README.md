# Private Cycle Signals sleep view

This Worker serves a signed-in owner's main sleep history as a heatmap defaulting to the last 12 months. Choose 3, 6 or 12 rolling months through today, or a calendar year with recorded nights. The current year runs through today. Each column represents a week, with Monday at the top. On smaller screens long periods wrap into two rows. Select a day for the London wake date and sleep duration. Averages exclude missing nights. The public Cycle Signals demo uses its existing synthetic Worker. Ride import and comparison are separate work.

## Configure and verify

1. Deploy this directory as a separate Worker with `npx wrangler deploy --config server/private/wrangler.jsonc` from the repository root. Before setting Google credentials, use the private Worker's **Access** tab to protect **All traffic** with an allow policy for your email only.
2. In Google Cloud, enable the Google Health API and configure your own web OAuth client with the Playground redirect URI. Use Google's [OAuth Playground codelab](https://developers.google.com/health/codelabs/make-your-first-api-call-using-oauth2-playground) with the read-only scope `https://www.googleapis.com/auth/googlehealth.sleep.readonly`. Use the Google account that holds the synced sleep data. Exchange the code for a refresh token. If Google expires a testing grant, repeat consent and replace the token.
3. In the private Worker's **Settings → Variables and Secrets**, add `CYCLE_SIGNALS_OWNER_EMAIL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REFRESH_TOKEN` as secrets. Keep these values out of source and chat.
4. Open the private Worker URL in a signed-out window and verify it requires sign-in. Sign in as the allowed owner and verify the calendar against the Google Health app. Check the public demo separately.

## Data handling

The browser sends its sign-in session to Cloudflare and receives wake dates, durations, London start and wake times, minutes awake and available stage totals. The Worker sends the OAuth client credentials and refresh token to Google's token endpoint, then the access token and date range to Google Health. It processes the response in request memory and serves the summary with `Cache-Control: private, no-store`. It has no database, analytics, scheduled polling, or application logs. Provider and platform account retention policies still apply.

The Patterns section compares rolling duration, weekday distributions by wake date, sleep timing split at a selectable hour and tracker stage estimates. Filters cover the selected period or its last 28 or 90 calendar days. The timing chart groups starts from noon through the following morning. Missing stages are excluded from stage averages. The browser calculates comparisons in memory using the same read-only sleep grant.

The first request covers 35 days. The browser then requests all earlier available history in batches using an encrypted, expiring cursor. Each batch makes one token request and up to eight [sleep requests](https://developers.google.com/health/data-types/sleep) of 25 records, each with an eight-second timeout. The page retries failed batches twice with backoff and marks partial results. Reloading starts a fresh sync. No history is saved to browser storage. To disable access to Google Health, remove the Worker refresh token and revoke the Google grant. Do not enable paid features for this setup.

Run the controlled checks with `node tests/google-health-sleep.mjs`. These checks use fictional responses. Live identity, consent, and account data require deployment and the owner's verification.
