// Web pictures for agents. attach_image_reference and list_image_references are dropped: a picture is never pinned on
// a Work item. Prompt and interview pictures are derived from the transcript; only a WEB source takes chosen pictures, and only the Creator chooses them.
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProjectHub } from "../project.js";
import { sourceOf } from "../store/qr-confirm.js";
import { WEB_PICTURE_LIMITS, WebPictureStore } from "../store/web-pictures.js";
import { UserError } from "../util/errors.js";
import { callingSession, makeTool, project } from "./kit.js";

export function registerWebPictureTools(server: McpServer, hub: ProjectHub, agentLabel: string): void {
  const tool = makeTool(server, hub, agentLabel);

  tool("attach_web_img_reference",
    `Attach pictures of a WEB source (Creator only). A picture is a sub-reading of its source: every reader must look at all of them on its first read of that source. Prompt and interview pictures are NOT chosen here: they are derived from the transcript. Each address is checked before anything is accepted, all or nothing: the page is fetched NOW (it must answer), the address must name a picture the page holds (img src, srcset, lazy data-src or data-srcset, picture source, noscript img, og:image or link image_src; written as on the page or absolute, resolved against the page address), the picture is fetched and its bytes checked (type, size, pixels), and the same picture (the same bytes, for example two srcset sizes that are one file, or one URL twice) is refused when it is already attached to the source or given twice. At most ${WEB_PICTURE_LIMITS.perCall} per call and ${WEB_PICTURE_LIMITS.perSource} per source.`,
    { project, source_id: z.string().min(1).max(300).describe("the qr source name of a registered web source (the DOC part of its DOC~UUID extractions)"),
      list_of_img_addresses: z.array(z.string().min(1).max(2000)).min(1).max(WEB_PICTURE_LIMITS.perCall).describe("each picture's address as the page writes it (src, a srcset URL, data-src, og:image content), relative or absolute") },
    async (a, s) => {
      const creator = hub.registry.creatorOf(a.project), caller = callingSession();
      if (!creator || !caller || caller !== creator.session_id) throw new UserError("only the Creator attaches pictures to a web source. Why: it decides what every reader of the source must look at. What to do: ask the Creator through an open question.");
      const src = sourceOf(String(a.source_id).trim().replace(/~.*$/, ""));
      if (!src) throw new UserError(`no system of references this project subscribes to has a source named ${a.source_id} (qr source list)`);
      const rows = await new WebPictureStore(s).attach(src, a.list_of_img_addresses, caller);
      return { source: src.doc, page: src.address, attached: rows.map((r) => ({ id: r.id, address: r.img_address, found_as: r.found_as, fetched: r.fetched_url, media_type: r.media_type, size: `${r.width}x${r.height}`, bytes: r.bytes, sha256: r.sha256 })),
        note: "Every reader now looks at these pictures on its first read of this source (per session), through qr_media_source_copy and then Read." };
    });
}
