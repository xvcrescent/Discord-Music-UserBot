import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { readConfig, spotifyConfigured } from "../config.js";
import { SPOTIFY_REDIRECT_URI, SpotifyUserLibrary } from "./userLibrary.js";

loadDotenv({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });

const config = readConfig(process.env);
if (!spotifyConfigured(config)) {
  console.error("SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET are required.");
  process.exit(1);
}

const library = new SpotifyUserLibrary({
  clientId: config.spotifyClientId,
  clientSecret: config.spotifyClientSecret,
  tokenPath: fileURLToPath(new URL("../../data/spotify-user.json", import.meta.url)),
});

const state = randomBytes(16).toString("hex");
const authorize = library.authorizeUrl(state);

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", SPOTIFY_REDIRECT_URI);
  const error = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  if (error) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Spotify login was not approved.");
    console.error(`[spotify-login] authorization error: ${error}`);
    server.close();
    process.exitCode = 1;
    return;
  }
  if (!code) {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Waiting for Spotify login.");
    return;
  }
  if (returnedState !== state) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Spotify login state did not match.");
    console.error("[spotify-login] state mismatch");
    server.close();
    process.exitCode = 1;
    return;
  }
  void library
    .exchangeCode(code)
    .then(() => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Spotify login saved. You can close this tab.");
      console.log("[spotify-login] saved user authorization");
      server.close();
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : "exchange failed";
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Spotify login failed.");
      console.error(`[spotify-login] ${message}`);
      server.close();
      process.exitCode = 1;
    });
});

server.listen(3000, "127.0.0.1", () => {
  console.log("[spotify-login] callback listening on http://127.0.0.1:3000");
  console.log(authorize);
});
