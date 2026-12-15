# Security policy

## Supported versions

Only the latest release receives security fixes.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private reporting instead:
**Security → Report a vulnerability** on this repository
(https://github.com/Mangadonf/homebridge-intuis-energy/security/advisories/new).

Include the plugin version, Homebridge and Node.js versions, and steps to reproduce.
Never include your Intuis password, tokens or unredacted logs.

You should get a first answer within 7 days.

## How this project protects you

- **Read-only.** The plugin asks Intuis for a token limited to the `read_muller` scope and only calls read endpoints (`homesdata`, `homestatus`, `gethomemeasure`, `getroommeasure`). It never sends a command to your heaters or water heater, and it publishes no HomeKit (HAP) accessory, so the native Intuis HomeKit integration is left untouched.
- **Only the Intuis cloud.** It talks to the two fixed Intuis hosts over HTTPS (`app.muller-intuitiv.net`, `app-prod.intuis-sas.com`), refuses redirects so the password or token can never be forwarded elsewhere, caps answer sizes, and sends nothing anywhere else. No telemetry.
- **Credentials.** The password stays in your Homebridge `config.json`; tokens live in memory only. Neither is ever logged, nor are API answers.
- **Local data.** The only file it writes is `intuis-energy.json` in the Homebridge storage folder (energy counters, no credential), readable by the Homebridge user only.
- **Supply chain.** No runtime dependency; dev dependencies locked in `package-lock.json` with exact versions; install scripts are disabled.
- **Releases** are built by GitHub Actions with npm trusted publishing (no long-lived token) and signed provenance, then staged: npm scans each one for malware and the maintainer approves it with 2FA. Check it with `npm audit signatures`.
- Every GitHub Action is pinned to a full commit SHA; workflows run with least-privilege permissions; CodeQL, Dependabot, dependency review and OpenSSF Scorecard run continuously.
