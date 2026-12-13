# Discord Music UserBot — Spotify branch (Linux / headless VPS)

> **This is the `spotify-linux` branch.** It runs on a headless Linux VPS (Ubuntu/Debian, x86_64 or ARM64) with no sound card and no desktop. Follow **[SETUP-LINUX.md](SETUP-LINUX.md)**. The Windows instructions below still describe how the Spotify version works, and the Windows scripts are still in the repo, but **the `Spotify` branch is the one to use on Windows**.

A private music player for a Discord **user account** that works like Spoticord. The bot shows up as a **Spotify Connect device** in your Spotify app. Pick it, choose music in Spotify, and it plays in your Discord voice channel. You can also control it by DM, just like the `main` branch.

This branch uses **Spotify Soloist**, Spotify's official headless Spotify Connect player for personal projects. There is no YouTube, yt-dlp, or ffmpeg on this branch.

**Discord's Terms of Service prohibit automating a user account.** Running this can get the account disabled. It is here for private use, with that risk accepted. It is not a Discord bot application and it does not log in with an email and password.

## What you need

- **Windows 10 version 2004 (build 19041) or newer, or Windows 11, x64.** The audio capture uses Windows process loopback.
- **Spotify Premium.** Soloist only works with Premium, and the API key has to come from a Premium account.
- **A Spotify Soloist API key** (starts with `spak_`). Create it in the [Spotify for Developers dashboard](https://developer.spotify.com/dashboard) while you are logged in with your Premium account. The key is personal, so don't share it or put it in the repo.
- Your phone or computer with Spotify on **the same network** as the PC that runs the bot, the first time you pair it.
- A Discord user token (see `SETUP-WINDOWS.txt`).

## How it works

1. `start-bot.bat` starts Node, and Node starts `tools\soloist\soloist.exe` (Spotify Soloist) as a child process. It uses your device name (`SOLOIST_DEVICE_NAME`, default **Discord Music Bot**), its own data folder (`data\soloist`), and its WebSocket API on `127.0.0.1` only.
2. Soloist appears in the Spotify app's device list (Spotify Connect, found over the local network). The first time you pick it, Spotify logs Soloist in to your account. That login is kept in `data\soloist`, so after that you can pick the device from anywhere, like any other speaker.
3. Soloist plays the audio on the PC. `tools\soloist-capture.exe` is a small helper that `setup.bat` builds from `native\SoloistCapture.cs` with the C# compiler that comes with Windows. It records **only Soloist's audio**, using the same Windows API OBS uses for app audio capture, and passes it to Node as raw 48 kHz stereo PCM.
4. Node runs that audio through the existing equalizer (`bass`, `treble`, `volume`, saved in `data\eq.json`) and sends it to your Discord voice channel. Audio only flows while Spotify is playing on this device.
5. Spotify owns the queue and playback. The DM commands become Soloist commands (play, pause, skip, previous, queue, shuffle, repeat, and so on), so the Spotify app and the DMs always agree.
6. If you start playback from the Spotify app while the bot is not in voice, it joins the voice channel of the last allowed person who sent a command, or `FOLLOW_USER_ID`. It does this only when the Discord gateway cache shows that person in exactly one voice channel. It leaves after Spotify has been paused for `IDLE_TIMEOUT_SECONDS`.

Soloist also plays out of the PC's normal speakers. To keep it quiet locally, set `SOLOIST_AUDIO_DEVICE` to an output you never listen to. `tools\soloist-capture.exe --list-devices` prints the IDs. The capture still works because it records Soloist itself, not the speakers.

## Setup (Windows)

Double-click `setup.bat`. It:

- downloads a portable Node.js into `tools\node` if needed, then runs `npm ci`
- downloads Spotify Soloist from Spotify's own link (`soloist-builds.spotifycdn.com`) into `tools\soloist`. It downloads again when the build is 60 days old, because **Soloist builds stop working 90 days after they are built**.
- builds `tools\soloist-capture.exe` and runs its self-test
- creates `.env` from `.env.example`, and asks for your Soloist API key and Discord token without showing them on screen

Then run `start-bot.bat`, open Spotify, tap the devices button, and pick **Discord Music Bot**.

**Run `setup.bat` again at least every couple of months** to get a fresh Soloist build. If a build expires, the bot window says so.

## Settings (`.env`)

`.env` is gitignored. Never commit it.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DISCORD_TOKEN` | yes | User token. `start-bot` reads it from `data\.discord-token`. |
| `SPOTIFY_SOLOIST_API_KEY` | yes | Your Soloist key (`spak_…`). At startup the bot saves it into Soloist's data folder through stdin (`soloist setup-api-key`), so it never shows up in a command line or log. |
| `SOLOIST_DEVICE_NAME` | no | Name in the Spotify device list. Default `Discord Music Bot`. |
| `SOLOIST_INITIAL_VOLUME` | no | Soloist's starting volume, 0–100. Default `100`, which keeps the same loudness as `main`. The Spotify volume slider changes it afterwards. The `volume` DM command still scales what Discord hears. |
| `SOLOIST_AUDIO_DEVICE` | no | Windows audio output ID for Soloist. Empty means the default output. |
| `FOLLOW_USER_ID` | no | Whose voice channel to join when playback starts from the Spotify app. Defaults to the first `ALLOWED_USER_IDS` entry. |
| `SOLOIST_PATH`, `SOLOIST_CAPTURE_PATH` | no | Override `tools\soloist\soloist.exe` and `tools\soloist-capture.exe`. |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | no | Spotify Web API app keys. Needed only to search by song name in a DM, to queue an album or playlist behind the current song, and for Liked Songs. Links and the Spotify app work without them. |
| `SPOTIFY_MARKET` | no | Market for Web API lookups. Default `US`. |
| `ALLOWED_USER_IDS` | no | Other Discord users who may send commands. The logged-in account is always allowed. |
| `UNAUTHORIZED_BEHAVIOR` | no | `ignore` (default) or `reply`. |
| `IDLE_TIMEOUT_SECONDS` | no | Leave voice after Spotify has been paused this long. Default `180`. |
| `DISAMBIGUATION_TIMEOUT_SECONDS` | no | How long a "which server?" question stays open. Default `120`. |
| `MAX_TRACKS` | no | Cap on tracks queued from one album, playlist, or Liked Songs. Default `50`. |
| `SELF_DEAF` | no | `true` deafens the account. Audio it plays is still sent. |
| `AUDIO_WATCHDOG` | no | `1` turns on the voice health checks and automatic rejoin. Default `0`. |
| `VOICE_CHAT_POLL` | no | REST fallback for voice-channel side chat commands: `active` (default), `off`, or `all`. |
| `UPDATE_CHECK` | no | `off` skips the GitHub update check at launch. |

**Liked Songs** needs a one-time login with your Web API app. Add `http://127.0.0.1:3000` as a redirect URI in your Spotify app settings, then run `npm run spotify:login` on the bot's PC. The refresh token is saved in `data\spotify-user.json`.

## DM commands

Send a command as the whole message. A leading `!` or `.` is fine. Anything else is a song request. `help` lists every command, grouped by category.

| Message | Effect |
| --- | --- |
| song name / `play <song>` | Search Spotify and play it. If something is already playing, it is added to the Spotify queue. Needs Web API keys. |
| Spotify track / album / playlist link | Play it now, or queue it if something is playing. |
| `liked songs` | Play your Liked Songs. |
| `skip` / `next` | Skip the current song. |
| `previous` / `prev` / `back` | Go back. |
| `pause` / `resume` / `unpause` | Pause or resume Spotify. |
| `stop`, `skip all` | Pause. Spotify keeps its own queue, so clear it in the app if you want it empty. |
| `now playing` / `np` | Show the current song. |
| `queue` / `q` | Show the Spotify queue. |
| `remove <number>` | Not possible with Spotify (no API for it). The bot says so. |
| `shuffle [on\|off]` | Toggle or set shuffle. |
| `repeat [off\|all\|song]` / `loop` | Set repeat. With no word it cycles like the Spotify button. |
| `join` / `rejoin` | Leave and rejoin your voice channel. Playback continues. |
| `leave` / `disconnect` / `dc` | Pause Spotify and leave voice. |
| `eq`, `bass`, `treble`, `volume` | Same equalizer as `main`, saved in `data\eq.json`. |
| `status` / `spotify` | Device name, whether it is paired, what is playing, and the voice channel. |
| `help` / `commands` | The full list. |

Voice-channel side chat accepts the same control commands.

If you are in voice in two mutual servers, the bot asks which one. Reply with the number, the server name, or the server id.

## Tests

```sh
npm ci
npm run typecheck
npm test
```

The tests don't connect to Discord or Spotify. They cover the Soloist protocol and WebSocket client (with a fake socket), the daemon arguments, key handling and log redaction, the capture and audio bridge, the Spotify player logic, command parsing and the help list, request resolution, MB-7 resume rules, and the earlier allowlist, voice lookup, and equalizer tests.

## Updates

On this branch `update.json` points at branch **`spotify-linux`**; `start-bot.sh` and `scripts/update.sh` do the same job as the Windows script (see SETUP-LINUX.md). On Windows: `update.json` points at `xvcrescent/Discord-Music-UserBot`, branch **`Spotify`**. Each launch, `start-bot.ps1` checks that branch's latest commit. If it is new, the script asks `An update is available. Install it now? (Y/N)`. An update replaces the code only. It never touches `.env`, `data\`, `tools\`, or `node_modules\`, and it reinstalls packages first when they changed. `start-bot.bat -NoUpdateCheck` skips one check, and `UPDATE_CHECK=off` turns checks off.

## Fresh start on a new account (MB-7)

Saved playback (`data\resume.json`) records which Discord account saved it. If the bot logs in as a different account, it deletes that state, does not rejoin, and sends nothing. Soloist's own login (`data\soloist`) belongs to the Spotify account that paired it. To pair a different Spotify account, stop the bot, delete `data\soloist`, and pick the device again.

## Limitations

- Automating a Discord user account breaks Discord's Terms of Service.
- Soloist needs Premium. Builds expire after 90 days, so re-run `setup.bat`.
- Soloist must not be redistributed, so `setup.bat` always downloads it from Spotify. `tools\` is gitignored.
- The audio capture uses Windows process loopback, so it needs Windows 10 2004 or newer. If no audio reaches Discord, open Sound settings → your output device → Properties → Advanced, and untick "Allow applications to take exclusive control of this device".
- Spotify has no API to remove a song from the queue or clear it. Use the Spotify app.
- One voice connection at a time (library limit). DAVE voice encryption needs at least one other person in the channel.

## Stack

- Node.js 22.12+ and TypeScript
- [`@trickstarcandina/discordjs-selfbot`](https://github.com/trickstarcandina/discordjs-selfbot) 0.5.0, `@snazzah/davey` for DAVE, and `opusscript`
- Spotify Soloist (official Spotify Connect player) through its local WebSocket API
- `native/SoloistCapture.cs`, a WASAPI process-loopback capture helper built on the user's PC
- Spotify Web API (optional) for search and lists
- vitest

## Running on Linux (this branch)

Soloist ships official Linux builds, so Spotify playback runs natively. The part that was Windows-only was the audio capture. On Linux the bot starts its own private PulseAudio server with one virtual output (`dmbot`), Soloist plays into it, and the bot records the output's monitor with `parec` as raw 48 kHz stereo PCM:

```
Soloist --> [dmbot virtual output] --monitor--> parec --> equalizer --> Discord voice
```

No real audio hardware is touched. `start-bot.sh` is the supervisor (the Linux twin of `start-bot.ps1`), `scripts/update.sh` is the updater, `scripts/install-soloist.sh` keeps Soloist's 90-day build fresh, and `deploy/discord-music-bot.service` runs it 24/7 under systemd. The full guide is [SETUP-LINUX.md](SETUP-LINUX.md). `scripts/run.sh` is an older supervisor for the author's cloud box and is not used on a VPS.

## Now-playing DMs

When a new song starts on the Spotify device, including songs you pick in the Spotify app, the bot sends `Now playing Artist — Title.` in a DM, the same wording the YouTube version on `main` used. It is plain text, with no link, preview, or embed.

- **Who gets it:** the allowed user who last requested or controlled playback, by DM or voice-channel side chat. Before anyone has sent a command, it goes to `FOLLOW_USER_ID`.
- **Once per song:** songs are matched by their Spotify URI. Pause/resume, seeking, repeated state events, and Soloist reconnects don't send it again.
- **Startup:** the first playback state after the bot starts is only announced if that song is playing and the bot is in voice.
- **Not in voice:** nothing is sent while the bot isn't in a voice channel or Discord isn't connected. If the bot joins within a minute (auto-join), the held message is sent then.
- **No double posts:** if a DM or side-chat command already replied with the song ("Playing Artist — Song in …", "Skipped. Next up: Artist — Song."), no extra now-playing message is sent. `previous` replies "Went back.", which doesn't name the song, so it is followed by "Now playing …".

## API.log (Discord request log)

The bot writes one line to `API.log` in the bot folder (next to `bot.log`) for every request it sends to Discord:

- **REST**: every HTTP call, from the selfbot library and from the bot itself. Node's fetch/undici diagnostics channels are used, at the lowest layer, so both are covered.
- **GATEWAY**: every message sent on the main gateway websocket, including heartbeats, identify/resume, and voice state updates.
- **VOICE-GW**: every message sent on the voice gateway.

Each line has a local ISO timestamp, the type, the method and route (or the gateway opcode name), the status and duration, a running total with a breakdown by type, and the count over the last 60 seconds. HTTP 429 responses are flagged with `*** 429 RATE LIMITED ***`.

Only the method, route, and opcode are recorded. Headers (including Authorization), bodies, and identify/resume payload contents are never read into the log, and anything token-like is redacted. The file is appended across restarts, with a `START` line each time the bot starts. At about 10 MB it rotates to `API.log.1`. Writes are buffered and asynchronous, so logging never blocks playback. `API.log` and `API.log.1` are gitignored.

**Startup check.** At startup the bot writes a `START` line right away (synchronously) and prints a few `[api-log]` lines to the console, which `start-bot.ps1` copies into `bot.log`:

```
[api-log] writing to C:\...\Discord Self Music Bot\API.log
[api-log] first write ok: C:\...\Discord Self Music Bot\API.log
[api-log] hooks installed: REST (undici diagnostics)=yes, gateway/voice (ws send)=yes
```

If the bot folder can't be written (for example Windows Controlled Folder Access or antivirus blocking `node.exe`), it prints `[api-log] write failed: <code> <message> (<path>)` and tries, in order, `data\API.log`, `%LOCALAPPDATA%\DiscordMusicBot\API.log`, and the temp folder. It prints `[api-log] switched to <path>` for the one it uses. Rotation to `API.log.1` works in whichever location is used. Later write errors are printed at most once a minute, with a count of the ones left out.

`src/index.ts` loads the logger with a side-effect import, `import "./logging/apiLogSetup.js";`, as its first line. Don't change it to a named import such as `import { apiLogWriter } from ...`: tsx/esbuild removes named imports whose bindings aren't used, so the logger would never start and no `API.log` or `[api-log]` lines would appear.
