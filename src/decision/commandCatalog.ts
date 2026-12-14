export interface CommandEntry {
  /** How the command is written, including placeholders. */
  usage: string;
  /** Other words that do the same thing. */
  aliases?: string[];
  description: string;
}

export interface CommandCategory {
  name: string;
  commands: CommandEntry[];
}

/**
 * Single list behind the DM help reply. New commands go here, never in the profile bio.
 */
export const COMMAND_CATEGORIES: CommandCategory[] = [
  {
    name: "Playback",
    commands: [
      { usage: "play <song>", description: "Play a song on Spotify. Sending the song name or a Spotify link alone does the same." },
      { usage: "liked songs", description: "Play your Spotify Liked Songs." },
      { usage: "skip", aliases: ["next"], description: "Skip the current song." },
      { usage: "previous", aliases: ["prev", "back"], description: "Go back to the previous song." },
      { usage: "pause", description: "Pause playback." },
      { usage: "resume", aliases: ["unpause"], description: "Resume playback." },
      { usage: "stop", description: "Stop playback (Spotify keeps its queue)." },
      { usage: "skip all", description: "Stop playback (clear the queue in the Spotify app)." },
      { usage: "now playing", aliases: ["np"], description: "Show the current song." },
    ],
  },
  {
    name: "Queue",
    commands: [
      { usage: "queue", aliases: ["q"], description: "List the Spotify queue." },
      { usage: "remove <number>", aliases: ["rm", "delete"], description: "Not available with Spotify; remove songs in the Spotify app." },
      { usage: "shuffle [on|off]", description: "Turn shuffle on or off." },
      { usage: "repeat [off|all|song]", aliases: ["loop"], description: "Set repeat." },
    ],
  },
  {
    name: "Voice",
    commands: [
      { usage: "join", aliases: ["rejoin"], description: "Leave and join your voice channel, keeping the current song and queue." },
      { usage: "join spam", aliases: ["spam join"], description: "Rejoin you right away every time I'm moved or disconnected, until I stay 5 seconds. Gives up after 2 minutes or 60 tries." },
      { usage: "join spam stop", aliases: ["stop join spam"], description: "Cancel join spam. leave and stop also cancel it." },
      { usage: "leave", aliases: ["disconnect", "dc"], description: "Leave the voice channel and pause Spotify." },
    ],
  },
  {
    name: "Sound",
    commands: [
      { usage: "eq", aliases: ["equalizer"], description: "Show bass, treble, and volume." },
      { usage: "bass", description: "Set bass from -10 to +10 dB." },
      { usage: "treble", description: "Set treble from -10 to +10 dB." },
      { usage: "volume", aliases: ["vol"], description: "Set volume from 0 to 100." },
    ],
  },
  {
    name: "Spotify",
    commands: [
      { usage: "status", aliases: ["spotify"], description: "Show the Spotify device, whether it is paired, and what is playing." },
    ],
  },
  {
    name: "Help",
    commands: [{ usage: "help", aliases: ["commands"], description: "Show this list." }],
  },
];

function commandLabel(command: CommandEntry): string {
  const names = [command.usage, ...(command.aliases ?? [])];
  return names.map((name) => `\`${name}\``).join(" / ");
}

export function formatHelpText(): string {
  const lines = [
    "Send a song name or a Spotify link while you are in a voice channel, or pick this bot in the Spotify app's device list.",
  ];
  for (const category of COMMAND_CATEGORIES) {
    lines.push("");
    lines.push(`**${category.name}**`);
    for (const command of category.commands) {
      lines.push(`• ${commandLabel(command)} — ${command.description}`);
    }
  }
  return lines.join("\n");
}
