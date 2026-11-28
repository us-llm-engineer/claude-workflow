// Image references on a Work item, the pure part: how the read state of a picture is told to the human.
export interface Reader { reader: string; state: string; at?: string }
export function readState(readers: Reader[]): string {
  const read = readers.filter((r) => r.state === "read").length, copied = readers.filter((r) => r.state === "copied").length, stale = readers.filter((r) => r.state === "obsolete").length;
  const parts = [read ? `read by ${read} session${read === 1 ? "" : "s"}` : "", copied ? `copied by ${copied}, waiting for its Read` : "", stale ? `${stale} read again needed after a compaction` : ""].filter(Boolean);
  return parts.length ? parts.join("; ") : "not read yet";
}
export const sizeOf = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);
