import { extname } from 'node:path';
import { canonicalizeVideoMode } from '../../shared/model-capabilities.ts';
import { replicateBase, seedanceDurations, seedanceLite, seedanceRatios, seedanceResolutions, syncLip } from '../../shared/replicate.ts';
import type { ModelDescriptor } from '../../shared/types.ts';
import { hasReferenceMedia } from '../../shared/video-references.ts';
import { resolveMediaBinaries } from '../media/ffmpeg.ts';
import { validateMp4Buffer } from '../media/validate-mp4.ts';
import { editInputs } from './compatible-image.ts';
import { inspectSyncMedia, syncInput } from './lipsync.ts';
import { replicateOutput, replicateSeed, replicateSignal, startPrediction, uploadReplicate, waitPrediction } from './replicate.ts';
import type { VideoGenerationRequest } from './video-request.ts';
import { acceptedVideo, submitVideoOnce, videoForm, type VideoLookup, type VideoSubmissions } from './video-submission.ts';

type Options = VideoGenerationRequest & {
  model: string; descriptor: ModelDescriptor; baseUrl: string; apiKey: string; providerId: string; signal: AbortSignal;
};
type Prediction = Awaited<ReturnType<typeof startPrediction>>;
type Upload = Awaited<ReturnType<typeof uploadReplicate>>;

async function prepareSync(opts: Options, ffmpeg: string) {
  const { video, audio, syncBinding, signal } = opts;
  if (opts.mode !== 'lipsync' || !syncBinding || !opts.idempotencyKey || opts.image || opts.referenceImages?.length ||
      typeof video !== 'string' || extname(video).toLowerCase() !== '.mp4' ||
      typeof audio !== 'string' || extname(audio).toLowerCase() !== '.wav' || replicateSeed(opts.extraParams) !== undefined) {
    throw new Error('Confirm the Replicate destination and use one MP4 video and one WAV recording.');
  }
  const form = videoForm();
  const clip = await syncInput(form, 'video', video, ffmpeg, signal, 100_000_000);
  const voice = await syncInput(form, 'audio', audio, ffmpeg, signal, 100_000_000);
  return { input: { sync_mode: 'cut_off' }, ...form.payload(),
    spec: { syncBinding, resolution: clip.resolution, durationSec: Math.min(clip.duration, voice.duration) } };
}

async function prepareSeedance(opts: Options) {
  const mode = opts.image ? 'image-to-video' : 'text-to-video';
  const duration = opts.useModelDuration ? 5 : opts.duration ?? 5;
  const resolution = opts.useModelResolution ? '720p' : opts.resolution ?? '720p';
  const ratio = !opts.aspectRatio || opts.aspectRatio === 'auto' ? '16:9' : opts.aspectRatio;
  if ((opts.mode && canonicalizeVideoMode(opts.mode) !== mode) || !opts.prompt.trim() || opts.prompt.length > 4000 ||
      opts.video || opts.audio || opts.syncBinding || opts.referenceImages?.some(ref => !opts.image || ref !== opts.image) ||
      !seedanceRatios.includes(ratio) || !seedanceResolutions.includes(resolution) || !seedanceDurations.includes(duration)) {
    throw new Error('Check the Seedance prompt, duration, size and optional first frame.');
  }
  const form = videoForm();
  if (opts.image) {
    const { images: [frame] } = await editInputs([opts.image], false, opts.signal);
    if (!frame || typeof frame === 'string') throw new Error('Use a local Seedance first frame.');
    form.append('image', frame.buffer, 'image.' + frame.mimeType.slice(6), frame.mimeType);
  }
  // Seedance takes the frame's ratio in image-to-video mode.
  return { input: { prompt: opts.prompt, duration, resolution, fps: 24, seed: replicateSeed(opts.extraParams),
    ...(!opts.image && { aspect_ratio: ratio }) }, ...form.payload(), spec: { durationSec: duration, resolution } };
}

export async function generateReplicateVideo(request: Omit<Options, 'signal'> & { signal?: AbortSignal }, tasks: VideoSubmissions) {
  const signal = replicateSignal(request.signal);
  const opts = { ...request, signal };
  const { model, descriptor, providerId } = opts;
  const protocol = model === syncLip ? 'sync-lipsync' : 'replicate-video';
  if (!replicateBase(opts.baseUrl) || ![seedanceLite, syncLip].includes(model) || !opts.apiKey.trim() ||
      descriptor.id !== model || descriptor.providerId !== providerId || descriptor.compatible?.protocol !== protocol ||
      opts.lastImage || opts.generateAudio || opts.referenceReview || hasReferenceMedia(opts.references) || opts.outscale !== undefined) {
    throw new Error('Unsupported Replicate video configuration.');
  }
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg to validate Replicate videos.');
  const prepared = model === syncLip ? await prepareSync(opts, ffmpeg) : await prepareSeedance(opts);
  const fingerprint = JSON.stringify([model, prepared.input, prepared.identity]);
  const uploads: Upload[] = [];
  let initial: Prediction | undefined;
  const id = await submitVideoOnce(tasks, opts, protocol, fingerprint, async rejected => {
    const input: Record<string, unknown> = { ...prepared.input };
    let sent = false;
    try {
      signal.throwIfAborted();
      await opts.beforeDispatch?.(undefined, prepared.spec);
      for (const [name, file] of prepared.body) {
        signal.throwIfAborted();
        if (typeof file === 'string') throw new Error('Invalid Replicate upload.');
        const upload = await uploadReplicate(opts, file);
        uploads.push(upload);
        input[name] = upload.url;
      }
      signal.throwIfAborted();
      sent = true;
      initial = await startPrediction(opts, input, () => { sent = false; });
      return initial.id;
    } catch (error) {
      // Once a prediction might exist, never resubmit it or remove inputs it may still be reading.
      if (!sent) {
        rejected();
        await Promise.all(uploads.map(upload => upload.remove()));
      }
      throw error;
    }
  });
  return acceptedVideo(opts, tasks, protocol, id, signal, ctx => lookupReplicateVideo(ctx, id, ffmpeg, initial, uploads));
}

export async function lookupReplicateVideo(opts: VideoLookup, id: string, ffmpeg: string, initial?: Prediction, uploads: Upload[] = []) {
  const job = await waitPrediction(opts, id, initial);
  if (!job) return;
  await opts.update(job.ok ? 'succeeded' : 'failed');
  await Promise.all(uploads.map(upload => upload.remove()));
  if (!job.ok) {
    if (opts.once) return;
    const error = new Error('Replicate video prediction failed or was canceled.');
    opts.onTerminalError?.(error);
    throw error;
  }
  const bytes = await replicateOutput(job.output, 256 * 1024 * 1024, opts.signal);
  if (opts.model === syncLip) await inspectSyncMedia(bytes, '.mp4', 'output', ffmpeg, opts.signal);
  else await validateMp4Buffer(bytes, ffmpeg, opts.signal, false, { selfContained: true });
  return bytes;
}
