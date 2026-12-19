# sleepypod installation scripts

**Two simple scripts** for deploying sleepypod to Pod hardware.

## Prerequisites

- Pod 3 (no SD card), Pod 4, or Pod 5
- Root access via JTAG
- WiFi configured
- Software updates disabled

See main [installation guide](../docs/INSTALLATION.md) for hardware setup.

## Getting root on Pod 5

For the full illustrated procedure, start with **[Open your Pod and get root access](https://sleepypod.github.io/core/root-access/)**. It covers hardware, wiring, the slot-A check, every shell command, and installation directly from serial. The notes below are implementation background; they are not a substitute for that first-time walkthrough.

Initial root access on a Pod 5 is a JTAG bootstrap — there is no
software-only escalation. At a high level: tear down to the circuit board,
connect a TC2070-IDC + FTDI FT232RL to the JTAG header, open a 921600-baud
serial console, interrupt U-Boot at the `Hit any key to stop autoboot`
prompt, then:

```text
setenv bootargs "root=PARTLABEL=rootfs_a rootwait init=/bin/bash"
run bootcmd
# in the resulting single-user shell, mount /proc /sys /dev /run,
# then `mount -o remount,rw /` and set passwords:
passwd root
passwd rewt
sync
reboot -f
```

After reboot, login at the serial console as `root` with the password you
just set, disable `frankenfirmware` and `dac` via `systemctl disable --now` +
`systemctl mask`, then join wifi with `nmcli connection add type wifi …` so
the pod is reachable over LAN. The installer, `sp-update` and the
maintenance hook mask the stock updater and watchdog (`swupdate.socket`,
`swupdate.service`, `swupdate-progress.service`, `defibrillator.service`,
`eight-kernel.service`), telemetry (`vector`, `telegraf`) and the stock
Eight Sleep app (`dac`, which sleepypod replaces) themselves; if
you mask them by hand before installing, do the socket before the service.
Stock firmware updates stay off until you opt in with
`sudo sp-internet-control firmware-updates allow` (see
[Firmware updates](#firmware-updates)).

A few names that trip people up on first contact:

- **`rewt`** is a user account on the pod (Eight Sleep's stock service user
  — has a shell), not a tool you run. You set its password during the JTAG
  step and use it later for ssh when `PermitRootLogin no` blocks direct
  root login.
- **`dac`** is also a system account but ships as `nologin`. sshd will
  refuse interactive logins for it; you'll see `dac not allowed` if you
  try `ssh dac@<pod>`. Don't try to "fix" this — `dac` is only meant to
  own the hardware-control daemon, not log in.
- Stock Pod 5 sshd is locked down: `PermitRootLogin no`,
  `PasswordAuthentication no`, no preinstalled `authorized_keys` for root.

So the practical Pod 5 install flow after JTAG bootstrap is:

```bash
# From your laptop, with PasswordAuthentication=yes temporarily enabled
# on the pod (default if you haven't touched sshd_config yet — it will be
# `no` once the JTAG image is fully booted, in which case flip it back to
# `yes` via the serial console and `systemctl restart sshd`).
ssh -p 8822 rewt@<pod-ip>
su -                              # password: whatever you set in JTAG step 7
curl -fsSL https://raw.githubusercontent.com/sleepypod/core/main/scripts/install | bash
```

The optional SSH-setup step at the end of the installer writes your public
key to whichever `authorized_keys` file sshd actually reads for root, then
re-hardens sshd (port 8822, key-only, no root password login, no empty
passwords). After that first install Pod 5 behaves like Pod 4 — key-based
root ssh on port 8822, no `rewt` user needed for updates.

The path is resolved at runtime by `scripts/lib/ssh-helpers` rather than
hardcoded, because **`/root/.ssh/authorized_keys` is the wrong answer on
this firmware**: root's home is `/home/root` (Yocto/poky convention), and
free-sleep's `setup_ssh.sh` pins an absolute
`AuthorizedKeysFile /home/root/ssh/authorized_keys` that survives the
installer's edits. Writing to a path sshd doesn't read, while also setting
`PasswordAuthentication no`, is an unrecoverable lockout — port 8822 is the
pod's only remote entry point. For the same reason the installer folds any
keys stranded in `/root/.ssh/authorized_keys` by an older installer into the
real file on re-run.

Everything else in that step exists to avoid locking you out against a key
that can't actually authenticate. Before password auth is disabled, the
installer:

- parses your key with `ssh-keygen -l` (a format regex accepts
  `ssh-ed25519 A`, which sshd silently ignores), and declines to harden if
  `ssh-keygen` is missing;
- refuses to guess a path when sshd is set to `AuthorizedKeysFile none`,
  including via a `Match User root` block, or when root's home directory
  can't be resolved at all;
- adds directives that are absent rather than only rewriting ones that are
  present — `PasswordAuthentication` defaults to `yes`, so a config that
  never mentions it stays wide open;
- re-reads the effective config with `sshd -T` and aborts, restoring the
  per-run `/etc/ssh/sshd_config.pre-install` snapshot, unless port/auth
  values are what it just asked for. The auth directives are read in root's
  connection context (`sshd -T -C user=root,…`), since all three are
  Match-able — a global reading would pass while `Match User root` quietly
  re-enabled password auth for the account being hardened. If sshd can't be
  asked in that context at all (an older sshd that rejects the `-C` spec), the
  installer treats the auth directives as unverifiable and aborts+restores
  rather than trusting the global reading — it will not claim a hardened pod
  it can't confirm.

## Installation

Run on the pod:

```bash
curl -fsSL https://raw.githubusercontent.com/sleepypod/core/main/scripts/install | sudo bash
```

This will:
1. **Pre-flight checks** - Verify disk space, network, dependencies
2. **Download code** - From GitHub tarball (or use `--local`)
3. **Discover DAC socket** - Discover socket path without inferring hub/cover hardware (`scripts/pod/detect`)
4. **Install Node.js 22** - Binary download (no apt required)
5. **Install dependencies** - With `--frozen-lockfile`
6. **Build application** - Next.js production build (skipped if pre-built)
7. **Database migrations** - Run automatically on startup
8. **Create systemd service** - With auto-restart and hardening
9. **Install CLI tools** - From `scripts/bin/` to `/usr/local/bin/`
10. **Install uv** - Rust-based Python package manager (bypasses broken Yocto stdlib)
11. **Install biometrics modules** - `uv sync` for each module + systemd services
12. **Optional SSH setup** - Interactive prompt for SSH on port 8822 (keys only)

### Install Flow

```mermaid
flowchart TD
    Start([curl install | bash]) --> Preflight[Pre-flight checks\ndisk, network, deps]
    Preflight --> Download{Code source?}

    Download -->|--local| Local[Use code on disk]
    Download -->|default| Release{CI release\navailable?}
    Release -->|yes| Tarball[Download pre-built tarball]
    Release -->|no| Source[Download source tarball\nfallback build on pod]

    Local --> Detect
    Tarball --> Detect
    Source --> Detect

    Detect[Discover DAC socket\nscripts/pod/detect] --> Node[Install Node.js 22 + pnpm]
    Node --> Deps[pnpm install --frozen-lockfile --prod]
    Deps --> Build{.next exists?}
    Build -->|yes| Skip[Skip build]
    Build -->|no| BuildApp[pnpm build\n⚠️ needs ~1GB RAM]
    Skip --> Env
    BuildApp --> Env

    Env[Write .env\nDAC_SOCK_PATH, DATABASE_URL] --> DB[Backup existing DB\nMigrations run on startup]
    DB --> Service[Create systemd service\nstart sleepypod]
    Service --> CLI[Install CLI tools\nscripts/bin/ → /usr/local/bin/]

    CLI --> UV{uv\navailable?}
    UV -->|no| InstallUV[Install uv\ncurl astral.sh]
    UV -->|yes| Modules
    InstallUV --> Modules

    Modules[Install biometrics modules] --> UVSync[uv sync per module\ncreates .venv + installs deps]
    UVSync --> ModService[Create module systemd services]

    ModService --> SSH{Interactive\nterminal?}
    SkipBio --> SSH
    SSH -->|yes| SSHSetup[Optional SSH setup\nport 8822, keys only]
    SSH -->|no| Done
    SSHSetup --> Done([Installation complete])
```

## CLI Commands

After installation (installed from `scripts/bin/`):

- `sp-status` - Report service + firmware variant + biometrics pipeline (old `.RAW` shim vs mid-era direct `.RAW` vs new NATS JetStream), module health, and firmware-side service rollup. Output is paste-friendly for support threads.
- `sp-storage-cleanup` - Remove sleepypod's own leftovers on `/persistent` (stale rollback/staging dirs, old `sleepypod-releases/*` builds, orphaned relocated `node_modules`; old DB backups with `--include-db-backups`). `--dry-run --json` prints the plan. Run by `sp-update` and by System → Storage.
- `sp-restart` - Restart sleepypod + reconnect frankenfirmware
- `sp-info` - Pod model, firmware revision/build date, and SleepyPod build (model is unknown if the device-status API is unavailable)
- `sp-logs` - View live logs with support context; `--firmware` adds firmware logs, `--since TIME --until TIME` selects history across retained boots
- `sp-bundle-logs` - One-shot diagnostic capture (`/tmp/sleepypod-bundle-<ts>.tar.gz`); includes firmware/app journals and their combined timeline plus pod/firmware/build context; `--since TIME --until TIME` captures an incident across retained boots; redacts secrets by default, pass `--no-redact` for raw
- `sp-update` - Update to latest version from GitHub
- `sp-neutralize-slot-b` - Make the other boot slot survivable (`apply`, `status`, `undo`): root SSH by key, stock updater and watchdog masked, Eight Sleep names NXDOMAIN, marker for `sp-status`. See "The other boot slot" below.
- `sp-uninstall` - Remove sleepypod and all related services

## Discovery / probe scripts (not installed)

Ad-hoc Python probes under `scripts/` (run in place; not copied to `/usr/local/bin/`):

- `probe-nats-capture.py` - Subscribe to a NATS subject filter (default `raw.>`) for a fixed window, dump every message as private NDJSON (subject, headers, payload bytes, CBOR-decoded shape), and print a per-subject histogram on exit. Use on new-firmware pods to discover what frankenfirmware actually publishes before building a consumer. Its uv shebang resolves `nats-py` + `cbor2` on first run, so temporarily enable WAN or pre-warm the uv cache before running it on an internet-blocked pod. See the script header for usage.
- `probe-cover-side.ts` / `probe-formats.ts` - One-shot TypeScript probes; ad-hoc, see file headers.

## Internet Control

Block all WAN internet (keep local network only):

```bash
sudo scripts/internet-control block
```

Restore full internet access:
```bash
sudo scripts/internet-control unblock
```

**Features:**
- Blocks both IPv4 and IPv6 (prevents bypass)
- Preserves local network access
- Keeps mDNS for local discovery
- Connection tracking for established connections

### Firmware updates

Install, `sp-update` and the maintenance hook mask Eight Sleep's OTA updater
(`swupdate.socket`, `swupdate.service`, `swupdate-progress.service`) and the
`defibrillator` connectivity watchdog, which reboots the pod after about 5
minutes without internet. `swupdate-usb@` (USB recovery) is never touched.

**Eight Sleep firmware may remove root access and uninstall sleepypod.** A
pod that takes such an update can't get sleepypod back. Firmware updates are
a manual opt-in:

```bash
sudo sp-internet-control firmware-updates status  # choice + state of each stock unit
sudo sp-internet-control firmware-updates allow   # unmask + enable the updater and watchdog
sudo sp-internet-control firmware-updates block   # mask them again (default)
```

`allow` saves `allow` in `/etc/sleepypod/firmware-updates`, so later
installs, updates and maintenance runs leave the updater unmasked. Any other
content, or no file, means blocked. `sp-internet-control status` also lists the
stock services and the choice.

### The other boot slot

All of the above lives in the root filesystem the pod runs from. A/B eMMC
pods keep a second one (`rootfs_b` on `mmcblk0p7`, or `rootfs_a` when
running from B) that is stock: updater on, `defibrillator` on, no name
blocking. U-Boot boots it after five unconfirmed boots or a failed boot, and
it then installs the current Eight Sleep firmware over the sleepypod slot.

```bash
sudo sp-status                      # "boot slots": counters, warning if unconfirmed, other slot state
sudo sp-neutralize-slot-b status    # read-only: mounts the other slot ro and reports
sudo sp-neutralize-slot-b           # apply: root SSH by key, masks, dnsmasq NXDOMAIN layer, marker
sudo sp-neutralize-slot-b undo      # back to stock
```

`apply` writes only inside the other slot (mounted at `/mnt/slot_b` for the
duration): the keys sshd reads for root here go into the file that slot's
sshd reads, `PermitRootLogin prohibit-password` and root in `AllowUsers`
(password auth stays off); `/dev/null` masks for the same eight
stock units this slot masks (`vector`, `telegraf`, `dac`, `swupdate.socket`,
`swupdate.service`, `swupdate-progress.service`, `defibrillator.service`,
`eight-kernel.service`); the dnsmasq layer via
`INTERNET_CONTROL_ROOT=/mnt/slot_b sp-internet-control dns-install` (same
files as `dns-block`, enabled by symlink, started and verified by its own
hook when that slot boots; the stock `dnsmasq.service` there is disabled
since it would take port 53); and `/etc/sleepypod/slot-neutralized`. It
never writes the U-Boot environment and refuses when `current_slot` is not
the running slot or the other slot is already mounted. A later stock OTA
rewrites that slot wholesale and removes all of it; only a LAN-level block
of `8slp.net` survives that, and the factory image used by the reset button
is deliberately left stock. Details and the hand steps:
`docs/slot-b-insurance-runbook.md`.

## Service Management

```bash
# Status
systemctl status sleepypod

# Start/stop/restart
systemctl start sleepypod
systemctl stop sleepypod
systemctl restart sleepypod

# Logs
journalctl -u sleepypod -f

# Enable/disable auto-start
systemctl enable sleepypod
systemctl disable sleepypod
```

## SSH Access

During installation, you'll be prompted to configure SSH on port 8822 with keys-only authentication — including when the installer is piped in with `curl … | sudo bash`. Runs with no terminal at all (e.g. `ssh pod 'bash install'`) skip the prompt; pass `--ssh-key "ssh-ed25519 AAAA… you@host"` to configure SSH without one.

If you need to configure SSH later:
1. Edit `/etc/ssh/sshd_config`
2. Set `Port 8822` and `PermitRootLogin prohibit-password`. If the config has
   an `AllowUsers` line (stock Pod 4 ships `AllowUsers rewt`), add `root` to
   it — otherwise sshd refuses root before it ever looks at a key
3. Add your public key to the file sshd reads for root — check with
   `sshd -T -C user=root,host=localhost,addr=127.0.0.1 | grep -i authorizedkeysfile`
   (the `-C` matters: a plain `sshd -T` reports the global value and misses
   any `Match User root` override), and remember root's home is
   `/home/root`, so the default resolves to
   `/home/root/.ssh/authorized_keys`, **not** `/root/.ssh/authorized_keys`
4. Confirm key auth works (`ssh -p 8822 root@<POD_IP>`) *before* setting
   `PasswordAuthentication no` — there is no other way back in
5. Restart: `systemctl restart sshd`. Pods whose sshd runs from
   `sshd.socket` (per-connection, no `sshd.service`) need no restart — each
   new connection reads the config fresh

Connect with:
```bash
ssh root@<POD_IP> -p 8822
```

## Features

After installation, sleepypod provides:

- **Temperature Scheduling** - Set temperature by day/time
- **Power Scheduling** - Daily on/off cycles with temperature
- **Alarm System** - Vibration alarms with temperature changes
- **System Automation** - Daily priming and reboot schedules
- **Hardware Control** - Direct DAC socket communication
- **Health Monitoring** - Scheduler status and hardware connectivity checks
- **Timezone Support** - Full timezone awareness for all schedules

## Script Structure

```
scripts/
├── install                  # Core orchestrator
├── lib/
│   ├── iptables-helpers     # Shared WAN/iptables functions (sourced by sp-update)
│   └── timesync-helpers     # Pins NTP to IPs so the clock syncs with internet access off
├── pod/
│   └── detect               # Socket discovery: DAC_SOCK_PATH, DAC_SOCK_SOURCE
├── bin/                     # CLI tools — copied to /usr/local/bin/ during install
│   ├── sp-info
│   ├── sp-status
│   ├── sp-restart
│   ├── sp-logs
│   ├── sp-bundle-logs
│   ├── sp-update
│   └── sp-uninstall
├── deploy                   # Dev deploy (build local, push to pod)
├── push                     # Fast push (pre-built .next only)
└── internet-control         # WAN block/unblock utility
```

## Python Environment (uv)

Biometrics modules use [uv](https://docs.astral.sh/uv/) for Python environment management. uv is a Rust-based tool that creates virtualenvs and installs packages without relying on Python's stdlib (`ensurepip`, `pyexpat`, etc.) — which are broken on Pod 3/4 Yocto images.

Each module has a `pyproject.toml` and `uv.lock`. The install script runs `uv sync` per module, which creates a `.venv` and installs locked dependencies.

uv uses the firmware's `python3` when it is in range and imports `unittest`, `dataclasses`, `pyexpat` and `sqlite3` (the stdlib probe in `scripts/pod/capabilities`). Otherwise it is forced onto a uv-managed interpreter in `/opt/sleepypod/python`. `sp-update` rebuilds every module `.venv` on each run, so probe changes reach existing pods on their next update.

## File Locations

- **Installation**: `/home/dac/sleepypod-core/`
- **Database**: `$DATA_DIR/sleepypod.db` — `$DATA_DIR` is chosen at install time (larger of `/` vs `/persistent` by total partition size) and persisted to `/etc/sleepypod/data-dir`. Default on Pod 4/5: `/persistent/sleepypod-data`; on Pod 3 + SD card: `/sleepypod-data`. Override with `bash scripts/install --data-dir <path>`.
- **Service**: `/etc/systemd/system/sleepypod.service`
- **Environment**: `/home/dac/sleepypod-core/.env`

## Troubleshooting

### Service won't start

Check logs:
```bash
sp-logs
```

Common issues:
- dac.sock path incorrect (check the path in `frank.sh`: `/deviceinfo/dac.sock` or `/persistent/deviceinfo/dac.sock`; socket location does not identify hardware generation)
- Port 3000 already in use
- Database initialization failed
- Scheduler failing to start (check timezone in database)

### Biometrics modules stuck in "activating"

`sp-status` lists the modules as `activating` when they crash-loop. Check one with `journalctl -u sleepypod-piezo-processor -n 30`. A `ModuleNotFoundError` for a stdlib module (e.g. `No module named '_sqlite3'`) under `/usr/lib*/python3.*` means the venv was built on a stripped firmware Python. Run `sp-update` to rebuild the venvs; if the probe still passes on that interpreter, add the missing module to `_probe_python_stdlib_intact`.

### Web interface not accessible

1. Check service is running: `sp-status`
2. Check firewall isn't blocking port 3000
3. Verify pod IP: `ip -4 addr show "$(ip route | awk '/default/ {print $5; exit}')"`

### Database errors

Reset database:
```bash
cd /home/dac/sleepypod-core
rm "$(cat /etc/sleepypod/data-dir 2>/dev/null || echo /persistent/sleepypod-data)/sleepypod.db"
pnpm db:generate
pnpm db:push
sp-restart
```

## Deployment

The pod has limited RAM (~512MB) and cannot reliably build the Next.js app. All deployment paths build locally or in CI and ship pre-built artifacts.

### Production Updates (sp-update)

From the pod or the web UI's Software card:

```bash
sp-update              # update to latest main
sp-update feat/alarms  # update to a specific branch
```

How it works:
1. Opens WAN temporarily (toggles iptables)
2. Tries to download a **CI release tarball** first (includes pre-built `.next`) — no build needed on pod
3. Falls back to a **source tarball** from GitHub if no CI release exists
4. Only builds on-pod if `.next` is missing (risky on low-RAM pods — avoid if possible)
5. Installs prod dependencies, runs migrations on startup, restarts service
6. Re-blocks WAN, rolls back on failure

### Dev Deploys (scripts/deploy)

From your development machine:

```bash
./scripts/deploy                           # current branch → default pod (192.168.1.88)
./scripts/deploy 192.168.1.50              # current branch → different pod
./scripts/deploy 192.168.1.88 feat/alarms  # checkout + deploy a branch
```

How it works:
1. Builds Next.js **locally** on your Mac (fast, full RAM)
2. Tars source + `.next` build, pipes over SSH to the pod
3. Runs `scripts/install --local --no-ssh` on the pod (prod deps only, no build)
4. Service restarts automatically

### Fast Push (scripts/push)

Skip the build entirely — push an already-built `.next` directory:

```bash
./scripts/push                # push pre-built .next to default pod
./scripts/push 192.168.1.50   # push to different pod
```

Use this when you've already run `pnpm build` locally and just want to sync.

### Why the pod can't build

Next.js production builds require 1-2GB RAM for Turbopack. The pod has ~512MB. Attempting `pnpm build` on-pod may OOM-kill the process or produce a corrupted build. All deployment paths avoid this by shipping pre-built `.next` artifacts.

### Socket discovery and hardware identity

`scripts/pod/detect` preserves supported `.env` socket paths when confirmed by
an existing socket file or `frank.sh`. Otherwise it checks `frank.sh`, then
existing sockets at `/persistent/deviceinfo/dac.sock` and `/deviceinfo/dac.sock`.
With no usable evidence it retains the persistent-path fallback and explicitly
reports it as **unverified**. A socket file alone does not prove a healthy connection.
If the fallback differs from the path firmware uses, DAC communication can fail.

Neither location identifies hub or cover generation: an SD-only hub3 with a
pod4 cover can use the persistent path. Installer hardware identity remains
unknown (`POD_GEN=unknown`, retained for compatibility). Capabilities read OS
metadata from `/etc/os-release` (or `/usr/lib/os-release`) and probe installed
tools and Python independently of hardware and socket location.

The installer and updater select managed Python from the stdlib probe; sensor
processing dispatches on CBOR record types. No consumer branches on installer
`POD_GEN`. The incorrect model label alone does not establish a cause for
biometrics failures.

Runtime `podVersion` remains a legacy classification of `sensorLabel` revision
segments (H/I/J families), with a Pod 3 fallback for unknown labels. Firmware
logs associate this label with the sensor/cover subsystem, not an independently
identified hub. `sp-info` reports this as sensor/cover context and leaves hub
identity unverified. Mixed hardware identification still needs independently
validated hub and cover evidence. The runtime UI/API retains its existing
classification; the historical `POD_CAPS` table is not host detection (its only
operational consumer probes the union of iptables paths). Runtime sockets use
`DAC_SOCK_PATH`, not that table. Discovery sends no DAC requests.
