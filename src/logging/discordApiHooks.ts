import diagnosticsChannel from "node:diagnostics_channel";
import { createRequire } from "node:module";
import {
  ApiLogWriter,
  classifySocket,
  gatewayOpcodeName,
  isDiscordHost,
  sanitizeRoute,
  voiceOpcodeName,
} from "./apiLog.js";

interface UndiciRequestInfo {
  origin?: string | URL;
  path?: string;
  method?: string;
}

interface PendingRest {
  method: string;
  route: string;
  startedAt: number;
}

function hostOf(origin: string | URL | undefined): string {
  if (!origin) return "";
  try {
    return new URL(String(origin)).hostname;
  } catch {
    return "";
  }
}

/**
 * Logs every HTTP request Node's fetch/undici sends to Discord. @discordjs/rest (used by
 * the selfbot library) and the bot's own fetch calls both go through undici, which
 * publishes these diagnostics channels. Only method, origin, and path are read; headers
 * and bodies are never touched.
 */
export function installRestHook(writer: ApiLogWriter, options: { extraHosts?: string[] } = {}): () => void {
  const extra = new Set((options.extraHosts ?? []).map((host) => host.toLowerCase()));
  const isDiscord = (host: string) => isDiscordHost(host) || extra.has(host.toLowerCase());
  const pending = new WeakMap<object, PendingRest>();

  const onCreate = (message: unknown) => {
    try {
      const request = (message as { request?: UndiciRequestInfo }).request;
      if (!request || !isDiscord(hostOf(request.origin))) return;
      pending.set(request as object, {
        method: (request.method ?? "GET").toUpperCase(),
        route: sanitizeRoute(request.path ?? "/"),
        startedAt: Date.now(),
      });
    } catch {
      // never throw from a diagnostics subscriber
    }
  };

  const finish = (message: unknown, status: number | null, note?: string) => {
    try {
      const request = (message as { request?: UndiciRequestInfo }).request;
      if (!request) return;
      const entry = pending.get(request as object);
      if (!entry) return;
      pending.delete(request as object);
      writer.record({
        type: "REST",
        method: entry.method,
        target: entry.route,
        status,
        durationMs: Date.now() - entry.startedAt,
        note,
      });
    } catch {
      // ignore
    }
  };

  const onHeaders = (message: unknown) => {
    const status = (message as { response?: { statusCode?: number } }).response?.statusCode;
    finish(message, typeof status === "number" ? status : null);
  };
  const onError = (message: unknown) => {
    const error = (message as { error?: { code?: string; name?: string } }).error;
    const code = error?.code ?? error?.name;
    finish(message, null, code ? `network error ${code}` : "network error");
  };

  diagnosticsChannel.subscribe("undici:request:create", onCreate);
  diagnosticsChannel.subscribe("undici:request:headers", onHeaders);
  diagnosticsChannel.subscribe("undici:request:error", onError);
  return () => {
    diagnosticsChannel.unsubscribe("undici:request:create", onCreate);
    diagnosticsChannel.unsubscribe("undici:request:headers", onHeaders);
    diagnosticsChannel.unsubscribe("undici:request:error", onError);
  };
}

type SendFn = (this: unknown, data: unknown, ...rest: unknown[]) => unknown;

/**
 * Wraps WebSocket.prototype.send on the `ws` package the selfbot uses for the main
 * gateway and the voice gateway. Only the opcode and host are logged.
 */
export function installGatewayHook(writer: ApiLogWriter): { uninstall: () => void; installed: boolean } {
  const require = createRequire(import.meta.url);
  let WebSocketClass: { prototype: { send: SendFn } };
  try {
    WebSocketClass = require("ws") as { prototype: { send: SendFn } };
  } catch {
    return { uninstall: () => undefined, installed: false };
  }
  const proto = WebSocketClass.prototype as { send: SendFn; __apiLogPatched?: boolean };
  if (proto.__apiLogPatched) return { uninstall: () => undefined, installed: true };
  const original = proto.send;
  const patched: SendFn = function (this: unknown, data: unknown, ...rest: unknown[]) {
    try {
      const socket = classifySocket((this as { url?: string }).url);
      if (socket) {
        writer.record({
          type: socket.type,
          method: socket.type === "GATEWAY" ? gatewayOpcodeName(data) : voiceOpcodeName(data),
          target: socket.host,
          status: null,
          durationMs: null,
        });
      }
    } catch {
      // never break a send
    }
    return original.call(this, data, ...rest);
  };
  proto.send = patched;
  proto.__apiLogPatched = true;
  const uninstall = () => {
    if (proto.send === patched) {
      proto.send = original;
      proto.__apiLogPatched = false;
    }
  };
  return { uninstall, installed: true };
}
