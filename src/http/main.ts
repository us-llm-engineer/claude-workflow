// Starts the local UI server on 127.0.0.1 and the deadline checker for every registered project.
import { buildApp } from "./app.js";
import { ensureByHumanSystem } from "../store/human-refs-qr.js";
import { loadConfig } from "../config.js";
import { ProjectHub } from "../project.js";
import { Registry } from "../registry.js";
import { ChannelSender } from "../channel/sender.js";
import { channelSignal } from "../store/store.js";
import { busFor } from "./change-bus.js";
import { wakeDelivery } from "../store/observability.js";
import { drainSpools } from "../store/qr-spool.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const hub = new ProjectHub(new Registry(cfg.registry));
  const app = buildApp({ port: cfg.port, hub, guardHumanRoutes: true });
  const sender = new ChannelSender(hub);
  // No idle loops: a write to any project database wakes the subscribers through the file-change bus.
  const bus = busFor(hub);
  channelSignal.on("queued", () => void sender.tick());
  sender.start(bus);
  await app.listen({ host: cfg.host, port: cfg.port });
  // The alert timers start only once the server answers: an alert raised by the boot pass (a deadline that passed while the server was down) is fetched by the delivery daemon, which wakes on a
  // write and finds nothing listening if it is raised earlier (live defect 2026-11-16: the first escalation sat undelivered). One wake after listening also drains anything left pending.
  // The by-human system of references: a project that already has a Creator gets its system once. It runs AFTER the server answers, one project per turn of the
  // event loop: creating a system runs a script that takes seconds under load, and a boot step must never delay the health check (live defect 2026-11-23: the first deploy of this
  // release failed its 20 s check and rolled back to a build that refuses the migrated schema). ensureByHumanSystem does nothing when the system exists and refuses a project with no Creator.
  void (async () => {
    for (const p of hub.registry.list()) {
      if (!hub.registry.creatorOf(p.alias)) continue;
      await new Promise<void>((r) => { setImmediate(r); });
      try { const s = ensureByHumanSystem({ alias: p.alias, id: p.id, dir: hub.registry.get(p.alias).dir, hasCreator: true }); if (s.created) console.log(`[by-human] ${p.alias}: system of references created at ${s.dir}`); }
      catch (e) { console.error(`[by-human] ${p.alias}: not created (${(e as Error).message})`); }
    }
  })();
  wakeDelivery();
  // Pushes that qr kept while this server was down (its spool): replayed once, now that the server answers. qr drains the rest on its own next touch.
  void drainSpools((id, route, body) => app.inject({ method: "POST", url: `/api/projects/${id}/observe/${route}?subscribed=1`, headers: { host: `127.0.0.1:${cfg.port}`, origin: `http://127.0.0.1:${cfg.port}`, "content-type": "application/json" }, payload: JSON.stringify(body) }),
    new Set(hub.registry.list().map((p) => p.id))).then((r) => { if (r.files) console.log(`[qr] spool: ${r.replayed} replayed, ${r.dropped} dropped, ${r.kept} kept`); }).catch(() => { /* the next start tries again */ });
  console.log(`claude-workflow on http://127.0.0.1:${cfg.port}  (registry: ${cfg.registry})`);
  const stop = async () => {
    bus.close(); sender.stop();
    await app.close();
    hub.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
