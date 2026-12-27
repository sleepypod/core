# Deployment Guide

sleepypod-core runs on the Pod, a Yocto-based embedded Linux device (aarch64). The pod has no package manager, no C compiler, no `git`, and only 2GB RAM. WAN access is blocked by iptables — only LAN and NTP traffic are allowed.

This guide covers how code gets from development to the pod.

## Architecture

```mermaid
flowchart TB
    subgraph dev["Developer Machine"]
        repo["Local Git Repo"]
        build_local["pnpm build<br/>(local)"]
    end

    subgraph ci["GitHub Actions"]
        build_ci["pnpm build<br/>(CI)"]
        release["GitHub Release<br/>sleepypod-core.tar.gz<br/>(source + .next)"]
    end

    subgraph pod["Pod (LAN only)"]
        spupdate["sp-update"]
        install["install script"]
        iptables["iptables"]
        service["sleepypod.service<br/>:3000"]
    end

    subgraph trigger["Trigger Sources"]
        mac["Local CLI<br/>scripts/deploy"]
        web["Web UI"]
        ios["iOS App"]
    end

    repo --> build_local
    repo -->|"push / tag"| build_ci
    build_ci --> release

    mac -->|"1. build locally<br/>2. archive over SSH"| spupdate
    web -->|"tRPC"| spupdate
    ios -->|"tRPC"| spupdate

    spupdate -->|"open"| iptables
    iptables -.->|"curl"| release
    spupdate -->|"close"| iptables
    spupdate --> install

    install -->|"pnpm install --prod<br/>start service"| service
```

## Three Deployment Paths

### Path 1: Local Deploy (macOS / Linux)

From a clone on your computer, build and transfer to an **already-installed** Pod:

```bash
./scripts/deploy 192.168.1.50              # current checkout, including local edits
./scripts/deploy 192.168.1.50 fix/my-fix   # branch fetched from this clone's origin
SSH_PORT=8822 ./scripts/deploy pod.local
```

Use the Node.js major in `.node-version` and the pnpm version pinned in
`package.json`. The script installs locked dependencies, builds locally, and
checks the bundle before uploading. Build workers use in-memory databases to
avoid modifying local data or contending over SQLite files. An optional branch builds in a temporary
Git worktree; your current branch and edits are preserved.

It uploads a complete archive before invoking `sp-update --archive` on the Pod.
Git metadata, `.env*`, databases, caches, and local `node_modules` are excluded.
The standalone server and its compiled configuration are retained; native
modules resolve from the production dependencies installed on the Pod.
The updater preserves the Pod's `.env`, backs up the installed code/database,
installs production dependencies for the Pod's architecture, and restarts the
service. Build-time public environment variables can still be embedded in the
Next.js output; build with the intended deployment configuration.

**Requirements:** root SSH key access (default port 8822), an existing SleepyPod
installation, and WAN access on the Pod for production/native dependencies.
The updater temporarily opens/restores a blocked WAN using the existing
firewall helpers. No GitHub release is required. For first installation, use
`scripts/install` instead.

### Validating a fork's PR

From an up-to-date `sleepypod/core` clone, explicitly select the fork and branch:

```bash
./scripts/deploy --repo Kovbo/core POD_IP fix/pod3-frozen-heartbeat
# Equivalent repository selection via the updater's existing environment variable:
SLEEPYPOD_GITHUB_REPO=Kovbo/core ./scripts/deploy POD_IP fix/pod3-frozen-heartbeat
```

The fork branch is fetched into a temporary worktree; `origin`, the current
branch, and local edits stay unchanged. `--repo` takes precedence over the
environment variable, and either repository selector requires a branch. With
no selector, branch deployments use your clone's `origin` (which can itself be
a fork). With neither a selector nor a branch, the current checkout is built.

This works even if the fork's branch predates the new CLI: the local clone's
updater is uploaded alongside the build. No fork release is required.
Alternatively, enable Actions in the fork and push the branch. Once its
Build & Package run passes, `sp-update` downloads that run's
`sleepypod-core` artifact through [nightly.link](https://nightly.link)
(artifacts are kept for 30 days).
Then run on the Pod:

```bash
sudo env SLEEPYPOD_GITHUB_REPO=OWNER/core sp-update fix/my-fix
```

A Git push alone does not upload a locally built `.next`; use the deployment
script or let CI build and publish the release.

### Path 2: CI Release (Production)

GitHub Actions builds on every push to `main` and on version tags. The build artifact is a tarball containing source + `.next` (pre-built). Tagged releases publish the tarball as a GitHub Release asset.

```yaml
# Triggered automatically:
# - Push to main: builds + uploads artifact
# - Tag v*: builds + creates GitHub Release with tarball
```

The pod downloads this pre-built tarball via `sp-update`, so it never needs to run `next build` (which requires more RAM than the pod has).

### Path 3: Remote Update (Web UI / iOS)

The pod self-updates by downloading from GitHub. Triggered via the `system.triggerUpdate` tRPC endpoint.

```bash
# From SSH on the pod:
sp-update              # latest release (pre-built)
sp-update feat/alarms  # Build & Package artifact for feat/alarms, via nightly.link
sp-update --archive /persistent/sleepypod-core.tar.gz  # uploaded pre-built archive

# From web UI or iOS app (tRPC):
# system.triggerUpdate({ branch: "main" })
# system.triggerUpdate({ branch: "feat/alarms" })
```

**How it works:**
1. Resolves `main`/`latest` to the latest stable release, `dev` to `dev-latest`, and other branches to `<slug>-latest`.
2. Downloads and validates the pre-built archive before replacing installed files.
3. Backs up the installed code and database, then installs the new code and production dependencies.
4. Restores the firewall and starts the service (database migrations run at startup).

There is no source-tarball fallback or on-Pod Next.js build. Missing releases,
API errors, failed downloads, and incomplete builds fail with actionable errors.
For a local archive, bundle validation happens before stopping the service.
When WAN is blocked, the service stops before opening the firewall to avoid
racing its firewall self-heal; preparation failures restart it with existing code.

`TMPDIR` defaults to `/persistent` for staging and rollback backups. It can be
overridden with an existing writable directory. The updater requires the
archive's pinned pnpm version and reports how to correct a mismatch.

**If the update fails:** the updater attempts to restore the firewall and,
after replacement has begun, the backed-up code and database. A failed update's
code backup remains at `$TMPDIR/sleepypod-rollback.*` for recovery. Dependency
changes in `node_modules` and module/systemd changes are not rolled back.

## Why Build Off-Device

The pod has 2GB RAM and no swap. Next.js 16 with Turbopack needs more memory than this for the build step. Instead of fighting that constraint, we build where resources are abundant (Mac or CI runner) and deploy only the runtime artifacts.

**Changing the code:** edit on your computer and deploy with
`./scripts/deploy POD_IP`. Do not run `pnpm build` or `next build` on the pod:
Next deletes the installed `.next` before compiling, the build runs out of
memory, and the service is left with no `.next/standalone/server.js` to start.
`next.config.mjs` refuses to build when `/etc/sleepypod/data-dir` exists
(override with `SP_ALLOW_POD_BUILD=1`). If it happens anyway, `sp-update`
reinstalls the latest release.

The `.next` output is platform-independent JavaScript — only `better-sqlite3` requires a platform-specific binary, which `prebuild-install` handles automatically on the pod.

## Design Decisions

### No git on the pod
The pod runs "Eight Layer" (Yocto kirkstone) — a minimal embedded Linux with no package manager. Instead of git, we use GitHub's tarball API and release assets. No commit history is needed on a deployment target.

### No rsync on the pod
The deploy script creates a tar archive locally and transfers it over SSH. The updater stages and validates it before replacing the installed application.

### prebuild-install for native modules
`better-sqlite3` ships with `prebuild-install`, which downloads precompiled binaries for `linux-arm64`. No C compiler needed on the pod.

### Node.js via binary tarball
Downloaded from `nodejs.org/dist/` for `linux-arm64`. No package manager required.

## Pod Environment

| Component | Status |
|---|---|
| OS | Eight Layer 4.0.2 (Yocto kirkstone) |
| Arch | aarch64 (ARM64) |
| Kernel | 5.15.42 |
| RAM | 2GB (no swap) |
| Package manager | None (dnf installed, no repos configured) |
| Node.js | Installed by sleepypod (binary tarball) |
| Python | 3.10.4 (built-in) |
| C compiler | Not available |
| git / rsync | Not available |
| curl / tar | Available |
| systemd | 250 |
| iptables | 1.8.7 |
| DAC socket | `/persistent/deviceinfo/dac.sock` (Pod 5) or `/deviceinfo/dac.sock` (Pod 3/4) — auto-detected from `frank.sh` |

## File Locations

| Path | Contents |
|---|---|
| `/home/dac/sleepypod-core` | App source + `node_modules` + `.next` build |
| `$DATA_DIR/sleepypod.db` | Config database — `$DATA_DIR` is chosen at install time (larger of `/` vs `/persistent` by total partition size) and persisted to `/etc/sleepypod/data-dir`. Default on Pod 4/5: `/persistent/sleepypod-data/sleepypod.db`; on Pod 3 + SD card: `/sleepypod-data/sleepypod.db`. |
| `$DATA_DIR/biometrics.db` | Biometrics database — same path resolution as above. |
| `/etc/sleepypod/data-dir` | Pointer file with the chosen `$DATA_DIR`. Read by `sp-update` / `sp-maintenance` / `sp-bundle-logs` / `sp-uninstall` / `scripts/pod/detect`. |
| `/home/dac/sleepypod-core/.env` | Environment config |
| `/opt/sleepypod/modules/` | Python biometrics modules |
| `/opt/sleepypod/python/` | `uv`-managed CPython (used when the firmware's `/usr/bin/python3` stdlib is incomplete — see `scripts/pod/capabilities`). |
| `/usr/local/bin/sp-*` | CLI shortcuts |

## CLI Shortcuts (on the pod)

```bash
sp-status              # systemctl status sleepypod.service
sp-restart             # restart the service
sp-logs                # tail service logs (journalctl -f)
sp-update [branch]     # self-update from GitHub (handles iptables)
```

## Accessing the Pod by Hostname

The API has no authentication, so the server rejects any `Host` header that isn't a pod address (HTTP 403). This stops DNS-rebinding pages. These work out of the box: IP addresses (`http://192.168.1.88:3000`), `localhost`, single-label names (`eight-pod`), and names ending in `.local`, `.lan`, `.home.arpa`, `.internal` or `.localhost`. To reach the pod through another name, such as a Tailscale MagicDNS name or a reverse proxy, list it in `SLEEPYPOD_ALLOWED_HOSTS`. Entries are comma-separated, and each is an exact host or `*.suffix`:

```bash
sudo mkdir -p /etc/systemd/system/sleepypod.service.d
printf '[Service]\nEnvironment="SLEEPYPOD_ALLOWED_HOSTS=pod.tail1234.ts.net,*.example.com"\n' \
  | sudo tee /etc/systemd/system/sleepypod.service.d/allowed-hosts.conf
sudo systemctl daemon-reload && sp-restart
```

## Network Security (Telemetry Blocking)

The pod runs two stock processes that continuously attempt to phone home:

| Process | Service | Target | Purpose |
|---|---|---|---|
| `frankenfirmware` | `frank.service` | `raw-api-upload.8slp.net:443` | Upload raw sensor data |
| `Eight.Capybara` | `capybara.service` | `wss://device-api-ws.8slp.net` | WebSocket device API hub |

We block these with **two independent layers**:

### Layer 1: iptables (primary)

The OUTPUT chain DROPs all non-LAN, non-NTP traffic. This is the same firewall that was on the pod before sleepypod — we preserve it.

NTP is allowed through so the clock stays right, but resolving a server's hostname needs DNS, which a blocked pod can't count on, so `install` and `sp-update` pin `systemd-timesyncd` to a short list of well-known servers by IP (Cloudflare, Google, NIST) in `/etc/systemd/timesyncd.conf.d/sleepypod.conf`. The pod's clock does not survive a reboot, so without a sync it resumes from the last one and schedules run late. To use your own server instead, add a drop-in that sorts after it (for example `zz-local.conf` with `NTP=192.168.1.1`).

### Layer 2: dnsmasq NXDOMAIN (defense-in-depth)

Where `dnsmasq` is installed (Pod 5), `dns-block` makes every name under `8slp.net` and `kinesis.us-east-1.amazonaws.com` nonexistent (NXDOMAIN). This prevents data exfiltration even when iptables are **temporarily opened** for `sp-update` or other maintenance. Its own `sleepypod-dns.service` runs `dnsmasq -k --conf-file=/etc/sleepypod/dnsmasq.conf` on `127.0.0.1:53`, with `address=/8slp.net/` and `address=/kinesis.us-east-1.amazonaws.com/` (no address, so dnsmasq answers NXDOMAIN for the zone and every subdomain), and forwards everything else to the DHCP upstream NetworkManager writes to `/run/NetworkManager/no-stub-resolv.conf` (dnsmasq re-reads it when it changes). NetworkManager's configuration is never changed and it is never restarted: its `dns=dnsmasq` mode needs a DBus-enabled dnsmasq, which the Pod 5 image doesn't ship, and a restart drops Wi-Fi.

Blocked names must never resolve to `0.0.0.0` or any other address. On Linux, connecting to `0.0.0.0` reaches the local host: stock `frank` resolved `raw-api-upload.8slp.net` to `0.0.0.0`, connected to port 1337 on the pod itself, got `EPIPE` and retried about every 3 ms, until the RAM-backed `/var/volatile/log/syslog` filled memory and the web UI died. Earlier releases wrote `0.0.0.0` entries to `/etc/hosts` (the `# BEGIN sleepypod-telemetry-block` block) and to the dnsmasq config. `/etc/hosts` can't express NXDOMAIN, so install, `sp-update` and the maintenance hook now remove that block (with a backup at `/etc/hosts.bak.sleepypod`), and `hosts-block` refuses to run. A pod updating from v3.5.0–v3.6.1 re-adds the block once from its installed tree before downloading; the new tree removes it later in the same update. The first `dns-block` after updating rewrites an old `0.0.0.0` dnsmasq config and restarts the unit.

- **Prerequisites.** The layer is skipped (no name blocking, exit 0) unless dnsmasq exists, `/run/NetworkManager/no-stub-resolv.conf` exists, `/etc/resolv.conf` is a symlink, and nothing else listens on port 53 (checked in `/proc/net`).
- **Switch.** `dns-block` first removes the old managed hosts block, because resolvers read `/etc/hosts` before DNS (and dnsmasq serves it too), so a `0.0.0.0` entry there would beat NXDOMAIN; if it can't (malformed markers), it fails and rolls back. It then starts the unit and checks through `127.0.0.1` that `github.com` resolves (dnsmasq answers and forwards) and `sleepypod-probe.8slp.net` gets no address (any address, `0.0.0.0` included, fails and rolls back). Only then does it repoint `/etc/resolv.conf` at `/etc/sleepypod/resolv.conf` (`nameserver 127.0.0.1`), recording the original target in `/etc/sleepypod/resolv.conf.orig-target`. It then checks again through the system resolver, which must also give `raw-api-upload.8slp.net` no address. The unit's start hook does the same check and puts the original resolver back if that name still resolves.
- **Rollback.** On any failure, it restores the original symlink first, then stops and disables the unit and removes its files. It waits up to 60 s for `github.com` to resolve and reports the result. `dns-unblock` does the same.
- **Watchdog.** The unit's hooks (`/etc/sleepypod/dns-resolv-hook`) keep `/etc/resolv.conf` on `127.0.0.1` only while dnsmasq answers there. `ExecStartPre` restores the original (which covers a power cut that skipped the stop hook). `ExecStartPost` repoints only after a successful probe, and otherwise fails the start. `ExecStopPost` restores the original whenever dnsmasq stops or crashes. `Restart=always` retries every 10 s.

Pods without dnsmasq have no name layer; iptables is their only block.

### Stock telemetry services

`vector` (ships the whole journal to Kinesis, buffering up to 256 MB at `/persistent/vector`) and `telegraf` are disabled and masked, and the vector buffer is cleared. `frankenfirmware`, `dac`, Capybara and `swupdate` are left alone.

Install and `sp-update` remove the old hosts block and apply the service masking on every run, whatever the iptables state, before opening WAN, then run `dns-block` right away so frank can't reach Eight Sleep while WAN is open (the standalone dnsmasq never touches NetworkManager, so swapping `/etc/resolv.conf` then is safe). They run `dns-block` again from the new code after every download has finished, just before re-blocking WAN and starting the service (a no-op when the config is unchanged). A DNS failure never aborts the install or update: `dns-block` rolls itself back. They never turn iptables blocking on: that stays the owner's choice in Settings → Network.

### Management

```bash
# iptables block (also removes an old /etc/hosts block)
sudo scripts/internet-control block

# Manage the name layer
sudo scripts/internet-control hosts-unblock  # remove the old 0.0.0.0 /etc/hosts block
sudo scripts/internet-control dns-block      # dnsmasq NXDOMAIN blackhole
sudo scripts/internet-control dns-unblock    # remove it

# Check iptables, the name layer (warns about a leftover hosts block), and vector/telegraf masking
sudo scripts/internet-control status
```

### Domains blocked

With dnsmasq, every `*.8slp.net` name and `kinesis.us-east-1.amazonaws.com` is NXDOMAIN, including:

- `raw-api-upload.8slp.net` — frank raw sensor data upload
- `device-api-ws.8slp.net` — Capybara WebSocket hub (configured in `/opt/eight/config/default.json`)
- `update-api.8slp.net` — stock OTA endpoint (`/etc/swupdate.cfg`)
- `device-api.8slp.net` — `/home/dac/app/config/default.json`
- `api.8slp.net`, `app-api.8slp.net`, `client-api.8slp.net` — preemptive
- `kinesis.us-east-1.amazonaws.com` — stock `vector` journal shipper

### Why not just stop frank/Capybara?

`frank` (frankenfirmware) also handles the sensor/frozen hardware communication — capSense, bed temperatures, pump control, piezo. Stopping it would break all biometrics. `Capybara` is only the cloud API client and could be disabled, but blocking its names is safer and doesn't risk breaking undiscovered local dependencies.

## Replacing free-sleep

`free-sleep.service` and `sleepypod.service` both bind to port 3000 — only one can run. free-sleep also persists drop-all iptables rules that reload on every boot and fight sleepypod's own firewall, so the installer **refuses to install by default** when it finds free-sleep's units, `/home/dac/free-sleep`, or `/persistent/free-sleep-data`, and prints the manual cleanup block. The user-facing walkthrough is [Migrating from free-sleep](https://sleepypod.github.io/core/migrating-from-free-sleep/).

Pass `--purge-free-sleep` to let the installer remove free-sleep and continue without a reboot:

```bash
curl -fsSL https://raw.githubusercontent.com/sleepypod/core/main/scripts/install -o /tmp/sleepypod-install
less /tmp/sleepypod-install
sudo bash /tmp/sleepypod-install --purge-free-sleep
```

`purge_free_sleep` in `scripts/install` removes exactly:

- `free-sleep`, `free-sleep-stream`, and `free-sleep-update` services (stopped, disabled, unit files deleted)
- `/etc/iptables/iptables.rules` and `/etc/iptables/ip6tables.rules`
- `/home/dac/free-sleep`
- `/persistent/free-sleep-data`
- `/etc/sudoers.d/dac`

It also flushes the running iptables and ip6tables rules; the install then reconfigures iptables itself. Without the flag, run the cleanup block the installer prints, reboot, and re-run the installer. free-sleep's `unblock_internet_access.sh` is not a substitute: it flushes runtime rules only and leaves the persisted files in place.

Run `sp-uninstall` if you want to revert (the script flushes iptables and removes sleepypod's units); the purge is not undone, so reinstall free-sleep from its own installer.


### Runtime filesystem reads and standalone tracing

Pod data (RAW captures, saved alarm state, HomeKit identity seeds, archive-push
configuration, procfs and storage-accounting paths) is read on the destination
pod. These dynamic filesystem reads use `turbopackIgnore` call annotations so
Next does not infer that the build machine's whole checkout belongs in the
standalone output. The annotations affect packaging only; existing validation,
file access and error handling still run on the pod.

The biometrics worker location probes are also excluded from automatic tracing:
`scripts/build/biometrics-worker.mjs` explicitly generates `worker.cjs`,
`coordinator.cjs` and `shadow-host.cjs` in the standalone bundle after Next builds.
Keep that packaging step and its dependency-graph checks when changing tracing.
Do not apply these annotations to shipped assets that need inclusion in a release.

## Optional recording controls

System → Storage → Data recording controls app diagnostic logs, the Health
status timeline and compressed RAW waveform archives independently. It does
not disable hardware safety checks, live sensing, biometric database records,
module lifecycle status, firmware/OS logs or hourly flash-write measurements.
Existing saved data remains subject to its normal retention policy.

- **Quiet** (default) emits core console and bundled Python warnings/errors.
  **Off** suppresses those application logs. Direct third-party stdout/stderr
  and firmware logs are outside this control. The installer configures the
  system journal in RAM, so suppressing these logs primarily saves processing
  and memory rather than further flash writes.
- **Debug for 15 minutes** temporarily permits all application log levels,
  then returns to the selected Quiet/Off setting. Expiry is an absolute
  timestamp, evaluated at each log call; it survives process restarts and
  needs no timer-driven persistent write. Existing RAM logs remain until
  journal rotation or reboot.
- Disabling **Health timeline** skips new `health_runs` samples (within one
  minute). Live diagnostic queries and the module `system_health` lifecycle
  records continue. Re-enabling starts fresh timeline runs.
- Disabling **Raw waveform archive** stops future gzip writes. A file already
  being compressed may finish. The linker releases pending RAM pins within
  one minute; the archiver still removes completed temporary files using its
  normal age threshold so firmware that retains RAW files cannot fill tmpfs.
  Firmware's current files and existing compressed archives are preserved.
  This applies to the legacy RAW/tmpfs archiver, not NATS-managed telemetry.

Preferences live in `recording-policy.json` beside `DATABASE_URL` (normally
`/persistent/sleepypod-data/`). The core writes the complete JSON atomically
only when a setting changes; Python readers cache it for at most one second.
The archiver resolves the same directory via `DATABASE_URL` or
`/etc/sleepypod/data-dir`. `SP_RECORDING_POLICY_FILE` overrides the path for
isolated tests. The file is shared with shell/Python services intentionally,
so no SQLite schema change or privileged service restart is needed to apply
preferences. Deploy the core, Python common module and archiver scripts
together using the normal updater.
