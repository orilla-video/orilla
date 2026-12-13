# Local troubleshooting

The Linux verification environment uses rootless Podman 5.8.9, Docker Compose 2.40.3 and a local user socket. With the standalone Compose v2 executable available as `docker-compose`, start your local Podman user socket and set `export ORILLA_ENGINE=podman` for every command. The launcher uses `$XDG_RUNTIME_DIR/podman/podman.sock`. The Docker path uses the default local context. Docker Engine and macOS need separate verification.

Run `./orilla help` offline or `./orilla doctor` to check the engine. After installation doctor checks initialization, PostgreSQL, object storage, API, dashboard gateway and both workers. Allow time for image downloads, migrations and worker health checks.

| Symptom | What to check |
| --- | --- |
| Port unavailable | Free the configured ports and retry. Choose different ports only before creating an installation. Never remove generated keys to change ports. |
| Upload blocked | Open the printed 127.0.0.1 origin exactly. Check the second port and browser CORS errors. Keep the signed hostname and scheme unchanged. |
| Init exited | Exit 0 is expected. For failures review local logs and check disk space, database availability and configuration ownership before retrying. |
| Stuck processing | Inspect worker health, free disk and queue activity. Keep at least 1 GiB free on scratch, with more for long videos. The launcher checks 1024 free inodes on filesystems with finite inode tables. On Btrfs reporting no inode table it retains the byte limit. |
| Missing or unsafe configuration | Use the original directory and user. Require mode 0700 for private directories and 0600 for configuration. Recover missing files from a matching backup. Never paste secrets into issues. |
| Operation already running | Wait for it to finish. After an interrupted process verify no launcher, backup or migration is active before removing an empty stale lock with `rmdir .local/orilla.lock`. |
| Login fails | The initial password file stays unchanged after a password change. Password recovery needs configured SMTP. Restarting never resets accounts. |
| Signed links fail after a proxy change | Preserve query strings, origin, byte ranges and cache headers. Test revoked links and private GET and HEAD responses, including 206. Disable shared caching for private media. |
| Update fails | Keep the volumes and configuration. Fix the cause and retry the reviewed source, or [rehearse recovery](recovery.md) in a new directory. |

Treat all local logs as private. Capture service names, versions, exit codes and sanitized steps for bug reports.
