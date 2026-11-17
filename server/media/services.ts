/**
 * The media/render providers of server/services.ts (the agent and MCP modules call these; they
 * check the asker's role on the cut first). Installed by registerMediaRoutes and
 * registerRenderRoutes (idempotent; a fake a test installed first is left alone).
 */
import { services, setMediaServices, type MediaServices } from "../services";
import { apiError, isUuid } from "../http";
import { renderFrameJpeg } from "../render/frame";
import { startRender } from "../render/queue";
import { getRenderRow, toRender } from "../render/rows";
import { getMediaRow, listMediaRows, toMedia } from "./rows";
import { mediaJpegBuffer } from "./thumbs";

export const mediaServices: MediaServices = {
  async listCutMedia(cutId) {
    if (!isUuid(cutId)) return [];
    return (await listMediaRows(cutId)).map(toMedia);
  },
  renderFrameJpeg(cutId, frame, opts) {
    return renderFrameJpeg(cutId, frame, { width: opts?.width, doc: opts?.doc });
  },
  async mediaFrameJpeg(mediaId, seconds, opts) {
    const m = isUuid(mediaId) ? await getMediaRow(mediaId.toLowerCase()) : null;
    if (!m) throw apiError(404, "No such media.", { code: "not_found" });
    const width = Math.max(32, Math.min(1920, Math.round(opts?.width ?? 640)));
    return mediaJpegBuffer(m, seconds, { width });
  },
  startRender(cutId, byEmail, req) {
    return startRender(cutId, byEmail, req);
  },
  async getRender(renderId) {
    const r = isUuid(renderId) ? await getRenderRow(renderId.toLowerCase()) : null;
    return r ? toRender(r) : null;
  },
};

/** install the providers unless some are installed already (ours, or a test's fake) */
export function installMediaServices(): void {
  if (services.available()) return;
  setMediaServices(mediaServices);
}
