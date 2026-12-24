import type { ServerKeyPathUpdate } from "./storage";
import type { ServerProfile } from "./types";

export interface LoginKeyEvent {
  updates: ServerKeyPathUpdate[];
  warnings: string[];
}

export const keyPathUpdater = (updates: ServerKeyPathUpdate[]) => {
  const paths = new Map<string, { primary?: ServerKeyPathUpdate; jump?: ServerKeyPathUpdate }>();
  for (const update of updates) {
    const entry = paths.get(update.serverId) ?? {};
    if (update.jumpHost) entry.jump = update;
    else entry.primary = update;
    paths.set(update.serverId, entry);
  }

  // A login can finish after the user edits a server or switches credentials.
  // Check each endpoint separately, including the snapshots in open tabs.
  const apply = <T extends Pick<ServerProfile, "host" | "port" | "username" | "authType" | "privateKeyPath">>(
    endpoint: T, update?: ServerKeyPathUpdate,
  ): T => {
    if (!update || endpoint.authType !== "key" || endpoint.privateKeyPath === update.privateKeyPath) return endpoint;
    const source = update.source;
    if (source && (source.host !== endpoint.host || source.port !== endpoint.port ||
      source.username !== endpoint.username || source.privateKeyPath !== endpoint.privateKeyPath)) return endpoint;
    return { ...endpoint, privateKeyPath: update.privateKeyPath };
  };

  return (server: ServerProfile): ServerProfile => {
    const entry = paths.get(server.id);
    if (!entry) return server;
    const primary = apply(server, entry.primary);
    const jump = server.jumpHost;
    if (!jump?.enabled) return primary;
    const jumpHost = apply(jump, entry.jump);
    return jumpHost === jump ? primary : { ...primary, jumpHost };
  };
};
