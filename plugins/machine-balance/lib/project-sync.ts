// Missing checkouts are provisioned using BB's own managed Git clone, not by
// copying a checkout (which could contain credentials or unpushed changes).
export function canCloneRemote(remote: string | null | undefined): boolean {
  if (!remote || /[\x00-\x20]/.test(remote)) return false;
  // A conventional Git SSH remote. No shell interpolation or remote override.
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+$/.test(remote)) return true;
  try {
    const url = new URL(remote);
    return (url.protocol === "https:" || url.protocol === "ssh:") &&
      url.hostname !== "" && url.pathname.length > 1 &&
      url.password === "" && url.search === "" && url.hash === "" &&
      (url.protocol === "ssh:" || url.username === "");
  } catch {
    return false;
  }
}

export const SYNC_FAILURE_COOLDOWN_MS = 5 * 60_000;
