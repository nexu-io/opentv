import path from 'node:path';
import { classifyDroppedFile } from '../../shared/asset-drop.ts';
import type { ComfyHistoryOutputItem } from './comfy-output.ts';
import { acceptsFrameMovie, selectVideoOutputs, textVideoSavers, type ComfyPromptOptions } from './comfy-workflow.ts';
import { localImageMime } from './local-image-format.ts';
import { validGifOutput, validateVideo } from './local-video-output.ts';
import type { LocalMediaOutput } from './local-video.ts';

function incompleteBatch() {
  return Object.assign(new Error('Incomplete local output batch'), { code: 'LOCAL_OUTPUT_INVALID' });
}

// A saver can report several files, and several savers can report the same file.
// Track both so neither a missing node nor a failed transfer renumbers later takes.
export function trackVideoBatch({ frameOutputs, preferGif, workflow }: ComfyPromptOptions, saved: ComfyHistoryOutputItem[]) {
  const sources = new Map<string, string[]>();
  const text = frameOutputs ? undefined : textVideoSavers(workflow, saved);
  const savers = frameOutputs ?? text;
  const single = frameOutputs?.checked.size === 1 ? [...frameOutputs.primary] : text?.single;
  const pending = new Set(frameOutputs?.confirmThumbnails);
  const remaining = new Set(saved.filter(item => item.nodeIds?.some(id => pending.has(id))));
  const canPreview = () => !pending.size && !remaining.size;

  function start(batch: ComfyHistoryOutputItem[]) {
    // Saved and temporary results are alternatives. Check only the batch being published.
    const temporary = batch !== saved;
    const gifs = temporary ? savers?.temporaryGifs : savers?.gifSavers;
    const movies = temporary ? savers?.temporaryMovies : savers?.movieSavers;
    const pendingGifs = new Set(gifs);
    const pendingPreviews = new Set(temporary ? frameOutputs?.temporaryPreviews : frameOutputs?.savedPreviews);
    const mixed = !!gifs?.size && !!movies && [...movies].some(id =>
      savers?.genericSavers.has(id) || savers?.dynamicSavers.has(id));
    const pendingMovies = new Set(movies && (temporary || movies.size > 1 || mixed) ? movies : []);
    let companionError: Error | undefined;
    let thumbnails = 0;
    let ambiguousStill = false;
    let leadingEmpty = false;

    function slot(item: ComfyHistoryOutputItem, candidate: boolean) {
      const { filename, format } = item;
      const mime = typeof format === 'string' ? format.split(';')[0].trim().toLowerCase() : '';
      const movie = classifyDroppedFile(filename)?.assetKind === 'video';
      const gif = !movie && (/\.gif$/i.test(filename) || mime === 'image/gif' || mime === 'video/gif');
      const declaredMovie = movie || (!gif && mime.startsWith('video/'));
      // A lone synthetic history key can identify one saver. A survivor of
      // a failed batch cannot, even if it is the only usable download.
      const synthetic = single && batch.length === 1 && (batch === saved || !saved.length) &&
        !item.nodeIds?.some(id => Object.hasOwn(workflow, id));
      const ids = synthetic ? single : item.nodeIds ?? [];
      const gifSaver = ids.some(id => gifs?.has(id));
      const gifSlot = gif || (gifSaver && !declaredMovie && (temporary || !path.extname(filename)) && candidate);
      const companion = gifSlot && batch === saved && !preferGif && saved.length > 1;
      const movieSlot = !gifSlot && candidate && (!frameOutputs || acceptsFrameMovie(frameOutputs, ids));

      function failed(error: Error) {
        if (!companion) return false;
        companionError ??= error;
        return true;
      }

      async function accept(buffer: Buffer, mimeType: string, url: string, signal?: AbortSignal) {
        if (declaredMovie && mimeType === 'image/gif') throw incompleteBatch();
        if ((gifSlot || mimeType === 'image/gif') && !(await validGifOutput(buffer, signal))) {
          const error = incompleteBatch();
          if (failed(error)) return false;
          throw error;
        }
        sources.set(url, ids);
        for (const id of ids) {
          const dynamic = savers?.dynamicSavers.has(id);
          pendingPreviews.delete(id);
          if (mimeType === 'image/gif') pendingGifs.delete(id);
          if (mimeType !== 'image/gif' || dynamic || savers?.genericSavers.has(id)) pendingMovies.delete(id);
        }
        return true;
      }

      function omitted(buffer: Buffer, first: boolean) {
        if (failed(incompleteBatch())) return true;
        if (gifSlot || (declaredMovie && buffer.length)) throw incompleteBatch();
        if (localImageMime(buffer)) {
          // An unlabelled still may enable a preview-only fallback. It cannot
          // prove a movie slot was a thumbnail alongside another saved movie.
          if (movieSlot && (!frameOutputs || ids.some(id => movies?.has(id)) ||
              !ids.some(id => frameOutputs.checked.has(id)))) ambiguousStill = true;
          thumbnails++;
          for (const id of ids) {
            if (savers?.genericSavers.has(id)) pendingMovies.delete(id);
            if (!candidate) pendingPreviews.delete(id);
            pending.delete(id);
          }
          remaining.delete(item);
        } else if (movieSlot && !buffer.length) {
          if (frameOutputs || !first) throw incompleteBatch();
          leadingEmpty = true;
        }
        return false;
      }
      return { failed, accept, omitted };
    }

    async function finish(outputs: LocalMediaOutput[], missing: Error | undefined, signal?: AbortSignal) {
      const confirmed = !!frameOutputs?.confirmThumbnails?.size && canPreview();
      const selected = selectVideoOutputs(outputs, frameOutputs, sources, preferGif, confirmed);
      if (missing) throw missing;
      // Selection moves the primary to the front. Dropping a stale movie is
      // safe only if no numbered take would move into its place.
      if (selected.length > 1 && selected.length < outputs.length) {
        const companions = outputs.filter(file => file !== selected[0]);
        if (selected.slice(1).some((file, i) => file !== companions[i])) throw incompleteBatch();
      }
      if (ambiguousStill && (!frameOutputs || selected.some(file => file.mimeType.startsWith('video/')))) throw incompleteBatch();
      if (leadingEmpty && outputs.some(file => file.mimeType === 'image/gif')) throw incompleteBatch();
      const loneMovie = selected.length === 1 && selected[0].mimeType.startsWith('video/');
      // Only a lone GIF beside one verified movie can fail without shifting later takes.
      if (companionError && (saved.length - thumbnails !== 2 || !loneMovie)) throw companionError;
      const missingGif = pendingGifs.size > 0;
      if (missingGif && (temporary || !loneMovie || gifs?.size !== 1)) throw incompleteBatch();
      // A missing preview cannot shift a lone primary, only numbered takes.
      if (pendingMovies.size || (selected.length > 1 && pendingPreviews.size)) throw incompleteBatch();
      if (preferGif === false || selected.length > 1 || companionError || missingGif) {
        for (const file of selected) if (file.mimeType.startsWith('video/')) await validateVideo(file.buffer, signal);
      }
      return selected;
    }
    return { slot, finish };
  }
  return { start, canPreview };
}
