// The registry is a small JSON file that lists projects. A project's database can live anywhere: by default it is <dir>/project.db.
// Agents name a project by its alias (lowercase words joined by - or _); the UUID stays the internal identity and is what the Web UI's database keys use.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { UserError } from "./util/errors.js";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const ALIAS = /^[a-z0-9]+([-_][a-z0-9]+)*$/;

const ProjectEntry = z.object({
  alias: z.string().max(64).regex(ALIAS, "alias: lowercase words joined by - or _, e.g. my-project"),
  id: z.string().regex(UUID, "project id must be a UUID"),
  dir: z.string().refine((p) => path.isAbsolute(p), "dir must be an absolute path"),
  db: z.string().refine((p) => path.isAbsolute(p), "db must be an absolute path").optional(),
  // The Creator: the Claude Code session that created the project (its exact session id). Kept here, not in the project database, so a copied database never carries it.
  creator: z.object({ session_id: z.string().min(8).max(80), name: z.string().max(200).optional(), since: z.string() }).optional(),
});
const RegistryFile = z.object({ projects: z.array(ProjectEntry) });
export type ProjectEntry = z.infer<typeof ProjectEntry>;

export interface ResolvedProject {
  id: string;
  alias: string;
  dir: string;
  dbPath: string;
}

export class Registry {
  constructor(readonly file: string) {}

  list(): ProjectEntry[] {
    if (!fs.existsSync(this.file)) return [];
    const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
    const parsed = RegistryFile.safeParse(raw);
    if (!parsed.success) {
      if (JSON.stringify(raw).includes('"slug"')) throw new UserError(`${this.file} still lists projects by slug: run "node dist/migrate-uuid.js" once`);
      throw new UserError(`bad registry file ${this.file}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
    }
    return parsed.data.projects;
  }

  /** A project by alias (what agents use) or by id (what the Web UI uses). */
  get(ref: string): ResolvedProject {
    const hit = this.list().find((p) => p.alias === ref || p.id === ref);
    if (!hit) throw new UserError(`no registered project "${ref}"; projects are named by their alias`);
    return resolve(hit);
  }

  // Removes an entry whose database was never created (a seed that failed before its database existed).
  dropIfNoDatabase(id: string): boolean {
    const hit = this.list().find((p) => p.id === id);
    if (!hit || fs.existsSync(resolve(hit).dbPath)) return false;
    this.write(this.list().filter((p) => p.id !== id));
    return true;
  }

  add(entry: ProjectEntry): ResolvedProject {
    const parsed = ProjectEntry.parse(entry);
    const all = this.list();
    if (all.some((p) => p.id === parsed.id)) throw new UserError(`project ${parsed.id} is already registered`);
    if (all.some((p) => p.alias === parsed.alias)) throw new UserError(`alias ${parsed.alias} is already used by another project`);
    if (all.some((p) => p.dir === parsed.dir && (p.db ?? path.join(p.dir, "project.db")) === (parsed.db ?? path.join(parsed.dir, "project.db")))) {
      throw new UserError(`database ${parsed.db ?? path.join(parsed.dir, "project.db")} is already registered`);
    }
    all.push(parsed);
    this.write(all);
    return resolve(parsed);
  }

  /** Sets the Creator of a project (create_project, the migration, the Web UI's adopt button). */
  setCreator(ref: string, creator: { session_id: string; name?: string }): void {
    const all = this.list();
    const hit = all.find((p) => p.alias === ref || p.id === ref);
    if (!hit) throw new UserError(`no registered project "${ref}"`);
    if (creator.name && creator.name.trim().toLowerCase() === "page") throw new UserError("the name page is reserved: it is the Web UI page's own name in the by-human system of references");
    hit.creator = { session_id: creator.session_id, name: creator.name, since: new Date().toISOString() };
    this.write(all);
  }

  creatorOf(ref: string): ProjectEntry["creator"] | undefined {
    return this.list().find((p) => p.alias === ref || p.id === ref)?.creator;
  }

  /** Takes an entry out again (a project whose creation failed half-way). */
  remove(id: string): void {
    this.write(this.list().filter((p) => p.id !== id));
  }

  private write(projects: ProjectEntry[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ projects }, null, 2) + "\n");
  }
}

function resolve(p: ProjectEntry): ResolvedProject {
  return { id: p.id, alias: p.alias, dir: p.dir, dbPath: p.db ?? path.join(p.dir, "project.db") };
}
