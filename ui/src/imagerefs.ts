// The pictures of a Work item's sources. A picture is never pinned on a Work item: it is a sub-reading of a SOURCE (a prompt or interview of the human,
// derived from the transcript, or a web page, chosen by the Creator). The section sits under the atomic tasks, beside the Reading references, and exists only when the
// item's tasks cite a source; the pictures are fetched when it is opened, from a read-only route that re-reads the original and checks its hash. Every string goes in as text.
import { api, el, snack } from "./dom.js";
import { projectApi, state, type WorkNode } from "./store.js";
import { readState, sizeOf, type Reader } from "./imagerefs-model.js";

interface Row { source: string; kind?: string; title?: string; media_type?: string; bytes?: number; sha256?: string; image?: string; readers?: Reader[]; error?: string }
const KIND: Record<string, string> = { "human-prompt": "a prompt of the human", "human-interview": "an interview answer of the human", web: "a web page (chosen by the Creator)" };

export function imageRefsSection(n: WorkNode): HTMLElement | null {
  if (!n.image_count) return null;   // its tasks cite no source: no section, no empty heading
  const body = el("div", { class: "img-list" }, el("p", { class: "meta" }, "Open to list the pictures of the sources this item's Reading references cite."));
  const count = el("span", { class: "steps-count" }, "…");
  const box = el("details", { class: "images", "data-node": n.key }, el("summary", {}, el("span", { class: "steps-label" }, "PICTURES OF ITS SOURCES"), count), body);
  let loaded = false;
  box.addEventListener("toggle", () => {
    if (!box.open || loaded || !state.slug) return; loaded = true;
    void api<Row[]>(projectApi(`/nodes/${encodeURIComponent(n.key)}/image-references`)).then((rows) => {
      const pics = rows.filter((r) => !r.error); count.textContent = String(pics.length);
      if (!rows.length) { body.replaceChildren(el("p", { class: "meta" }, "The cited sources hold no picture.")); return; }
      body.replaceChildren(...rows.map((r) => {
        if (r.error) return el("div", { class: "img-broken" }, `Source ${r.source}: its pictures cannot be listed (${r.error}).`);
        const img = el("img", { class: "img-thumb", src: projectApi(r.image!), alt: r.title ?? "", loading: "lazy" });
        img.addEventListener("error", () => { img.replaceWith(el("div", { class: "img-broken" }, "The original of this picture can no longer be read (the source changed).")); });
        return el("figure", { class: "img-card" }, img, el("figcaption", {}, el("strong", {}, r.title ?? ""),
          el("p", { class: "meta" }, `Source ${r.source}: ${KIND[r.kind ?? ""] ?? r.kind ?? ""}`),
          el("p", { class: "meta" }, `${(r.media_type ?? "").replace("image/", "").toUpperCase()} · ${sizeOf(r.bytes ?? 0)}`),
          el("p", { class: "meta" }, `${readState(r.readers ?? [])}. Every reader looks at it on its first read of the source.`)));
      }));
    }).catch((e: Error) => { loaded = false; snack(e.message, { error: true }); });
  });
  box.addEventListener("click", (e) => e.stopPropagation());
  return box;
}
