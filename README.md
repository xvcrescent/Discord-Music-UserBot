# DM music player

A private music player for a Discord **user account**. You send it a DM while you are in a voice channel. It joins that channel and plays the song. Friends on the allowlist can do the same.

Audio comes from YouTube (via yt-dlp and ffmpeg). Spotify is used only as a metadata lookup: a link or a text search becomes a title, an artist, and, for an album or playlist, a list of tracks. Those names are then searched on YouTube. Spotify audio is never requested or played.

**Discord's Terms of Service prohibit automating a user account.** Running this can get the account disabled. It is here for Ethan's private use, with that risk accepted. It is not a Discord bot application and it does not log in with an email and password.

## How a request becomes audio

1. The process logs in with the user token in `DISCORD_TOKEN`.
2. A DM arrives. Guild messages are ignored. The sender must be the account itself or an id in `ALLOWED_USER_IDS`. Anyone else is ignored, unless `UNAUTHORIZED_BEHAVIOR=reply`.
3. The text is either a command (`skip`, `stop`, `leave`, `queue`, `pause`, `resume`) or a song request.
4. For a request, the player looks at voice states in servers the account is in. Voice states come from the gateway cache that Discord fills on login and keeps current, so nothing is fetched at startup and no other server is polled. The bot subscribes to the servers for a live lookup only when someone who is not in the bot's current voice channel asks it to join or play and the cache has no voice channel for them. A hit means that person is in a voice channel there, so the server is mutual. No hit: it replies that it couldn't find them. More than one server: it asks which one, and the next DM can be a number, the server name, or the server id.
5. A Spotify link is resolved with the Web API client-credentials flow. Plain text is searched on Spotify when credentials are set, and otherwise used as-is. A normal `http(s)` URL is handed to yt-dlp directly.
6. yt-dlp downloads that YouTube audio to a temp file. ffmpeg (through the voice library) turns it into audio for Discord. The temp file is deleted when the track ends, is skipped, or fails.
7. Each voice channel has its own queue. The account can be connected to one voice channel at a time; a request from another channel moves it and leaves the previous queue in memory.
8. When a queue stays empty for `IDLE_TIMEOUT_SECONDS`, the account leaves voice. `leave` leaves immediately.

## Requirements

- Node.js 22.12 or newer
- ffmpeg on `PATH` (or `FFMPEG_PATH`)
- a current yt-dlp on `PATH` (or `YT_DLP_PATH`). Distro packages are often too old for YouTube.

```sh
# Debian/Ubuntu
sudo apt-get update && sudo apt-get install -y ffmpeg
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
sudo chmod a+x /usr/local/bin/yt-dlp

node -v
ffmpeg -version
yt-dlp --version
```

On Windows, follow `SETUP-WINDOWS.txt`: double-click `setup.bat` (it downloads a portable Node.js, ffmpeg, and yt-dlp into the `tools` folder if they are missing), then use `start-bot.bat`. Stop any other copy of this account (including the one on the cloud computer) before starting, or the two sessions will fight over voice.

## Setup

```sh
npm install
cp .env.example .env
```

Edit `.env`. Do not commit it. `.env` is gitignored.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DISCORD_TOKEN` | yes | User token for the account that joins voice. Not a bot token, and no `Bot ` prefix. |
| `SPOTIFY_CLIENT_ID` | no | Spotify application client id. Metadata only. |
| `SPOTIFY_CLIENT_SECRET` | no | Spotify application client secret. |
| `ALLOWED_USER_IDS` | no | Extra Discord user snowflakes, comma or space separated. The logged-in account is always allowed. Empty means only that account. |
| `UNAUTHORIZED_BEHAVIOR` | no | `ignore` (default) or `reply`. |
| `IDLE_TIMEOUT_SECONDS` | no | Leave voice after the queue has been empty this long. Default `180`. |
| `DISAMBIGUATION_TIMEOUT_SECONDS` | no | How long a "which server?" question stays open. Default `120`. |
| `MAX_TRACKS` | no | Cap on tracks taken from one album or playlist. Default `50`. |
| `YT_DLP_PATH` | no | yt-dlp binary. Default `yt-dlp`. |
| `FFMPEG_PATH` | no | ffmpeg binary. Default `ffmpeg`. |
| `SPOTIFY_MARKET` | no | Market passed to Spotify. Default `US`. Playlists and albums need to be available there. |
| `SELF_DEAF` | no | `true` (default) deafens the account so it does not hear the channel. It can still transmit. |
| `AUDIO_WATCHDOG` | no | `1` turns on the audio-health checks: every 5s it verifies the voice media socket is open and audio packets are leaving, rejoins when not, and restarts the process if a voice join keeps failing. Default `0` (off). `join` is the manual reconnect. |
| `VOICE_CHAT_POLL` | no | REST fallback for voice-channel side chat commands. `active` (default) reads only the voice channel the bot is in, `off` reads none, `all` also reads every occupied voice channel in every server. |

The user token is the `Authorization` value your own Discord session already sends. The client never asks for a password. Treat the token like a password: anyone who has it **is** the account.

Spotify credentials come from a free app at the [Spotify developer dashboard](https://developer.spotify.com/dashboard). Client credentials can read public track, album, and playlist metadata. They cannot play Spotify audio.

## Run

```sh
npm test
npm start
```

`npm test` does not connect to Discord or Spotify. It covers the allowlist, mutual-server voice lookup, ambiguous channels, command parsing, and Spotify link detection, with the Spotify Web API mocked.

On startup the process logs the account name and whether Spotify and the binaries are available. It does not print the token.

## DM commands

Send these as the whole message. A leading `!` or `.` is fine (`!skip`). Anything else is a song request. `play <text>` forces a request, which is how you queue a song whose name is `skip` or `queue`.

| Message | Effect |
| --- | --- |
| `song name` | Search, then play or append to the queue for your current voice channel. |
| Spotify track / album / playlist link | Resolve metadata, then play or queue those tracks. |
| `play <text>` | Same as a bare request. |
| `skip` | Skip the current track. `next` does the same. |
| `stop` | Stop playback and clear that channel's queue. |
| `leave` | Disconnect. `disconnect` and `dc` do the same. |
| `queue` | Show the current track and what is waiting. `q` does the same. |
| `pause` / `resume` | Pause or resume. `unpause` resumes. |
| `help` | List the commands. |

If you are in voice in two mutual servers, the player asks you to pick one. Reply with `1`, the server name, or the server id. That question expires after `DISAMBIGUATION_TIMEOUT_SECONDS`.

Replies come back in the same DM: now playing, queued, not in a voice channel, which server, and errors.

## Stack

- Node.js, TypeScript
- [`@trickstarcandina/discordjs-selfbot`](https://github.com/trickstarcandina/discordjs-selfbot) **0.5.0** (16 November 2026), a discord.js 14.28 fork that logs in as a user and joins voice
- [`@snazzah/davey`](https://github.com/snazzah/davey) for Discord's DAVE end-to-end voice encryption, which Discord has required since March 2026
- `opusscript` for Opus encoding
- Spotify Web API over HTTPS (client credentials)
- yt-dlp for the audio file, ffmpeg for playback
- vitest for the decision-logic tests

The voice library is GPL-3.0. This project depends on it as an application.

### Why this library

`discord.js-selfbot-v13` (aiko-chan-ai) is archived and predates mandatory DAVE, so a login that joins voice with it is closed by Discord with `4017`. A June 2026 fork added DAVE but stayed on the v13 API. `discord.py-self` 2.1.0 (January 2026) also added DAVE and is a serious user-account library, but that PyPI release predates the March 2026 enforcement and the later voice work on its main branch had not shipped as a new release. `@trickstarcandina/discordjs-selfbot` 0.5.0 is the maintained package that documents connecting through the live DAVE handshake, including the voice-endpoint port Discord now sends.

The package is pre-1.0, so `package.json` pins `0.5.0`.

## Limitations

- Automating the account breaks Discord's Terms of Service. The account can be disabled with no warning.
- The library holds **one** voice connection. Queues are still per channel, but a new request in a different server moves the account. The interrupted song is put back at the front of the old queue. It does not resume until someone requests music in that channel again.
- DAVE group encryption needs another participant before an epoch exists. The person who requested the song is already in the channel, which is the normal case. The upstream project has said audio encryption was not proven while the account sat in a channel alone. If the account joins and nobody hears it, that is the first thing to check: at least one other person has to be in the channel, and the library must actually be on 0.5.0 with `@snazzah/davey` installed. Loading the package here confirms `joinChannel` exists and DAVE protocol version is 1. It has not been connected to a live voice channel, because that needs your token.
- YouTube blocks a lot of datacenter IPs, expires URLs, and changes its player. Playback will fail until yt-dlp is updated. There is no permanent music library; files live in the OS temp directory only while a track is playing.
- Spotify will not resolve private playlists with client credentials, and it will not return tracks that are unavailable in `SPOTIFY_MARKET`.
- This does not implement Google AI or spoken replies.

## What you still need to provide

- `DISCORD_TOKEN` for the user account
- Optionally `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` if you want link and text lookup. Without them, the DM text is searched on YouTube as written.
- Discord user ids of anyone else who may DM commands
- Node 22.12+, ffmpeg, and a current yt-dlp on the machine that runs it
- You (or the friend who sent the DM) sitting in a voice channel in a server the account shares

## Updates

The code is kept in a public GitHub repo named in `update.json` (`{"repo": "OWNER/REPO", "branch": "main"}`). `start-bot.ps1` checks the branch once at launch by asking the GitHub API for the latest commit and comparing it with `.version-installed`. If they differ it prints the commit message and date and asks `An update is available. Install it now? (Y/N)`. No answer within a minute means no.

On Y it downloads the commit zip into `tools\downloads`, runs `npm ci` in a staging folder if `package.json` or `package-lock.json` changed (if that fails nothing is touched), copies the code over the bot folder, and writes the new SHA to `.version-installed`. It never overwrites or deletes `.env`, `data\`, `tools\`, `node_modules\`, or `bot.log`. If the check or install fails it prints one line and starts the version you already have.

`start-bot.bat -NoUpdateCheck` skips the check for one run, and `UPDATE_CHECK=off` in `.env` skips it always. `setup.ps1` writes `.version-installed` only when it can tell the commit for sure (a GitHub zip folder named `Repo-<sha>`, or a git clone); otherwise the first launch offers the latest version. `.gitignore` keeps `.env`, `data/`, `tools/`, `node_modules/`, logs, backups, token files and cookie files out of the repo.

`start-bot.ps1` also runs `tools\yt-dlp.exe -U` at launch and prints the version. `YTDLP_AUTO_UPDATE=off` stops that.

## YouTube "Sign in to confirm you're not a bot"

Some home connections get this from YouTube. The bot now works around it by itself. Only when a download hits the bot check (any other yt-dlp error behaves as before and is cut to one sentence; the full text goes to `bot.log`), it tries, in order:

1. **Other player clients**, up to two retries: `--extractor-args youtube:player_client=tv_simply,android_vr`, then `mweb,tv`. Without cookies or a PO token these serve a small muxed 360p stream, which is fine for audio. The names were checked against yt-dlp 2026.12.6 (`INNERTUBE_CLIENTS` in `yt_dlp/extractor/youtube/_base.py`).
2. **Cookies from a browser on this PC**, only when no cookies are configured: `--cookies-from-browser` for Firefox, then Edge, Chrome, Brave, whichever has a profile under `%APPDATA%` / `%LOCALAPPDATA%`. `YTDLP_AUTO_BROWSER_COOKIES=off` turns this step off.

Once a session has seen the block, later tracks go straight to the step that worked, steps that failed are not retried for 10 minutes, and a new or changed `youtube-cookies.txt` starts over. Nothing is saved to disk, so a restart starts fresh. `bot.log` says which step worked, for example `[yt-dlp] YouTube bot check: Firefox cookies worked; using it for the rest of this session`. Spotify playlists and Liked Songs go through the same path, one YouTube search per track. A YouTube playlist link lookup gets the same fallbacks.

Only if every step fails does the bot say "YouTube is blocking this PC", and when several tracks fail in a row it sends one message for all of them, then pauses (send `resume` or `skip`).

**Which browser works.** Use Firefox: sign in to YouTube in it once. Edge, Chrome and Brave are Chromium browsers, and yt-dlp can only read their cookies when the browser is completely closed (the cookie database is locked while it runs, "Could not copy Chrome cookie database"). Newer versions also encrypt cookies so that only the browser itself can read them ("Failed to decrypt with DPAPI", yt-dlp issue 10927); yt-dlp's developers do not expect that to be fixed on Windows. When only Chromium browsers are found and they fail, the bot says so and points to Firefox or the cookies file.

**The cookies file is the most reliable option.** Save a Netscape-format `data\youtube-cookies.txt` and it is used before anything else. Export it from a private window: sign in to YouTube, open `https://www.youtube.com/robots.txt` in the same tab, export the youtube.com cookies with a cookies.txt extension, then close the window. At startup and whenever the file changes, the bot logs `[cookies] using data\youtube-cookies.txt (N YouTube cookies, signed in)` or, if it is not usable, `[cookies] data\youtube-cookies.txt is ignored: ...` with the reason (not Netscape format, no youtube.com cookies, sign-in cookies expired). A bad file is skipped instead of breaking every download. `YTDLP_COOKIES_FROM_BROWSER` in `.env` (for example `firefox`, `edge`, or `firefox:PROFILE`) still pins one browser and turns the automatic browser step off.

The bot also passes `--js-runtimes node:<path to its own node>` to yt-dlp, because yt-dlp 2025.11.12 and later needs a JavaScript runtime to solve YouTube's challenges and otherwise looks only for Deno. `YTDLP_JS_RUNTIME=off` removes that flag; the bot also drops it by itself if the installed yt-dlp is too old to know it.

## Running under the supervisor

Start with `setsid nohup scripts/run.sh >/dev/null 2>&1 &`. It reads `data/.discord-token`, appends to `bot.log`, restarts the bot after any exit with backoff, and stops after 3 token rejections (exit 78). To restart the bot, `kill` the node child (it writes `data/resume.json` and the supervisor starts a new one). To stop everything, `kill $(cat data/supervisor.pid)`. Do not start a second copy by hand.

The bot exits with code 75 on its own when the gateway shard is dead/zombie or voice joins keep failing with stale sessions; the supervisor brings it back and playback resumes from `data/resume.json`.
