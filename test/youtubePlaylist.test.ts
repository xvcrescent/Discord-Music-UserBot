import { describe, expect, it } from "vitest";
import { detectYoutubePlaylist } from "../src/decision/youtubePlaylist.js";
import { listYoutubePlaylist } from "../src/youtube/ytdlp.js";

describe("YouTube playlist links", () => {
  it("detects playlist pages and ignores a single video that includes a list", () => {
    expect(
      detectYoutubePlaylist("https://music.youtube.com/playlist?list=OLAK5uy_l0z6W7d-t-_1pZ4FNDHLB4jLW2X4ybXXE&si=abc"),
    ).toBe("https://www.youtube.com/playlist?list=OLAK5uy_l0z6W7d-t-_1pZ4FNDHLB4jLW2X4ybXXE");
    expect(detectYoutubePlaylist("https://www.youtube.com/watch?v=fOT0BUpITw8&list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI")).toBeNull();
  });

  it("turns flat playlist entries into playable video links", async () => {
    const result = await listYoutubePlaylist("yt-dlp", "https://www.youtube.com/playlist?list=abc", 2, async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        entries: [
          { id: "aaa", title: "One", url: "https://www.youtube.com/watch?v=aaa" },
          { id: "bbb", title: "Two", url: "bbb" },
          { id: "ccc", title: "Three", url: "https://www.youtube.com/watch?v=ccc" },
        ],
      }),
    }));
    expect(result.truncated).toBe(true);
    expect(result.tracks).toEqual([
      {
        title: "One",
        artist: "",
        searchQuery: "https://www.youtube.com/watch?v=aaa",
        directUrl: "https://www.youtube.com/watch?v=aaa",
      },
      {
        title: "Two",
        artist: "",
        searchQuery: "https://www.youtube.com/watch?v=bbb",
        directUrl: "https://www.youtube.com/watch?v=bbb",
      },
    ]);
  });
});
