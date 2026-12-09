import type { ServerProfile } from "../types";

type MessageLink = { kind: "web"; url: string } | { kind: "remote"; path: string };
type SshAddress = Pick<ServerProfile, "host" | "port" | "username">;

export function parseMessageLink(href: string, server: SshAddress): MessageLink | undefined {
  const link = href.trim();
  if (!link || link.startsWith("#")) return;

  try {
    if (/^https?:\/\//i.test(link) || link.startsWith("//")) {
      const url = new URL(link.startsWith("//") ? `https:${link}` : link);
      return { kind: "web", url: url.href };
    }

    let path = link.split(/[?#]/, 1)[0];
    if (/^[a-z][a-z\d+.-]*:/i.test(link)) {
      const url = new URL(link);
      if (url.protocol === "file:") {
        if (url.hostname) return;
      } else if (url.protocol === "sftp:" || url.protocol === "ssh:") {
        const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        const serverHost = server.host.replace(/^\[|\]$/g, "").toLowerCase();
        if (hostname !== serverHost || Number(url.port || 22) !== server.port
          || (url.username && decodeURIComponent(url.username) !== server.username) || url.password) return;
      } else {
        return;
      }
      path = url.pathname || "/";
    }

    path = decodeURIComponent(path);
    if (!path || /[\u0000-\u001f\u007f\\]/.test(path) || /^\/?[a-z]:\//i.test(path)) return;
    return { kind: "remote", path };
  } catch {
    return;
  }
}
