# Manual + CSV MVP release

**Release checkpoint (2026-09-30):** isolated manual/auth acceptance passed 19/19,
PostgreSQL18 encrypted backup/restore and the actual four-image security scans passed.
Hosted CI run 36687877047 failed the auth fixture's stale schema 16 expectation against
schema 22. The auth-fixture correction is integrated at `9ea156a`; its scoped check recorded 14 PASS scenarios, and the
hosted retry is pending. These results do not supply a successful main-push candidate.
Host bootstrap, restricted dispatcher installation and production deployment have not
run. Bootstrap/deploy await the exact successful current-main CI run and its promoted,
owner-reviewed receipt.

Supported first release: manually entered accounts/operations, CSV import and rollback,
manual USD prices and existing accounting previews. Automatic network synchronization
and AI remain deferred. Background collection and optional display FX are disabled.
This is not completion of the full target brief.

## Verified target facts and unresolved access

Read-only inspection on 2026-09-27 verified `agm`, SSH port2211, and trusted ED25519
fingerprint `SHA256:KsIoiJpnYR1x29u2mdomeqq4PYAOem22YaJAKjL62KU`.
`capital.pavelars.ru` resolves to that host and has a valid Let's Encrypt certificate.
Its inactive Nginx configuration currently serves static HTTP; HTTPS `/health` returns404.
No Capital Tracker containers, named/project application volumes or networks were found.
The preserved `/opt/capital-tracker/.env` is root-owned0600. The owner has since
confirmed it is an unused old template; actual read-only inventory found zero application
resources. Together these resolve the first-install history. The original `.env` remains
preserved and the helper's earlier refusal remains recorded; no successful helper result
is claimed. Port3000
belongs to another service; the dedicated application uses loopback3100/3101 only.
The existing `pavelars` login lacks passwordless sudo. `deploy` rejects the same SSH key.
The existing GitHub deployment key successfully completed read-only Actions run36313627415:
project directory writable, Docker access present, existing `.env` unreadable, no
noninteractive sudo and no enabled capital vhost. Docker access remains host-root
equivalent; this is an explicit operational limitation, not least-privilege proof.
A dedicated restricted SSH identity with a root-owned fixed release dispatcher can
reduce this capability without changing the stack or removing shared deploy rights.
Do not expose an arbitrary shell/script/upload through that dispatcher.

### Restricted release dispatcher (MVP-007)

Retired from Actions (owner decisions 2026-11-19 and 2026-11-23, `docs/pull-release-agent.md`
step 3). The deploy job no longer opens SSH and holds no server credential: every approved
release goes to the pull agent, and the manual modes are `release` and `promote`. The
installed dispatcher stays until its code is removed. Root can still run it on the server for
the rare modes it served, with the same JSON request on standard input. For example, the
read-only inventory:

```sh
jq -cn --arg commit "$(git -C /root/capital-tracker rev-parse HEAD)" --arg runId 1 \
  '{version: 1, operation: "inventory", commit: $commit, runId: $runId}' \
  | /usr/local/libexec/capital-tracker/manual-mvp-dispatcher
```

`preflight` and `deploy` take the commit and CI run of a receipt installed with `approve`,
as below; that is how a promoted `fresh` receipt reaches a new server until the next step.

**Owner cleanup in GitHub, once the first release after this change has succeeded.** No
workflow reads these any more. Delete them wherever they are set, in the repository or in
the `production` environment:

- the secrets `DEPLOY_DISPATCH_SSH_KEY`, `DEPLOY_HOST` and `DEPLOY_KNOWN_HOSTS`;
- the old `DEPLOY_SSH_KEY` and `DEPLOY_USER`, if they are still there: any workflow of the
  repository can read a repository secret, and that key is root-equivalent on the server;
- the variables `DEPLOY_SSH_PORT`, `DEPLOY_DISPATCH_USER`, `DEPLOY_PULL` and
  `MVP_PREFLIGHT_COMMIT`.

Deleting a secret changes nothing on the server: leave the shared deploy account and the
keys other services use as they are.

On the server, the `capital-release` account, `/etc/sudoers.d/capital-release` and
`/var/lib/capital-release` stay until the dispatcher's code is removed: the installer's
`update`, the only way to refresh the local dispatcher, refuses without them. Once the
GitHub secret is deleted, Actions holds no key for that account. The change that removes
the dispatcher gives the commands to remove the account. Keep
`/etc/capital-tracker/docker-config` in any case: the agent pulls images with it.

The rest of this section describes the dispatcher as it was built, when Actions reached
the server over SSH only as the Capital-only `capital-release` principal, which is not in
the docker group, instead of the shared Docker-capable key. Its root-owned `authorized_keys` entry is
`restrict,command="sudo -n /usr/local/libexec/capital-tracker/manual-mvp-dispatcher"`,
and `/etc/sudoers.d/capital-release` allows exactly that dispatcher with no arguments.
Shared deployment rights of other hosted services are unchanged.

The dispatcher reads one JSON request of at most 4096 bytes:
`{"version":1,"operation":"inventory|preflight|deploy","commit":"<40 hex>","runId":"<digits>"}`.
Unknown or duplicate fields, trailing data and command-line arguments are refused.
`inventory` runs the installed read-only inventory. `preflight`/`deploy` require the
owner-approved receipt `/etc/capital-tracker/release-receipts/<commit>-<runId>.json`;
image digests and installation mode come only from it. Before starting the runner it
checks that the installed runner, inventory, normalizer, Compose and pin files match the
receipt SHA256 values. PostgreSQL is the
owner-approved promoted derived-image digest; its official base digest and Dockerfile
hash are separately reviewed source pins, not the final image identity. The dispatcher
also checks that application images are `ghcr.io/pavelars/capital-tracker-{backend,frontend}` digests.
The receipt, installed files, their ancestors and the entire `/var/lib/capital-tracker` managed tree
(including `.env.release`, `.backup-key`, `releases/` and `backups/`) must be
root-owned, free of symlinks and not group/world writable. The only exceptions are the
bootstrap-created `.mfa-key` and `operator/` subtree, which may belong to the container
user uid1000; they remain symlink-free and not group/world writable. Host uid1000 can
therefore read the MFA key; that is an existing bootstrap property, not added here. The runner starts with a
constructed environment and `DOCKER_CONFIG=/etc/capital-tracker/docker-config`, never
root's general registry login; that directory must not contain `cli-plugins`. The clean
PATH holds only system directories. Docker Engine (the `docker-ce` packages) installs the
Compose plugin in its root-owned system plugin directory, so the dedicated configuration
names no `cliPluginsExtraDirs`. The dispatcher refuses any extra plugin directory, and the
installer removes the entry that older Snap installations wrote. No global Docker override is installed.
A deploy moves its receipt to `release-receipts/used/` before the runner starts, so
each approval authorizes exactly one deploy attempt; a retry needs a new `approve`.
Inventory now runs as root: it reports the fixed managed runtime and Docker view,
including legacy setting names only if that managed directory contains `.env` (never
values). Direct unmanaged inventory/runner use retains the `/opt/capital-tracker` default.

Approved release (`deploy-on-approval`, default after 2026-10-04): every successful
`CI` run for a push to main starts `Deploy Manual MVP` in `release` mode. The job
waits for the `production` environment; the owner presses "Review deployments" →
"Approve and deploy" in GitHub. The approved job validates the exact CI run and main
commit, promotes the tested images, writes the receipt and hands it to the server's pull
agent, then waits for the agent's result (`docs/pull-release-agent.md`). No root step is
needed per release: the agent runs the runner, Compose file and other server files of the
approved commit. Keep a required reviewer on `production`: without it the release runs
without a click. Manual dispatch offers the same `release` mode for an `existing`
installation; `promote` alone publishes the images and receipt, for example a `fresh`
receipt for a new server. A green CI run whose commit is no longer the main head (for
example one that finished after a newer push) skips its deploy run, so only the current
head asks for approval (`skip-obsolete-deploy-runs`).

The agent does not update itself: when a release changes `scripts/deploy-agent.py` or
`deploy/agent/`, run `scripts/deploy-agent-install.sh update` as root from that commit.
The installed dispatcher's copies of the server files are only for local use (above);
after a change to them, refresh them with `scripts/manual-mvp-dispatcher-install.sh update`
before using it.

Cache service removal (owner decision, 2026-10-28): no backend code read or wrote the
Redis cache, so Compose, the pins, the receipt, the runner, the resume helper and the
dispatcher no longer name it, and the backend no longer waits for it at startup. The
first release after this change needs `update` as above, because the installed runner,
Compose, pins, resume helper and dispatcher all differ from the reviewed receipt, and the
updated dispatcher refuses receipts that still carry the retired `redis` field. The
release neither stops nor removes the old `capital_tracker_redis` container or its
`redis_data` volume: Compose reports the container as an orphan. Keep
`capital_tracker_redis` running until the first release without it has succeeded,
because a failed release rolls back to the previous backend, which still connects to it.
After that, stopping the container and deleting the volume are the owner's decisions;
the volume holds no application data. The `REDIS_IMAGE` line in the server's `.env.release` is no longer read.

Interrupted first activation (production run 37001810387, 2026-10-02): migrations,
owner and MFA succeeded, the frontend health check failed and both applications were
stopped without activation metadata. Such a server is completed once with a
`resume-activation` receipt: promote it, approve it with the installer and send the local
dispatcher its preflight and deploy (the steps below); the agent releases only `existing`.
It requires `operator/recovery.json`,
a provisioned owner and no `docker-compose.yml`, `.env.images` or
`.release-managed-env`; it backs up, rehearses restore, migrates, starts the pair and
activates without provisioning the owner again. Later releases use `existing`.
On 2026-10-04 preflight refused `resume-activation` because the activation metadata was
already present on the server; the first approved release ran as `existing`
(`v2026.10.04-3bdceea`). Releases use `existing`; the resume mode remains only for a
server in that interrupted state.

Release versions (`tag-release-versions`): every candidate-bound run names the version
`v<YYYY.MM.DD>-<short SHA>` from the commit date in UTC (for example
`v2026.10.04-74604d9`). Promotion pushes each image to GHCR under that tag as well as
the commit SHA, before preflight. After a successful `release`, a separate job with only
`contents: write` creates the Git tag of the same name on the commit, so the newest `v…`
tag under GitHub → Tags is the release running on the server; failed releases create
none, and neither does a deploy through the local dispatcher. The server still pins digests: the digests in the runtime
`.env.images` match the GHCR version tag of that release.

Owner-installed receipts (version 1) still work for manual `preflight`/`deploy`:


1. After successful main-push CI for the exact current main commit, run `mode=promote`
   on main with that `ci_run_id` and `installation=fresh` for the first installation.
   It publishes the identical tested images and uploads `manual-mvp-release-receipt`.
   The receipt records the CI run id, not the separate promotion workflow run id.
2. Review that receipt and complete fresh bootstrap and dispatcher installation below.
3. As root, run `scripts/manual-mvp-dispatcher-install.sh approve RECEIPT` from the
   clean root-owned Git checkout of exactly that commit. It validates and installs one
   private copy and warns when installed server files differ; re-run `install` first
   for changed server files. Keep `.git`: a source archive alone cannot satisfy the
   bootstrap/approval checkout identity checks.
4. As root on the server, send the installed dispatcher the `inventory`, then the
   `preflight` and `deploy` requests on standard input, with that commit and the CI run
   id as `runId` (the example in "Restricted release dispatcher" above). Check that main is
   still at that commit: unlike the deploy job, this local path does not refuse an
   obsolete candidate. Preflight preserves approval; deploy consumes it before starting.

After fresh bootstrap, run the one-time operator setup as root from the reviewed
Git checkout of the release commit:

```sh
scripts/manual-mvp-dispatcher-install.sh install /path/to/capital-release.pub
# Registry read access for private GHCR packages (read:packages token only):
install -d -o root -g root -m 0700 /etc/capital-tracker/docker-config
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
DOCKER_CONFIG=/etc/capital-tracker/docker-config docker login ghcr.io -u OWNER
# Inspect any refused runtime paths before proceeding; never repair through symlinks.
```

Private GHCR pull access remains an operator prerequisite: provision a protected
personal access token (classic) with only `read:packages` and access to the three Capital image packages, log in
interactively through the dedicated root Docker configuration, and never put it in
a receipt, workflow request, shell argument or log. The data-only dispatcher cannot
install credentials; it does not inherit an old CD token or root’s general login.
Verify package access privately before deployment. This source change does not claim
that the server already has that access. GitHub’s [Container registry authentication
documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)
requires a classic token and the account’s package read permission for private pulls;
no repository/write/delete scope is requested here.

Re-run `install` whenever a release changes a server file listed in the receipt;
otherwise the dispatcher refuses the mismatch. The install step reports existing
`AllowUsers`/`AllowGroups` rules and any runtime path that the dispatcher will refuse.
In GitHub, keep environment `production` with a required reviewer and a main-only
deployment branch: its approval is what the agent releases. It holds no secret. `install`
still creates the `capital-release` SSH principal, which nothing uses since the deploy
job stopped opening SSH; remove it with the owner cleanup above. `/opt/capital-tracker`
was writable by the shared deploy user on 2026-09-27; it must become root-owned before
preflight/deploy.

Evidence: `pnpm test:security` (Python request/receipt/file/runtime/entry-point cases)
and ENG-002 gates. Actions released through the dispatcher until the agent took over on
2026-11-22 (`docs/pull-release-agent.md`).

## Pipeline and trusted promotion

Keep old upstream automatic CD disabled until replacement is reviewed. Publish through
an explicit GitHub remote, preserving the local repository's existing origin.
The deploy workflow holds no secret and reaches no server: the server agent pulls the
approved release (`docs/pull-release-agent.md`). It runs only on main. Production
promotion requires a successful main-push CI run, not a pull-request CI result.

Since 2026-10-05 real acceptance and the image scans run on pull requests; a push to
main builds the images, confirms that the pull request merged as that commit passed the
full suite on its final head (`Merged Pull Request CI`) and exports the candidate. The
main images come from the same pinned Dockerfiles and lockfile as the tested ones but
are a new build of the merged commit. CI exports the release images, their image IDs and
commit/run schema-v3 manifest. The official PostgreSQL 18.6 Alpine3.24 digest
(`postgres.baseRegistryDigest`) is in
`deploy/manual-mvp-infrastructure-pins.json`, separate from the candidate manifest. Since
2026-10-24 (owner decision) CI pulls the official PostgreSQL digest and
tags it `capital-tracker-postgres:acceptance`; it no longer builds `deploy/postgres.Dockerfile`
(gosu replaced by su-exec) or checks a build revision label, and the image scan covers the
backend and frontend images only. The pin's `registryDigest`, Dockerfile hash and
`originRevision` remain the reviewed identity of the interrupted first release's derived
image, which the dispatcher and the resume helper still check. A release promotes the tested
PostgreSQL image, so new receipts and fresh installations carry the official image; an existing
installation keeps the PostgreSQL container it runs, since a release never changes
infrastructure images. `resume-fresh` is retired: it would release that derived image, which CI
no longer tests, so the promotion step refuses it. CI saves the main build in one candidate archive. Manual deploy selects a successful main-push CI run for the exact
current main commit, requires its build, merged pull request check and aggregate to have succeeded, validates the manifest,
loads and verifies the image IDs, and publishes those same outputs to existing GHCR.
No deployment rebuild or mutable latest promotion is used. Private server receipts record
registry digests, schema ledgers, backup path and verified health. Pinned Trivy v0.74.0 scans the tested pull request images for vulnerabilities and secrets;
unresolved high/critical findings block the pull request. Complete finding identifiers and lower
severities remain in sanitized reports; raw secret matches/image environment details are
removed before upload. Fresh bootstrap checks PostgreSQL’s actual promoted GHCR digest against a root-reviewed
fresh receipt; its official base digest is only a source input. Existing releases compare
the PostgreSQL reference preserved in the server's `.env.release` to the running PostgreSQL
image ID before downtime. The fresh receipt's PostgreSQL digest does not authorize replacing
existing infrastructure. Fresh releases require the promoted/reviewed digest references. The isolated four-image scans and PostgreSQL18 backup/restore now
passed; successful hosted main CI and the real server release's backup/restore remain
separate required evidence.

## Fresh server setup

A privileged operator uses a clean root-owned Git checkout, including `.git`, of the
exact promoted receipt commit and runs:

```sh
scripts/manual-mvp-server-bootstrap.sh root POSTGRES_DIGEST /root/capital-release/COMMIT-RUN.json
```

Fresh bootstrap uses only `/var/lib/capital-tracker`. It rejects unsafe ancestors or a
populated target before setup writes; the preserved old `/opt/capital-tracker/.env` and
`.gitignore` are not moved, changed or required by the generated fresh runtime. The existing
daemon and unrelated applications remain intact. Actual public bind and Compose lookup
probes must pass separately before deployment; source checks alone do not prove host
compatibility.

The bootstrap account argument is explicitly `root`: it owns the runtime directory,
`.env.release`, `.backup-key` and owner-password file. Only `.mfa-key` and `operator/`
belong to container uid1000. `capital-release` is the distinct restricted SSH principal,
not the bootstrap/runtime owner. `POSTGRES_DIGEST` must be the receipt's promoted
`ghcr.io/pavelars/capital-tracker-postgres@sha256:…` reference, never the official base
pin.

The script refuses existing application data, occupied3100/3101/3102,
and existing release secret files. It creates independent random MFA and backup keys,
strong owner-password input and a private `.env.release`. It preserves existing `.env`,
the inactive capital vhost, apex and other services. It tests Nginx before reloading;
failed configuration retains secrets for inspection and restores the prior target edge.
First promote the successful exact candidate with `installation=fresh`. Privately
review its receipt and place it under `/root/capital-release/` with root ownership,
mode0600 and root-owned, non-writable, non-symlink ancestors. This is reviewed bootstrap
metadata, not the final single-use deployment approval. The digest argument must
match this strict receipt: PostgreSQL uses `ghcr.io/pavelars/capital-tracker-postgres@sha256:…`.
Receipt identity and every reviewed
server source hash must match before bootstrap changes any server file. Fresh PostgreSQL18 mounts `/var/lib/postgresql`,
including its version-specific PGDATA directory. Existing PostgreSQL16 retains
`/var/lib/postgresql/data`; a major or mount mismatch refuses the release before downtime.
No in-place major upgrade of owner data or the PostgreSQL16 preview is authorized.
The owner login name is privately configured `OWNER_EMAIL` in `.env.release`; the default
is `owner@capital.pavelars.ru`, which is only the application login identifier.

After bootstrap, install the root-owned dispatcher/server files, then approve the
same receipt through the installer’s `approve` operation. As root, send the installed
dispatcher the inventory and preflight requests, then the deploy request, with the same
commit and CI run (step 4 above). This order avoids requiring the runtime directory before
bootstrap; bootstrap metadata alone does not authorize a dispatcher deployment.
Fresh mode proves absence again; unexplained volumes prevent installation. It creates
only its dedicated database/cache, observes the actual host-to-container socket peer using
a loopback-only temporary probe, then sets exact proxy trust. It backs up the fresh DB,
verifies isolated restoration, runs explicit migrations, and provisions/ confirms MFA
through the real production CLIs. Password, enrollment URI and recovery codes remain
only in protected server files. A failed fresh install preserves its created DB and stops
applications; do not reset/remove it to force another fresh attempt.

### Move from Snap Docker

Earlier installations kept the runtime in `/var/snap/docker/common/capital-tracker`,
because the Snap Docker daemon can bind only a few host folders. Docker Engine has no such
limit. The tooling now uses only `/var/lib/capital-tracker` and refuses the Snap Compose
plugin directory.

These steps move only the host folder. Docker Engine keeps its volumes in its own data root
(`/var/lib/docker`), so the daemon move must first copy every Snap volume into Docker Engine,
including the database volume. Do not start these steps until Docker Engine runs
`capital_tracker_db` on that copied volume with the owner data, and a scheduled backup on
Docker Engine passed. If the volume is missing or empty, stop and restore it first, as the
manual restore in "Existing deployment and recovery" describes.

To move an existing installation, do these steps as root on the server before you remove the Snap:

1. Stop the agent timer: `systemctl stop capital-tracker-deploy-agent.timer`. A pass that
   started earlier keeps running, so wait until
   `systemctl is-active capital-tracker-deploy-agent.service capital-tracker-backup.service`
   shows `inactive` for both services.
2. Copy the tree with its owners and modes: `cp -a /var/snap/docker/common/capital-tracker /var/lib/capital-tracker`.
3. In `/var/lib/capital-tracker/.env.release`, change the `MFA_KEY_FILE` path to `/var/lib/capital-tracker/.mfa-key`.
4. Remove `cliPluginsExtraDirs` from `/etc/capital-tracker/docker-config/config.json`.
5. Install the dispatcher, the agent and the backup units from the new commit.
6. Recreate the running containers from the new folder with the restart command in "Operator access and restart".
7. Start the timer again, and make sure that a backup and a preflight pass.

Keep the old folder until a deploy from the new folder passes. Removing the Snap deletes it.

## Existing deployment and recovery

Existing mode requires the current application containers, ledger and exact volume
identity. Pending destructive historical migrations stop before owner-data mutation.
The server lock protects deployment concurrency. A maintenance stop prevents owner
application writes during encrypted backup, isolated restore/fingerprint and migration.
The PostgreSQL service and durable volume are never brought down/replaced. Background
collection stays disabled. Do not permit another DB writer during that maintenance window.

Backups use `pg_dump -Fc` piped directly into OpenSSL AES256-CBC with PBKDF2/200000
iterations; no plaintext dump is persisted. A SHA256 checksum records encrypted bytes.
Decryption streams into a network-disconnected PostgreSQL container with tmpfs storage;
normalized logical schema/data dumps must match before migration. PostgreSQL re-parses a
`varchar` column `IN (...)` CHECK into a different but equivalent text, so each such
constraint needs an exact reviewed pair in `scripts/normalize-release-snapshot.awk`; the
`migrations` acceptance check (REL-RESTORE-001) fails when a migration adds one without it.
The normalizer also emits each table's COPY rows in byte order, unchanged: a restored
table need not keep the source's physical row order. Release 37503705425 stopped at this
comparison on `portfolio_snapshots`, whose restored rows matched exactly but in another order.
Production release 37301907294 stopped at this comparison, before migrating, on
`owner_settings_mainCurrency_check` (migration 26). The encryption key
is separate from the backup directory and independently generated from the MFA key.
Copy both keys into access-controlled encrypted operator storage through a trusted
channel; losing the MFA key breaks factor decryption, losing the backup key prevents DB
recovery. Do not upload keys, enrollment, recovery codes or real dumps as CI artifacts.

Every attempt keeps distinct UTC/PID receipt and prior selection snapshots under its
commit directory. Generated fresh installations persist a managed-environment marker so
later upgrades never read the preserved unknown original `.env`.

On a failed existing upgrade, both prior images and preserved Compose configuration
return only if the migration ledger is unchanged, followed by readiness/privacy checks.
Otherwise applications stop and owner data remains preserved for operator recovery.
Image rollback never reverses migrations. There is no automatic old-DB restoration.

For manual restore, first preserve current DB/new writes, verify the selected encrypted
backup checksum, and restore into a NEW isolated PostgreSQL instance using the same
major version. Compare schema/data and confirm the intended data-loss boundary before
any separately authorized switch. Never pipe recovery into the active owner database.
Between releases, `scripts/scheduled-backup.sh` writes a daily encrypted dump with the same
recipe and key to `$root/backups/scheduled-<UTC time>.dump.enc` (plus `.sha256`), so the restore
steps above apply unchanged. It prunes only its own scheduled dumps (older than 30 days, always
keeping the newest seven) and exports `ct_backup_last_success_timestamp_seconds` for the
`CapitalTrackerBackupStale` alert. Releases do not install it: installing its systemd timer from
`deploy/backup/` is a one-time owner step as root on the production host (`deploy/backup/README.md`).
The backup holds the release lock while it dumps, and a release does not wait for that lock: a
release that starts during the daily backup (03:30 server time plus up to 30 minutes, until the
dump finishes) fails at once with `Another release holds the server lock` and changes nothing.
Re-run it after the backup finishes.
Keep backup generations; the release scripts never prune volumes or backups. After a verified deploy the
script removes application images (`capital-tracker-{backend,frontend}`) older than the three newest
pairs: the running one, the one it replaced and the one the previous successful release replaced
(recorded in that release's `previous-images`). It runs without `-f`, so Docker refuses any image a
container still uses. Infrastructure and other projects' images are never touched; a failure here does not
fail the release. Older pairs are not kept: restoring one means pulling it again by digest.

## Runtime database role

The backend and the CLIs that run in its container (owner and MFA) can connect as a role that
only reads and writes application rows, instead of the migration role (Codex Security #16).
`DB_USERNAME`, the PostgreSQL bootstrap role that backups also use, then reaches only `migrate.js`,
through the release's `migrate` Compose service. A compromised backend can no longer change the
schema, truncate tables, read the migration ledger or create roles, schemas or databases.

Until the owner creates the role, the backend keeps the migration role as before. Each release
says which role it uses: `Runtime database role: the migration role (DB_APP_USERNAME not set)` or
`Runtime database role: DB_APP_USERNAME (data access only)`. No release output names the role.

**Owner step, once, on an activated installation.** As root, from a clean checkout of `main`:

```sh
cd /root/capital-tracker && git fetch origin && git checkout --detach origin/main
bash scripts/db-app-role-install.sh
```

It creates `capital_app`: a login role with no superuser, createdb, createrole, replication or
bypassrls attribute, and no inherited membership. In the same transaction it grants the role the
data access `migrate.js` grants (below) on the current tables, so any backend start from then on
works as it, including a release's recovery of the previous pair. It appends `DB_APP_USERNAME` and
a generated `DB_APP_PASSWORD` to the private runtime file. The default file is
`/var/lib/capital-tracker/.env.release`; set `RELEASE_ROOT` or `RELEASE_RUNTIME_FILE`
for another one. It prints no password and changes nothing when it refuses:
- before the installation is activated (no `docker-compose.yml` in the release directory);
- while a release or the daily backup holds the server lock;
- when the runtime file already names a runtime role;
- when the role already exists, or the roles cannot be inspected;
- when every role may create objects in schema `public`. This is the default only on clusters
  first created before PostgreSQL 15. Remove it first, as root:

  ```sh
  docker exec -i capital_tracker_db sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  SQL
  ```

Then approve the next release as usual.

**What every release does with it.**
- Read-only preflight, before anything stops, refuses:
  - `DB_APP_USERNAME` without `DB_APP_PASSWORD`, or the reverse;
  - a `DB_APP_USERNAME` that is not a plain lower-case name, or equals `DB_USERNAME`;
  - a role that does not exist or cannot log in;
  - a role with an administrative attribute;
  - a role that is a member of another role, owns database objects, may create schemas, or may
    create objects in schema `public` (also through `PUBLIC`).
- `migrate.js` checks the role again before migrating. After migrating, it grants:
  - `USAGE` on schema `public`;
  - `SELECT`, `INSERT`, `UPDATE` and `DELETE` on every table except the `migrations` ledger;
  - `USAGE` and `SELECT` on sequences.

  It revokes everything else the role holds there. Every release applies this again, so tables
  from new migrations are covered.
- The backend then starts as the runtime role. If it fails its checks, the usual recovery
  applies: with the ledger unchanged, the previous pair returns with its previous Compose
  configuration. Where that configuration already maps `DB_APP_USERNAME`, the pair runs as the
  runtime role, with the data access it already holds on the unchanged schema.

A fresh or resumed installation refuses `DB_APP_USERNAME` until it is activated.

**To go back.** Remove the two `DB_APP_` lines from the runtime file; the next release starts the
backend as the migration role again. After that release, remove the role with separate commands,
as root:

```sh
docker exec -i capital_tracker_db sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
DROP OWNED BY capital_app;
DROP ROLE capital_app;
SQL
```

Acceptance runs both backends as such a role (`tests/e2e/postgres-app-role.sql`, granted by the
`migrate` step), so every browser journey proves that data access is enough. The `artifacts` check
asserts the role's exact privileges.

## Operator access and restart

Retrieve `.owner-password.json`, `operator/enrollment.json` and `operator/recovery.json`
through a trusted encrypted channel into private owner storage; enroll the URI in the
owner authenticator and retain recovery codes offline. These files are never printed by
Actions. Verify password + TOTP login and a read-only manual screen against the deployed
HTTPS origin; routine production smoke uses no reusable factors.

Restart the installed existing project with its recorded project name and every private
environment file, including `.env.images`:

```sh
cd /var/lib/capital-tracker
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
DOCKER_CONFIG=/etc/capital-tracker/docker-config \
docker compose -p capital-tracker --env-file .env.release --env-file .env.images up -d --no-deps --wait backend frontend
```

For older installations also include their original `.env` before `.env.release`, and use
the observed project name, never a guessed volume project. Runtime credentials remain
private. Hosted CI, privileged setup, owner login and actual deployment must be recorded
as completed evidence before calling this release delivered.

## Historical isolated evidence (2026-09-27)

Actual PostgreSQL16.10 rehearsal migrated schema 22 and seeded independent exact decimal,
JSON and bytea rows. Encrypted custom backup, disconnected tmpfs restore, direct source
schema/data comparison, unchanged source and real failed-dump propagation passed.
Initial attempts failed exact SQL equality because PostgreSQL reparses three CHECK
expressions into equivalent deparser forms. `normalize-release-snapshot.awk` maps only
those three exact reviewed complete lines; altered bounds/operands, all other DDL and
all COPY rows remain fingerprint-visible. It protects COPY/dollar-quoted contents and
never strips constraints. Evidence: `/private/tmp/capital-mvp-backup-rehearsal{,2,3}.log`.
This is synthetic restoration evidence; the real server backup still executes in release.

Actual Trivy0.74.0 scan of BE049c5e91 and FE28faa7ab found5critical/55high and2critical/35high
respectively, with no secret findings. The gate correctly blocks both artifacts. Backend
language findings belong to inherited global npm tooling, while OpenSSL/musl/zlib and
frontend image OS packages also need fixes. No finding is suppressed. Full sanitized
reports are `/private/tmp/capital-{backend,frontend}-image-security.json`. These historical
images were blocked; the later remediated four-image scans passed as recorded in the
current checkpoint. Dependency audit0 does not override image findings.
The scanner release tarball checksum was verified against the official release checksum.

The independently tested read-only `manual-mvp-data-assessment.sh` reports only flags,
makes no database connection or filesystem change and refuses unparsed configuration,
possible database references or unexpected stored data. Its earlier refusal is preserved
as historical evidence, not rewritten as a pass. Actual zero-resource inventory plus
the owner's explicit confirmation that the old `.env` is an unused template resolve the
first-install history; no repeat successful helper assessment is required for that
resolved state. New unknown references, unexplained resources/data or changed host state
at setup inspection stop setup for reassessment and review. Preserve the original `.env`
and never paste its values. Off-host key/backup custody remains an operator action;
server-local copies alone are insufficient.
