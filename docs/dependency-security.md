# Production dependency security record

## pnpm 12.10.1 — 2026-12-24

`pnpm audit:production` failed on 2026-12-24 for every tree that pins pnpm 12.9.1, `main`
(cbef21f) included; first seen in #494's PR CI run
[51585900177](https://github.com/PavelArs/capital-tracker/actions/runs/51585900177):
[GHSA-jg5c-8mvg-5wph](https://github.com/advisories/GHSA-jg5c-8mvg-5wph), critical, "pnpm v12
global-virtual-store escape: dependency manifest version path traversal writes files outside
the store", vulnerable `>=12.0.0 <12.10.0`, path `packageManagerDependencies>pnpm`. The
advisory concerns the package manager pinned in `packageManager`, not a runtime dependency;
the release images remove pnpm from the runtime stage. The pin moved from 12.9.1 to 12.10.1,
the last patch of the first fixed minor (12.10.0), in `package.json`, the lockfile's
`packageManagerDependencies`, both Dockerfiles' build stages and the DEP-001 gate. After the
change `pnpm audit --prod --audit-level high` reports no known vulnerabilities.

## Development-only Dependabot alerts — 2026-12-20

`pnpm audit --prod` on `main` (bc8f6e0) reported no known vulnerabilities, but the
full `pnpm audit` reported 31 development-only findings (22 high, 8 moderate, 1 low),
the same packages and versions that GitHub's dependency graph lists for Dependabot:

- `@fission-ai/openspec` 2.4.0 pins `skills` 1.9.0 (2.4.1 pins 1.9.1), whose
  `tar ^7.5.22` resolved to 7.5.24: 22 advisories, all fixed only in tar 8. `skills`
  1.11.0 moved to `tar ^8.1.5`. openspec's `zod ^4.4.3` resolved to 4.6.5
  ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6).
- `@nestjs/cli` pins `minimatch` 11.0.9
  ([GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w), low, fixed in 11.0.10).
- Jest: `semver` 7.8.5 (`ts-jest ^7.8.5`) and 6.3.1 (`@babel/core ^6.3.1`)
  ([GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6), fixed in 7.8.6 and 6.3.2);
  `glob` 10.5.0 and 13.0.6 and `minimatch` 9.0.9 and 10.2.6 through
  `babel-plugin-istanbul`'s `test-exclude` 7.0.2, `jest-config`, `jest-runtime` and
  `@jest/reporters`.

`pnpm-workspace.yaml` now overrides `minimatch@11` to `^11.0.10` (resolves to 11.0.19)
and `skills@1` to `^1.11.0` (tar 8.1.10), and the lockfile takes zod 4.6.7 and
semver 7.8.6 and 6.3.2 within their existing ranges. The full audit then reports 5 moderate findings, all in
Jest: glob [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4),
[GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) and
[GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g), and minimatch
[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) and
[GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4). The latest
Jest 30.5.2 packages still require `glob ^13`, `babel-plugin-istanbul` 8.0.0 still
requires `test-exclude ^7` (`glob ^10`, which brings `minimatch` 9), and even
`test-exclude` 8.0.0 requires `glob ^13` and `minimatch ^10`, so the fixes need major
versions under Jest; they stay visible here and are not overridden. Jest only matches the repository's own test paths.

OpenSpec 2.4.0 with `skills` 1.11.0 ran `openspec init --tools claude,codex --scope
project`, `openspec update --force` and `openspec validate --all` in a scratch
project without errors. openspec imports `getSupportedAgents`, `installSkills`,
`removeSkills` and, on the interactive `init` path only, `detectAgents`; 1.11.0 still
exports all four, and `detectAgents` returns the same `{ agents }` shape. Drop the
`skills` override once an openspec release depends on `skills` 1.11 or later, and the
`minimatch@11` override once `@nestjs/cli` depends on minimatch 11.0.10 or later.

## Node 26.15.1 backend image and the acceptance proxy — 2026-12-20

Dependabot's backend Node bump (#471, `node:26.14.0-alpine3.24` → `node:26.15.1-alpine3.24`,
after the 26.15.0 security release) made the critical probe shards fail intermittently:
a provider sync got `provider_error` in a different probe almost every run, starting with
#471's own PR run [50600162055](https://github.com/PavelArs/capital-tracker/actions/runs/50600162055).
The cause is a security fix in Node 26.15.0, CVE-2026-144283 "tls,http,http2: stop dispatching
on destroyed sockets" ([0ddf7b0b15](https://github.com/nodejs/node/commit/0ddf7b0b15)), the
26.15.0 commit that added the check to `lib/internal/http/client.js`. A request
now fails with "socket hang up" when the socket handed to it already holds unread bytes. Axios'
own CONNECT tunnel (https-proxy-agent 5) hands over a TLS socket whose handshake is already under
way, so on a busy event loop the fixture's TLS reply can arrive first. In a diagnostic CI run the
fixture logged `read ECONNRESET` and the client `socket hang up` at the same millisecond. The
check also applies to new sockets, and Node's main branch still has it, so going back to
26.14.0 would only drop the security release.

Production calls providers directly, without a proxy, so it is not affected. Acceptance now sets
`NODE_USE_ENV_PROXY=1`, so Node opens the tunnel, and the agents provider clients create take
Node's proxy settings (`nodeProxy` in `backend/src/wallet-addresses/provider-client.ts`). The
transport probe's PROXY-BUSY-LOOP blocks the event loop for 40 ms after each TLS connect: on Node
26.15.1 it failed with `ECONNRESET socket hang up` before the change and passes after it, and it
passes on 26.12.1 either way. A CONNECT the fixture refuses now fails as a proxy tunnel error
(`ERR_PROXY_TUNNEL`) instead of reaching the client as an HTTP 501; no probe relies on that.

## Axios 1.22.0 patch-group update — 2026-12-20

Dependabot's npm minor-and-patch group (#473) moved backend and frontend to exact
**Axios 1.22.0**. Main CI run
[50600340412](https://github.com/PavelArs/capital-tracker/actions/runs/50600340412) then
failed the `probes-1` shard on `'1.22.0' !== '1.21.1'`: the release-image provider probe
(`tests/e2e/provider-proxy.cjs`) still asserted the old version. It now asserts 1.22.0, and
`node tests/transport/axios-http-characterization.cjs 1.22.0` passed 5/5 backend adapter
checks.

## cross-spawn and Alpine base packages — 2026-12-02

Main CI run [46910926258](https://github.com/PavelArs/capital-tracker/actions/runs/46910926258)
failed the Image Security Scan, and Dependabot PR CI run
[46910974449](https://github.com/PavelArs/capital-tracker/actions/runs/46910974449)
failed `pnpm audit:production` on critical
[GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)
(cross-spawn `>=7.0.0 <7.1.0`, path `backend>argon2>cross-env>cross-spawn`, lockfile 7.0.6).

- `pnpm-workspace.yaml` overrides `cross-spawn@7` to `^7.1.2`, which also lifts the
  exact 7.0.6 pin of the development-only `@fission-ai/openspec`. The lockfile now
  holds only cross-spawn 7.1.2 (same dependencies as 7.0.6). `pnpm audit:production`
  reports no known vulnerabilities.
- Trivy 0.74.0 with the 2026-12-02 database finds, beside cross-spawn, HIGH findings
  in both Alpine 3.24.4 bases (`node:26.13.1-alpine3.24` and `nginx:1.31.10-alpine-slim`;
  the newer `node:26.14.0-alpine3.24` too): busybox, busybox-binsh and ssl_client
  1.37.0-r31 (CVE-2026-140044, fixed in 1.37.0-r32) and libcrypto3/libssl3 3.5.9
  (CVE-2026-107494, fixed in 3.5.10-r0; CVE-2026-124709, fixed in 3.5.9-r2). Both
  release stages now `apk add` floors of busybox 1.37.0-r32 and OpenSSL 3.5.10-r0, so
  a build fails if the mirror lacks them.
- The same change carries Dependabot's npm minor-and-patch group (#461: 25 of its 26
  updates, among them Axios 1.21.0 to **1.21.1**, NestJS 12.4.0 to 12.6.3 and openspec
  2.0.0 to 2.2.0, which still pins cross-spawn 7.0.6). Biome stays at 2.6.6: 2.6.9
  reports 15 new frontend `noDescendingSpecificity` warnings, and lint must not warn
  more than main. The release-image provider probe
  (`tests/e2e/provider-proxy.cjs`) now asserts Axios 1.21.1; it had failed #461's
  `probes-1` shard on `'1.21.1' !== '1.21.0'`, and
  `node tests/transport/axios-http-characterization.cjs 1.21.1` passed 5/5 backend
  adapter checks.
- The full `pnpm audit` still shows development-only findings (zod via openspec, and
  tar via openspec 2.2.0's new `skills` dependency; minimatch, glob and terser via Jest
  and the Nest CLI). They are outside the
  production gate and are left to the Dependabot updates.

## Axios 1.21.0 patch-group update — 2026-11-02

The Dependabot minor-and-patch group moves backend and frontend to exact
**Axios 1.21.0**. The release-image provider probe (`tests/e2e/provider-proxy.cjs`)
now asserts 1.21.0, and `node tests/transport/axios-http-characterization.cjs 1.21.0`
passed 5/5 backend adapter checks. The 2026-10-01 record below is kept as history.

## Axios release remediation — 2026-10-01

Backend and frontend now pin exact **Axios 1.20.0**. The targeted lock diff changes
only the two Axios importer entries, Axios package/snapshot and its retained-range
`follow-redirects` resolution from 1.16.0 to **1.16.1**. The synthetic release-image
provider probe asserts 1.20.0. No advisory suppression or override changes were added.
Official [Axios metadata](https://registry.npmjs.org/axios/1.20.0) and
[follow-redirects metadata](https://registry.npmjs.org/follow-redirects/1.16.1)
match the committed integrity values; Axios retains `follow-redirects: ^1.16.0`.

Actual hosted [audit run 36857990125](https://github.com/PavelArs/capital-tracker/actions/runs/36857990125)
failed with **7 high and 6 moderate production findings**; all displayed high
advisories were Axios and reported `>=1.20.0` as the patched range. This is the
security RED, not an artificially failing functional characterization.

Root's actual post-update `pnpm audit --prod --json` exited **1** with **0 high,
0 critical, 1 moderate, 0 low, 0 info** across **332 production dependencies**.
Required `pnpm audit:production` exited **0**, still displaying the moderate finding.
Evidence: `/private/tmp/capital-axios-audit-after-root.json`,
`/private/tmp/capital-axios-audit-gate-root.log`,
`/private/tmp/capital-mvp-ci5-audit-job.log`.
Lock SHA-256: `37276bfd9014162a5c77824cf125c99d3ac7550a733fde2fc99d2b49a3da679b`.

The remaining package finding is [Multer GHSA-3pph-fpjx-jg34](https://github.com/expressjs/multer/security/advisories/GHSA-3pph-fpjx-jg34),
moderate, `>=2.2.0 <2.4.0`, fixed in 2.4.0. The existing parent-scoped 2.3.0
override remains visible and unchanged. Bounded application review found one
`FileInterceptor('file', { limits, preservePath: false })` in
`backend/src/accounting/csv-upload.interceptor.ts`; no `dest`, custom storage,
`diskStorage` or global Multer configuration is supplied. Multer therefore uses
its default memory storage, and the handler consumes the uploaded buffer. The
advisory describes orphaned **diskStorage** writes; that path was not found in this
review. This is application triage, not removal of the package vulnerability.
Follow-up owner: release dependency maintainer. Re-review/upgrade deadline:
**2026-10-08**, and before adopting any disk-backed upload configuration; recheck
all production paths and the CSV bounds/abort behavior when upgrading.

Frozen installation on Node **22.23.2** / pnpm **10.33.0** exited 0. Scoped retained
characterization passed before and after: **64 backend tests / 3 suites**, and
**39 frontend tests / 3 files**. Both lint, strict TypeScript and build checks
passed (existing 77 backend / 27 frontend lint warnings and Vite chunk-size warning).
The real synthetic loopback HTTP fixture passed **5/5 backend adapter checks**:
text response, redirect refusal, 429 Retry-After, response-size refusal and timeout
without automatic retry. Frontend package VERSION is asserted; this fixture does
not exercise the browser adapter. Pre-upgrade HTTP fixture was unrun after sandbox
`listen EPERM`; post-upgrade authorized loopback execution passed. The durable
fixture now lives at `tests/transport/axios-http-characterization.cjs`; run
`node tests/transport/axios-http-characterization.cjs 1.20.0` from the repository
root. Its byte-identical move and historical executed path are recorded in verification.

Independent review, rebuilt-image/provider TLS, selected real HTTPS/password/MFA/
CSRF/browser/PostgreSQL acceptance and hosted current-source CI remain **pending**.
Docker is unavailable under the current owner constraint and was not invoked.
This source/dependency checkpoint is not release completion or security readiness.
See [change verification](../openspec/changes/remediate-axios-release-advisories/verification.md).

## Manual MVP Router resolution — 2026-09-27

Exact `react-router-dom@7.18.4` and its pinned `react-router@7.18.4` resolve
both previously documented Router findings. The actual predecessor registry audit
still reported two moderate findings; the post-update `pnpm audit --prod --json`
exited **0**, with **0 info, low, moderate, high or critical findings** across
**332 production dependencies**. Required `pnpm audit:production` also exited
**0**, reporting no known vulnerabilities. No advisory suppression was added.

The [official upgrade guide](https://raw.githubusercontent.com/remix-run/react-router/react-router@7.18.4/docs/upgrading/v6.md)
and exact registry metadata require Node >=20 and React/React DOM >=18; the retained
Node 22 and React 18.3.1 meet those requirements. The exact
[7.18.4 release](https://github.com/remix-run/react-router/releases/tag/react-router@7.18.4)
exceeds the 7.18.0 fix floor of both historical findings and the 7.18.2 floor of
[GHSA-qwww-vcr4-c8h2](https://github.com/remix-run/react-router/security/advisories/GHSA-qwww-vcr4-c8h2).
The latter advisory is currently classified moderate upstream; the older review
below recorded it as high.

Frozen isolated installation, backend/frontend builds, all **121 frontend tests
in 22 files**, and **32 focused runtime/scheduler/display-FX provider tests in
3 suites** passed. Existing assets splat navigation uses absolute destinations;
the obsolete v6-only MemoryRouter future option was removed from the login test
without changing assertions. The existing Vite chunk-size warning remains.
**Real HTTPS navigation/login/MFA/logout and supported manual-provider independence
release acceptance now pass. Focused VCH responsive acceptance also passed 1/1 in
15.9s on FE image `FE28faa7ab8a7d695c1f4859d95669a340d7e7f2a6da8889f55d0471ddaa76f86`
with unchanged BE image
`BE049c5e91b667e737aeee06823d28931e290a29671e1693f84998228f528f4400`. Eighteen
previously passing browser journeys used FE `FEbd407fdd…`; do not combine these
split results into a 19/19 single-image claim. The application dependency graph
audit reported zero findings, but Trivy found inherited image findings (BE 5
critical/55 high; FE 2 critical/35 high). Runtime owns the minimal-base remediation
and final image scans. Current hosted CI and production security readiness remain
pending; the dependency audit does not establish those gates.

Audited lockfile SHA-256:
`7db95986acc2a8c4fbef9bf9be34c7296b51fe2aa821bcc215db5d8e36f289ba`.
Local evidence: `/private/tmp/capital-mvp-runtime-audit-before-live.json`,
`/private/tmp/capital-mvp-runtime-audit-after.json`,
`/private/tmp/capital-mvp-runtime-audit-gate.log`,
`/private/tmp/capital-mvp-router-metadata-live.json`,
`/private/tmp/capital-mvp-runtime-frozen.log`,
`/private/tmp/capital-mvp-runtime-build2.log`,
`/private/tmp/capital-mvp-router-build2.log`,
`/private/tmp/capital-mvp-router-unit.log`, and
`/private/tmp/capital-mvp-runtime-isolated-green.log`.
Initial sandbox DNS failures were not counted as passing registry verification;
the recorded passing audits used the live registry.

Historical scoped recheck,2026-09-26, independent review followup: required
`pnpm audit:production` exited0; two moderate Router findings remain, with no
high/critical findings. Evidence `/private/tmp/capital-reviews-production-audit.log`.
No dependency/lock changes; the existing findings and release deadline below remain.

Reviewed **2026-09-22** for `patch-production-dependency-advisories`.
Scope: pnpm production dependencies. Development tools, operating-system/image
packages, application exploitability and production deployment require separate
verification.

Rechecked on **2026-09-23** during `record-usd-fifo-trades`: frozen install and the
required high/critical audit both exited **0**. The full registry JSON report exited
**1** and still lists the two moderate Router advisories below, with **0 high,
0 critical, 2 moderate, 0 low** across **329** production dependencies. Current
lockfile SHA-256 is
`13e4fbf1d1effcf66367ef7829885eb53b339cb9f52ab43854ca2e4ba77c4e73`.
Local evidence: `/private/tmp/capital-usd-frozen-live.log`,
`/private/tmp/capital-usd-audit-live.log`, `/private/tmp/capital-usd-audit-current.json`.
Initial sandbox registry/cache failures were not counted as passing verification;
the successful runs used the actual registry and existing pnpm cache.

## Baseline and current verification status

The actual pre-change `pnpm audit --prod --json` registry response reported
**25 high, 0 critical, 38 moderate and 3 low** advisory records across 324
production dependencies. The command exited **1**. These counts describe advisory
records, not proven exploitable application flaws.

Post-resolution results on **2026-09-22**, with the report and lockfile checked:

- Frozen installation completed with exit **0**.
- Full `pnpm audit --prod --json`: **0 high, 0 critical, 2 moderate, 0 low**
  across **329** production dependencies; exit **1** because the two Router
  findings below remain. Local evidence: `/private/tmp/capital-dependency-audit-after.json`.
- Required `pnpm audit:production`: exit **0** at the high/critical threshold;
  its output still reports both moderate findings. Local evidence:
  `/private/tmp/capital-dependency-command-green.log`.
- Audited lockfile SHA-256:
  `788c2f1fa098842758ab89a004ec8c45ef36712584f0b39eb94d83a814a96b9e`.

`pnpm verify:baseline` passed: 424 backend tests in 18 suites, 81 frontend tests
in 10 files, both lint/build commands and strict OpenSpec validation. Existing
77 backend/29 frontend lint warnings remain. The first rebuilt-image run passed 54/55 browser cases; the retained BTC case
exposed an external-fixture incompatibility with Axios HTTPS CONNECT (501).
The fixture now terminates allowlisted TLS locally with normal certificate checks;
independent transport acceptance and the final full image run passed (exit 0).
All 55 HTTPS Chromium cases, real PostgreSQL migration/CLI/session/MFA checks,
artifact isolation, stack cleanup and Nginx preservation passed without retries.
See the [archived verification record](../openspec/changes/archive/2026-09-22-patch-production-dependency-advisories/verification.md)
for actual RED/GREEN evidence and image identities.
The passed severity threshold is not a zero-vulnerability audit or a production
security-readiness claim.

Use Node 26.12.1 and pnpm 12.10.1:

```sh
pnpm install --frozen-lockfile
pnpm audit:production
pnpm audit --prod --json
```

`audit:production` runs `pnpm audit --prod --audit-level high`; CI requires its
`dependency-audit` job. This threshold permits lower-severity findings, which must
remain visible and reviewed. Registry errors must fail the check. Do not suppress
advisories or treat an unavailable registry as a clean result.

## Selected compatible updates

| Package | Selected version | Relevant change |
| --- | --- | --- |
| Backend Nest common/core/platform-express; testing aligned | 11.1.18 | Common pins file-type 21.3.4; core/platform pin path-to-regexp 8.4.2. [Release](https://github.com/nestjs/nest/releases/tag/v11.1.18), [common metadata](https://registry.npmjs.org/@nestjs/common/11.1.18). |
| Nest config | 4.0.4 | Pins Lodash 4.18.1. Internal dotenv also moves to 17.4.1; verify configuration and CLI behavior. [Release](https://github.com/nestjs/config/releases/tag/4.0.4). |
| Nest Swagger | 11.2.7 | Fixes Lodash/path-to-regexp pins; YAML needs the override below. Existing decorators remain; there is no HTTP Swagger interface. [Metadata](https://registry.npmjs.org/@nestjs/swagger/11.2.7). |
| TypeORM | 0.3.31 | Fixes reported 0.3 advisories and raises UUID to `^11.1.1`. Write criteria become stricter; retain actual PostgreSQL migration, transaction and owner-scope tests. [Release](https://github.com/typeorm/typeorm/releases/tag/0.3.31). |
| Axios, backend and frontend | 1.18.0 | Meets all baseline Axios advisory floors. Recheck provider proxy behavior, cookies/CSRF, error handling and absence of automatic write retries. [Release](https://github.com/axios/axios/releases/tag/v1.18.0). |
| React Router DOM | 6.30.6 | Preserves major 6; pins react-router 6.30.6 and @remix-run/router 1.23.4. The full audit confirms the two moderate findings below. [Metadata](https://registry.npmjs.org/react-router-dom/6.30.6). |

React/React DOM remain 18.3.1; the Vite major remains 7. This change does not require
a React, Router, Nest or TypeORM major migration.

## 2026-10-24: body-parser and multer advisories

`pnpm audit:production` failed on two new high advisories in the backend HTTP stack:
body-parser `<2.4.0` ([GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828),
via `@nestjs/platform-express > express`) and multer `<2.5.0`
([GHSA-q7qp-rjg7-q26m](https://github.com/advisories/GHSA-q7qp-rjg7-q26m), via
`@nestjs/platform-express`). Express's `^2.2.1` range takes body-parser **2.4.0** (with qs
**6.16.1**) through `pnpm update -r -P --depth 99 body-parser`. Nest 12.1.3, and also the
latest 12.2.0, pins multer exactly at 2.4.0, so one parent-scoped override in
`pnpm-workspace.yaml` supplies the fixed release in the same major:

```yaml
overrides:
  '@nestjs/platform-express@12.1.3>multer': 2.5.0
```

Remove it when an adopted Nest release supplies multer 2.5.0 or later. The three moderate
findings below are unchanged.

**2026-10-27 update:** Nest 12.3.2 pins multer 2.5.0, so the override was removed with that
adoption. `pnpm audit --prod --audit-level high` reports no known vulnerabilities.

Two exact parent-scoped overrides are necessary because upstream pins older
children:

```json
{
  "@nestjs/platform-express@11.1.18>multer": "2.3.0",
  "@nestjs/swagger@11.2.7>js-yaml": "4.3.2"
}
```

Both preserve the child major. See the [Multer security release](https://github.com/expressjs/multer/releases/tag/v2.3.0),
[YAML release](https://github.com/nodeca/js-yaml/releases/tag/4.3.2) and
[pnpm override syntax](https://pnpm.io/10.x/settings#overrides). Remove each override
when an adopted parent naturally supplies a fixed version.

The checked production graph resolves form-data **4.0.6**, follow-redirects
**1.16.0**, UUID **11.1.1**, brace-expansion **2.1.7**, qs **6.16.0**, body-parser
**2.3.0** and path-to-regexp **8.4.2**, including Express's independent router
branch. Both Axios importers resolve **1.18.0**. The file-type/inflate update
removes the affected fflate production path.

Only the two overrides above were needed. Normal compatible resolution supplied
path-to-regexp; this targeted update refreshed retained transitive ranges:

```sh
pnpm update --recursive --prod --depth Infinity form-data brace-expansion qs body-parser
```

For future updates, inspect every production path rather than only the audit's
representative path. A parent update can retain an older nested resolution.
The selective resolution also refreshed shared development graph entries, including
Babel 7.29.7 and brace-expansion major 1/5 branches within their parent ranges;
this does not establish a clean development-dependency audit.

## Historical Router findings — resolved 2026-09-27

The findings below were open in the earlier Router 6 review and carried a
2026-10-06 deadline. The 2026-09-27 exact-version Router 7.18.4 migration and
full production registry audit above resolved both; the resulting audit reported
zero findings. This historical review remains for rationale and migration context,
not as a current release blocker. No advisory ignore entry was added.

- [GHSA-337j-9hxr-rhxg](https://github.com/remix-run/react-router/security/advisories/GHSA-337j-9hxr-rhxg),
  moderate: SSR error hydration. The maintainer excludes Declarative Mode. This
  frontend uses BrowserRouter and a client `createRoot` mount, so the reviewed
  application does not use the described SSR path; the package finding remains.
- [GHSA-wrjc-x8rr-h8h6](https://github.com/remix-run/react-router/security/advisories/GHSA-wrjc-x8rr-h8h6),
  moderate: unexpected external navigation from untrusted paths. The app uses
  Link/useNavigate; inspected destinations are fixed internal routes or fixed tab
  entries. No untrusted target was found in that bounded review. This does not
  justify suppressing the advisory or assuming future navigation is safe.

The migration selected 7.18.4 rather than the 7.18.0 fix floor because 7.18.0 has
the additional high
[GHSA-qwww-vcr4-c8h2](https://github.com/remix-run/react-router/security/advisories/GHSA-qwww-c8h2),
fixed in 7.18.2. The actual upgrade tested `assets/*`, tab navigation,
unknown-route redirects and login/MFA/logout. Keep re-auditing on future updates.

## CSV parser addition — 2026-09-23

The verified CSV slice adds exact backend `csv-parse@7.0.2`, with no transitive
runtime dependencies or new override. The maintained parser's actual UTF-8,
quoting, physical-line and size boundaries have independent tests; dependency
selection alone is not validation. See the [parser decision](../openspec/changes/archive/2026-09-23-import-usd-trades-csv/parser-decision.md).

The frozen install and `pnpm audit:production` completed successfully after this
addition: zero high/critical findings and the same two moderate Router findings
above. No advisory suppression or paid scanning service was added. Commands and
logs are recorded in the [CSV verification record](../openspec/changes/archive/2026-09-23-import-usd-trades-csv/verification.md); image/static/dynamic
scans and the Router follow-up remain separate release requirements.

## XIRR runtime dependency — 2026-09-23

`preview-conventional-xirr` declares backend `decimal.js@10.6.0` directly in
production dependencies. It previously existed only in the frontend development
graph through jsdom. No existing resolution or override changes: the lockfile
adds only the backend importer entry. Frozen installation and the required
`pnpm audit:production` both exited **0**. The actual full `pnpm audit --prod --json`
report exited **1**: **0 high, 0 critical, 2 moderate, 0 low** across **331**
production dependencies. The same two Router findings above remain unsuppressed.

Audited lockfile SHA-256:
`6a6ee2c908a07c1a362e5a0dafdfd49f920e5090dbec2c701c6f8d8e005d883d`.
Local evidence: `/private/tmp/capital-xirr-frozen.log`,
`/private/tmp/capital-xirr-audit.log`, `/private/tmp/capital-xirr-audit-current.json`.
An initial offline dependency-add attempt failed because registry metadata was
not cached; the subsequent exact-version registry install succeeded. That failed
attempt is not counted as verification. Image scanning and production approval
remain separate release requirements.

## Asset swaps frontend checkpoint — 2026-09-24

`pnpm audit:production` exited0 with2moderate findings and no high/critical findings.
No dependency or lockfile edits were made. The previously documented lower-severity
findings remain visible and were not suppressed. Evidence:
`/private/tmp/capital-swaps-production-audit.log`; current lock SHA256
`6a6ee2c908a07c1a362e5a0dafdfd49f920e5090dbec2c701c6f8d8e005d883d`.
This dependency gate is not full application/image security or release verification.

## Application shell checkpoint — 2026-09-26

No dependency or lock changes. `pnpm audit:production` initially failed on sandbox
DNS resolution (ENOTFOUND); the authorized network-enabled retry exited 0 with 2 moderate
findings and no high/critical findings. Existing findings above remain unsuppressed.
Logs `/private/tmp/capital-shell-production-audit.log` and `...-audit2.log`. Lock SHA256
remains `6a6ee2c908a07c1a362e5a0dafdfd49f920e5090dbec2c701c6f8d8e005d883d`.
This is a dependency gate, not complete application/image security verification.

## Account directory checkpoint — 2026-09-26

`pnpm audit:production` exited0 with two moderate findings and no high/critical findings;
`/private/tmp/capital-directory-production-audit.log`. No dependencies or lock changed;
the previously documented findings remain unsuppressed. This is not complete release
or application/image security verification.

## Compact journal context checkpoint — 2026-09-26

No dependency or lock changes. `pnpm audit:production` exited0 with the same two
moderate findings and no high/critical findings; `/private/tmp/capital-context-production-audit.log`.
Findings remain unsuppressed. This scoped dependency gate is not release verification.
The subsequent trade-workbench gate also exited0 with the same two moderate findings
and unchanged lockfile: `/private/tmp/capital-workbench-audit.log`.
The acquisition-entry gate also exited0 with the same two moderate findings and
unchanged lockfile: `/private/tmp/capital-entry-audit.log`.
The CSV-workbench gate also exited0 with the same two moderate findings and unchanged
lockfile: `/private/tmp/capital-csv-workbench-audit.log`.

The transfer-workbench gate also exited0 with the same two moderate findings and
unchanged lockfile: `/private/tmp/capital-transfer-workbench-audit.log`.
The external-flow-workbench gate on2026-09-27 also exited0 with the same two moderate
findings and unchanged lockfile: `/private/tmp/capital-flow-workbench-audit.log`.
The period-review-workbench gate also exited0 with the same two moderate findings
and unchanged lockfile: `/private/tmp/capital-period-workbench-audit.log`.
The manual-price-workbench gate also exited0 with the same two moderate findings
and unchanged lockfile: `/private/tmp/capital-price-workbench-audit.log`.
The settings-workbench gate also exited0 with the same two moderate findings
and unchanged lockfile: `/private/tmp/capital-settings-workbench-audit.log`.
The acquisition-focus gate also exited0 with the same two moderate findings
and unchanged lockfile: `/private/tmp/capital-acquisition-focus-audit.log`.
The account-analytics gate also exited0 with the same two moderate findings
and unchanged lockfile: `/private/tmp/capital-analytics-workbench-audit.log`.
