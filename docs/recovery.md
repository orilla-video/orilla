# Local backup and recovery

Use this procedure only with a standalone installation created by `./orilla`.
It assumes a single local engine, the standard named volumes, no other
writers and a trusted operator. Plan a maintenance window. Let uploads,
encodes and outgoing deliveries finish first. The dashboard and playback
will be unavailable during the cold copy and restart.

## Back up a running installation

Reserve enough space for both volumes and a second installation. Use
private, encrypted storage outside the checkout. Choose two **new**
absolute paths with existing parent directories. In this example the two
paths share a parent for a local drill only. Keep the key material in a
separate protected location for actual retention.

```sh
./orilla doctor
./orilla backup "$HOME/orilla-snapshot-data" "$HOME/orilla-snapshot-keys"
./orilla doctor
```

The command requires a healthy source, checks its mounts, stops ingress
and application writers, then shuts down PostgreSQL and SeaweedFS. It
refuses active volumes and checks PostgreSQL's clean shutdown state.
It archives database files, object contents and storage metadata with
numeric ownership, without mounting the host backup directory in a
container. Worker scratch and the container engine itself are excluded.
The source containers are restarted by ID even on normal copy errors or
handled interruptions. Confirm service health after every attempt. A
power loss or engine failure can interrupt that cleanup. Recover the
engine and run `./orilla start` from the original checkout if needed.

The data directory contains two unencrypted tar files and `versions`
with image IDs, source revision if supplied at build time and UTC time.
Keep the matching source checkout, lockfile and images. The separate
keys directory contains generated configuration, signing and storage
credentials, bootstrap material and a final SHA-256 manifest covering
both directories. Database files can contain private user data and
secrets too. Protect both sets. Preserve ownership and permissions
(0700 directories, 0600 files). Do not commit, log or attach them to
issues. A missing final manifest means the pair is incomplete. Checksums
detect mismatches but do not authenticate untrusted archives.

## Rehearse recovery in a fresh copy

Use the same Core source, engine, image versions and architecture.
Choose two unused loopback ports and start from a new, private copy with
no installation state. Do not copy the original `.local` directory.

```sh
cd "/path/to/fresh Orilla checkout"
ORILLA_PORT=28080 ORILLA_S3_PORT=28338 ./orilla restore "$HOME/orilla-snapshot-data" "$HOME/orilla-snapshot-keys"
./orilla doctor
```

Recovery verifies both directories before creating a new project.
The database image must match. It extracts only into empty, stopped
project volumes. It restores credentials and environment identities
while using the new project's name and loopback origins. The temporary
stack keeps the database, storage, API and workers on an internal Compose
network to limit outbound delivery. Only the Nginx gateway also joins a
second bridge to publish the dashboard and storage ports on loopback.
Use synthetic data for rehearsals. Background workers can still
process pending work in the clone. Never expose both copies publicly.
A partial extraction leaves a `restore-pending` marker that blocks reuse.
Keep failed state private for diagnosis and retry in another fresh
checkout. Leave the original installation intact.

Log in at `http://127.0.0.1:28080` with the account password valid at
snapshot time. The bootstrap file does not reflect later password
changes. Compare users, roles, environment and video IDs, quotas,
private access and revocations. Play an existing video, verify that
time advances and compare a segment hash against the source. Run
`./orilla stop` in the rehearsal copy when finished. The developer
command `pnpm verify:standalone` uses disposable fixtures for these checks.

## Update or recover an earlier schema

First retain the current source and a verified backup pair. Keep the
installation path, engine, volumes and private state unchanged. Replace
the source with the reviewed update and run `./orilla up`. Initialization
applies migrations before new application services start. Check
`./orilla doctor`, login, quota settings, permissions, existing links
and playback. If a migration fails, preserve the failed state. Rehearse
the pre-update pair using its original source in a fresh copy. Do not
point older binaries at a newer schema. Any production cutover needs a
separate plan for pending work, changes since backup and public origins.

A local drill provides no production recovery time, retention, offsite
backup or availability guarantee.
