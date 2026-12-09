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
 * Single list behind the DM help reply and the Discord profile bio.
 * When a command is added, add it here so both stay in sync.
 */
export const COMMAND_CATEGORIES: CommandCategory[] = [
  {
    name: "Playback",
    commands: [
      { usage: "play <song>", description: "Play a song. Sending the song name alone does the same." },
      { usage: "liked songs", description: "Play your Spotify Liked Songs." },
      { usage: "skip", aliases: ["next"], description: "Skip the current song." },
      { usage: "pause", description: "Pause playback." },
      { usage: "resume", aliases: ["unpause"], description: "Resume playback." },
      { usage: "stop", description: "Stop playback and clear the queue." },
      { usage: "skip all", description: "Skip the current song and clear the queue." },
    ],
  },
  {
    name: "Queue",
    commands: [
      { usage: "queue", aliases: ["q"], description: "List the queue." },
      { usage: "remove <number>", aliases: ["rm", "delete"], description: "Remove songs by their queue numbers." },
    ],
  },
  {
    name: "Voice",
    commands: [
      { usage: "join", aliases: ["rejoin"], description: "Leave and join your voice channel, keeping the current song and queue." },
      { usage: "leave", aliases: ["disconnect", "dc"], description: "Leave the voice channel." },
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
    "Send a song name, or a Spotify or YouTube link, while you are in a voice channel.",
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

export function formatBioText(): string {
  const blocks = COMMAND_CATEGORIES.map((category) => {
    const lines = category.commands.map((command) => `• \`${command.usage}\``);
    return `**${category.name}**\n${lines.join("\n")}`;
  });
  return blocks.join("\n\n");
}
