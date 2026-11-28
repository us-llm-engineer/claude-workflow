// A UserError is a refusal the caller can fix: bad input, a rule in the database, or a missing row.
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

// SQLite raises constraint failures as "SQLITE_CONSTRAINT_*: <message>". Keep the human part only.
export function fromSqlite(err: unknown): never {
  if (err instanceof UserError) throw err;
  const e = err as { code?: string; message?: string };
  if (typeof e?.code === "string" && e.code.startsWith("SQLITE_CONSTRAINT")) {
    const msg = (e.message ?? "constraint failed").replace(/^[A-Z_]+: /, "");
    throw new UserError(msg);
  }
  throw err;
}
