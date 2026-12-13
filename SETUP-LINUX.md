# Running the Spotify userbot on a Linux VPS

This is the `spotify-linux` branch. It runs headless on a small Ubuntu/Debian VPS (x86_64 or ARM64) with no sound card, no desktop, and no Windows.

## How it works on Linux

1. **Spotify Soloist** (Spotify's official headless Connect player) has a Linux build. `scripts/install-soloist.sh` downloads it from Spotify into `tools/soloist/`. Builds expire after 90 days, so `start-bot.sh` re-downloads it when the installed one is over 60 days old.
2. **Virtual audio.** The bot starts its own private PulseAudio server (socket in `data/pulse/`, nothing system-wide) with one null output called `dmbot`. Soloist is started with `PULSE_SINK=dmbot` and a private PipeWire folder, so it uses that PulseAudio server and plays into `dmbot`.
3. **Capture.** `parec` records `dmbot.monitor` as raw 16-bit, 48 kHz, stereo PCM. That is the same format the Windows helper produced, so the existing bridge, equalizer (`data/eq.json`) and voice code are unchanged.
4. **Supervisor.** `start-bot.sh` restarts the bot after crashes, checks GitHub for updates, and stops after 3 rejected-token exits. `deploy/discord-music-bot.service` runs that under systemd.

Packages needed on the VPS: `pulseaudio`, `pulseaudio-utils` (gives `pactl` and `parec`), `curl`, `tar`, `xz-utils`, `ca-certificates`. Node.js 22.12+ is downloaded into `tools/node` if the system one is older. No ffmpeg, no yt-dlp, and no desktop or PipeWire are needed. ~1 GB RAM is enough.

## Quickstart (fresh Ubuntu 22.04/24.04 or Debian 12)

**1. Create a user and install packages** (as an admin):

```bash
sudo adduser --disabled-password --gecos "" dmbot
sudo -iu dmbot bash -c 'curl -fsSL https://codeload.github.com/xvcrescent/Discord-Music-UserBot/tar.gz/refs/heads/spotify-linux | tar xz && mv Discord-Music-UserBot-spotify-linux Discord-Music-UserBot'
sudo /home/dmbot/Discord-Music-UserBot/setup-linux.sh --packages-only
```

**2. Set up as that user.** It installs Node, the npm packages and Soloist, then asks (with echo off) for your Soloist API key, Discord user token and allowed user IDs. Nothing secret is printed or committed; they go to `.env` and `data/.discord-token` (mode 600).

```bash
sudo -iu dmbot
cd Discord-Music-UserBot && ./setup-linux.sh
```

**3. Pair Spotify once.** Soloist logs in when you pick it in the Spotify app, and the app finds it over your *local network*, which a VPS is not on. So pair on any machine on your home network (Linux with `./setup-linux.sh`, or the Windows copy you already paired), then copy the paired folder to the VPS:

```bash
# on the home-network Linux machine, same .env key:
scripts/pair-soloist.sh                  # pick "Discord Music Bot" in the Spotify app; it exits when paired
scp -r data/soloist dmbot@YOUR_VPS:Discord-Music-UserBot/data/
```

The login is stored in `data/soloist` and restored on every restart, so afterwards you can pick the device from the Spotify app anywhere, like any other speaker. Don't run the same paired folder on two machines at the same time (same device identity). If you want to keep another copy running, pair a second time and give this one a different `SOLOIST_DEVICE_NAME`.

**4. Run it 24/7:**

```bash
sudo /home/dmbot/Discord-Music-UserBot/setup-linux.sh --install-service
sudo systemctl start discord-music-bot
journalctl -u discord-music-bot -f          # or: tail -f ~/Discord-Music-UserBot/bot.log
```

To try it in the foreground first, run `./start-bot.sh` as the `dmbot` user. Look for `[linux-audio] ok: ... virtual output "dmbot" is ready` and `[soloist] ... waiting for login` (or `logged in`) in the log.

## Updating

- `UPDATE_CHECK=auto` in `.env` installs new commits from `spotify-linux` each time the service starts. `sudo systemctl restart discord-music-bot` to pick one up.
- `UPDATE_CHECK=on` (default): started from a terminal it asks Y/N; as a service it only reports. Run `scripts/update.sh --yes` by hand.
- Updates never touch `.env`, `data/`, `tools/` or `node_modules/`, and never delete files that aren't part of the repository. Dependencies are installed into a staging folder first, so a failed install changes nothing.
- The service also restarts itself every 30 days so Soloist's 90-day build is refreshed.

## Settings that matter on Linux

| `.env` | Meaning |
| --- | --- |
| `LINUX_AUDIO=managed` | The bot runs its own PulseAudio (default). `system` uses a server you already run and just adds the `dmbot` output. |
| `LINUX_AUDIO_SINK=dmbot` | Name of the virtual output. |
| `SOLOIST_PATH`, `SOLOIST_CAPTURE_PATH` | Optional overrides. Capture defaults to `parec` on PATH. |
| `UPDATE_CHECK` | `on`, `auto`, or `off`. |

EQ and volume behave as before (`data/eq.json`). The bot's `volume`/`bass`/`treble` commands act on the captured audio, so Soloist's own volume stays at `SOLOIST_INITIAL_VOLUME`.

## Troubleshooting

- `[linux-audio] PROBLEM: pulseaudio exited ...`: read `data/pulse/pulseaudio.log`. Don't run as root, because PulseAudio refuses.
- Soloist says `waiting for login` forever: the pairing folder was not copied (step 3), or it is in the wrong place. It must be `data/soloist` inside the bot folder.
- Soloist exit code 10: the build expired. `scripts/install-soloist.sh --force`, then restart.
- No audio in Discord but playback shows in Spotify: check `[capture]` lines in the log. `PULSE_SERVER=unix:data/pulse/native pactl list short sinks` should list `dmbot`.
- A datacenter IP can make Discord ask a brand-new account to verify. An existing, already-working account normally does not.
