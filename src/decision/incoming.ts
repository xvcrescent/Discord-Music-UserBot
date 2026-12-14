import { isUserAllowed } from "./allowlist.js";
import { parseDmCommand, type AudioAdjustment, type AudioBand } from "./commands.js";
import {
  DENY_TEXT,
  formatAmbiguousChoice,
  formatControlAsk,
  formatJoinAsk,
  formatRequestAsk,
  HELP_TEXT,
  NOT_IN_VOICE,
} from "./replies.js";
import { detectSpotifyTarget } from "./spotifyUrl.js";
import { classifyVoice, matchServerChoice, resolveControlTarget } from "./voiceLookup.js";
import {
  channelKey,
  type ControlName,
  type PendingChoice,
  type SpotifyTarget,
  type VoicePresence,
} from "../types.js";
import type { UnauthorizedBehavior } from "../config.js";

export interface DecideInput {
  authorId: string;
  ownerId: string;
  allowedUserIds: readonly string[];
  allowAnyone?: boolean;
  unauthorized: UnauthorizedBehavior;
  text: string;
  presences: readonly VoicePresence[];
  sessions: readonly VoicePresence[];
  pending: PendingChoice | null;
  now: number;
  pendingTtlMs: number;
  /** Set for voice-channel side chat: this channel is the target, not the sender's voice presence. */
  forcedPresence?: VoicePresence;
  /** The voice channel the bot is in right now, if any. Used by join/rejoin. */
  activeChannelKey?: string | null;
}

export type Decision =
  | { type: "ignore"; nextPending: PendingChoice | null }
  | { type: "reply"; text: string; nextPending: PendingChoice | null }
  | { type: "ask"; text: string; nextPending: PendingChoice }
  | { type: "status"; nextPending: PendingChoice | null }
  | {
      type: "control";
      name: ControlName;
      channelKey: string;
      positions?: number[];
      argument?: string;
      nextPending: PendingChoice | null;
    }
  | {
      type: "audio";
      band: AudioBand;
      adjustment: AudioAdjustment;
      nextPending: PendingChoice | null;
    }
  | {
      type: "enqueue";
      presence: VoicePresence;
      channelKey: string;
      query: string;
      spotify: SpotifyTarget | null;
      nextPending: null;
    }
  | {
      type: "join";
      presence: VoicePresence | null;
      /** "join spam": keep rejoining until the bot stays 5 seconds. */
      spam?: boolean;
      nextPending: PendingChoice | null;
    }
  | { type: "join-spam-stop"; nextPending: null };

function freshPending(pending: PendingChoice | null, now: number, ttl: number): PendingChoice | null {
  if (!pending) return null;
  if (now - pending.createdAt > ttl) return null;
  return pending;
}

function enqueue(presence: VoicePresence, query: string): Decision {
  return {
    type: "enqueue",
    presence,
    channelKey: channelKey(presence),
    query,
    spotify: detectSpotifyTarget(query),
    nextPending: null,
  };
}

function askForRequest(presences: readonly VoicePresence[], query: string, now: number): Decision {
  return {
    type: "ask",
    text: formatRequestAsk(presences, query),
    nextPending: { kind: "request", query, presences: [...presences], createdAt: now },
  };
}

function decideJoin(input: DecideInput, pending: PendingChoice | null, spam = false): Decision {
  const decision = decideJoinPlain(input, pending, spam);
  if (!spam) return decision;
  if (decision.type === "join") return { ...decision, spam: true };
  return decision;
}

function decideJoinPlain(input: DecideInput, pending: PendingChoice | null, spam: boolean): Decision {
  const same = input.activeChannelKey
    ? input.presences.find((presence) => channelKey(presence) === input.activeChannelKey)
    : undefined;
  if (same) return { type: "join", presence: same, nextPending: null };
  const voice = classifyVoice(input.presences);
  if (voice.status === "none") return { type: "join", presence: null, nextPending: pending?.kind === "request" ? pending : null };
  if (voice.status === "ambiguous") {
    return {
      type: "ask",
      text: formatJoinAsk(voice.presences),
      nextPending: { kind: "join", presences: [...voice.presences], createdAt: input.now, ...(spam ? { spam: true } : {}) },
    };
  }
  return { type: "join", presence: voice.presence, nextPending: pending?.kind === "request" ? pending : null };
}

/**
 * Pure DM decision: allowlist, command shape, and which mutual voice channel to use.
 * Playback and Spotify HTTP live outside this function.
 */
export function decideIncoming(input: DecideInput): Decision {
  if (!isUserAllowed(input.authorId, input.ownerId, input.allowedUserIds, input.allowAnyone === true)) {
    if (input.unauthorized === "reply") {
      return { type: "reply", text: DENY_TEXT, nextPending: null };
    }
    return { type: "ignore", nextPending: null };
  }

  const forced = input.forcedPresence;
  const pending = forced ? null : freshPending(input.pending, input.now, input.pendingTtlMs);
  const parsed = parseDmCommand(input.text);
  if (parsed.kind === "empty") return { type: "ignore", nextPending: pending };
  if (parsed.kind === "help") return { type: "reply", text: HELP_TEXT, nextPending: pending };
  if (parsed.kind === "status") return { type: "status", nextPending: pending };
  if (parsed.kind === "audio") {
    return {
      type: "audio",
      band: parsed.band,
      adjustment: parsed.adjustment,
      nextPending: pending,
    };
  }
  if (parsed.kind === "bare-play") {
    return {
      type: "reply",
      text: "Send a song name or a Spotify link after play. Send resume to continue what Spotify was playing.",
      nextPending: pending,
    };
  }
  if (parsed.kind === "join") return decideJoin(input, pending);
  if (parsed.kind === "join-spam") {
    if (parsed.action === "stop") return { type: "join-spam-stop", nextPending: null };
    if (forced) return { type: "join", presence: forced, spam: true, nextPending: null };
    return decideJoin(input, pending, true);
  }

  if (forced) {
    if (parsed.kind === "control") {
      return {
        type: "control",
        name: parsed.name,
        channelKey: channelKey(forced),
        positions: parsed.positions,
        argument: parsed.argument,
        nextPending: null,
      };
    }
    return enqueue(forced, parsed.query);
  }

  if (parsed.kind === "control") {
    const target = resolveControlTarget({ presences: input.presences, sessions: input.sessions });
    if (target.status === "none") {
      const text =
        parsed.name === "leave" ? "I'm not in a voice channel." : "Nothing is playing right now.";
      return { type: "reply", text, nextPending: pending?.kind === "request" ? pending : null };
    }
    if (target.status === "ambiguous") {
      return {
        type: "ask",
        text: formatControlAsk(parsed.name, target.presences),
        nextPending: {
          kind: "control",
          control: parsed.name,
          positions: parsed.positions,
          argument: parsed.argument,
          presences: target.presences,
          createdAt: input.now,
        },
      };
    }
    return {
      type: "control",
      name: parsed.name,
      channelKey: target.channelKey,
      positions: parsed.positions,
      argument: parsed.argument,
      nextPending: pending?.kind === "request" ? pending : null,
    };
  }

  if (pending && !parsed.explicitPlay) {
    const choice = matchServerChoice(parsed.query, pending.presences);
    if (choice.status === "ambiguous") {
      return {
        type: "reply",
        text: formatAmbiguousChoice(pending.presences),
        nextPending: pending,
      };
    }
    if (choice.status === "chosen") {
      if (pending.kind === "join") {
        return { type: "join", presence: choice.presence, nextPending: null, ...(pending.spam ? { spam: true } : {}) };
      }
      if (pending.kind === "control" && pending.control) {
        return {
          type: "control",
          name: pending.control,
          channelKey: channelKey(choice.presence),
          positions: pending.positions,
          argument: pending.argument,
          nextPending: null,
        };
      }
      if (pending.kind === "request" && pending.query) {
        return enqueue(choice.presence, pending.query);
      }
    }
  }

  const voice = classifyVoice(input.presences);
  if (voice.status === "none") return { type: "reply", text: NOT_IN_VOICE, nextPending: null };
  if (voice.status === "ambiguous") return askForRequest(voice.presences, parsed.query, input.now);
  return enqueue(voice.presence, parsed.query);
}
