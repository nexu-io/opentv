import videoWarning from '../../shared/local-video-warning.json' with { type: 'json' };
import copy from '../../shared/local-video-errors.json' with { type: 'json' };
import { comfyPromptNodeLabel } from './comfy-output.ts';
import { localFailure, LocalVideoRequestError } from './local-diagnostics.ts';
import { prepareComfyVideoOutput, type ComfyObjectInfo } from './comfy-video-output.ts';
export { addComfyVideoOutput } from './comfy-video-output.ts';

export class LocalVideoError extends LocalVideoRequestError {
  readonly missingVideoNodes?: string[];
  readonly code: string;
  readonly status?: number;

  constructor(reason: keyof typeof copy, status?: number, label?: string) {
    super([label, status && 'HTTP ' + status, copy[reason]['en-US']].filter(Boolean).join(' · '));
    const missing = reason === 'node' || reason === 'model' || reason === 'endpoint' ? reason : undefined;
    const source = reason === 'node' || reason === 'endpoint' ? 'endpoint_unsupported'
      : reason === 'model' ? 'engine_not_ready' : reason === 'response' ? 'backend_response' : reason;
    this.code = 'local_video_' + source;
    this.status = status;
    if (reason === 'node' && label) this.missingVideoNodes = label.split(', ');
    localFailure(this, source, status, missing);
  }
}

export async function submitLocalVideo(url: string, init: RequestInit, request: typeof fetch = fetch) {
  init.signal?.throwIfAborted();
  let response: Response;
  try {
    response = await request(url, init);
  } catch (error) {
    init.signal?.throwIfAborted();
    if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) throw error;
    throw new LocalVideoError('connection_failed');
  }
  if (response.ok) return response;
  const status = response.status;
  if ((status === 400 || status === 422) && new URL(url).pathname.endsWith('/prompt')) {
    const body = await response.json().catch(error => {
      init.signal?.throwIfAborted();
      if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) throw error;
      return null;
    });
    init.signal?.throwIfAborted();
    throw new LocalVideoError('invalid_request', status, comfyPromptNodeLabel(body));
  }
  await response.body?.cancel();
  if (status === 404 || status === 405) {
    const route = new URL(url).pathname.endsWith('/prompt') ? '/prompt' : '/v1/videos';
    throw new LocalVideoError('endpoint', status, route);
  }
  if (status === 503) throw new LocalVideoError('engine_not_ready', status);
  if (status === 400 || status === 422) throw new LocalVideoError('invalid_request', status);
  throw new LocalVideoError('response', status);
}

async function discover(url: string, headers: Record<string, string>, signal?: AbortSignal, request: typeof fetch = fetch) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(3000);
  try {
    const response = await request(url, {
      method: 'GET', headers: { Accept: 'application/json', ...headers }, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    return await response.json() as unknown;
  } catch {
    // fail-open: older services can accept jobs without discovery.
    signal?.throwIfAborted();
    return;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function modelVariant(id: string) {
  const variant = /(?:^|[/\\_-])(?:minimax[-_])?h3[-_](fl2va|t2va|ref2va|image)(?:[._/\\-]|$)/i.exec(id)?.[1]?.toLowerCase();
  return variant === 't2va' ? 'fl2va' : variant;
}

export function builtInVideoVariant(model: string) {
  return /^local\/minimax-h3-(fl2va|ref2va)$/i.exec(model)?.[1]?.toLowerCase();
}

export function resolveVideoModel(ids: string[], requested: string, combo = false) {
  if (ids.includes(requested)) return requested;
  const variant = builtInVideoVariant(requested);
  if (!variant) return;
  const matches = ids.filter(id => modelVariant(id) === variant);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return;
  // An engine can advertise a generic alias or serve a default checkpoint.
  if (ids.length ? ids.some(id => !modelVariant(id)) : !combo) return;
  throw new LocalVideoError('model', undefined, 'MiniMax H3 ' + variant.toUpperCase());
}

export async function videoModelIds(v1: string, headers: Record<string, string>, signal?: AbortSignal) {
  const info = await discover(v1 + '/models', headers, signal);
  signal?.throwIfAborted();
  if (!record(info) || info.error || info.has_more || !Array.isArray(info.data)) return [];
  const ids: string[] = [];
  for (const item of info.data) {
    if (!record(item) || typeof item.id !== 'string' || !item.id.trim()) return [];
    ids.push(item.id.trim());
  }
  return ids;
}

function modelOptions(node: unknown, key: string) {
  if (!record(node) || !record(node.input)) return;
  const { required, optional } = node.input;
  const field = (record(required) && required[key]) || (record(optional) && optional[key]);
  if (!Array.isArray(field)) return;
  const choices = field[0] === 'COMBO' ? field[1]?.options : field[0];
  if (field[0] === 'STRING') return { freeText: true };
  // A dropdown entry that is not a string is not a checkpoint. Treat the
  // field as an empty list so it is not mistaken for an omitted model.
  if (Array.isArray(choices) && choices.some(value => typeof value !== 'string')) {
    return { choices: [], emptyList: true };
  }
  if (Array.isArray(choices) && choices.every(value => typeof value === 'string')) {
    // ComfyUI and FreeVideo dropdowns often include a blank placeholder.
    // That entry is not a checkpoint, and it should not hide the rest of the list.
    const listed = choices.filter(value => value.trim());
    // A list of only blank entries still means the loader advertised no checkpoints.
    // An empty list is different: the loader named no entries at all.
    return { choices: listed, emptyList: choices.length === 0 };
  }
}

const imageSlots = ['first_frame', 'last_frame', 'reference_image'] as const;
type ImageInputs = Record<typeof imageSlots[number], boolean> & { sharedFirst: boolean };

// A widget default in the UI does not supply a required input in an API prompt.
// The built-in sampler and single-node generator use different frame keys.
const commonInputs = [...imageSlots, 'model', 'prompt', 'width', 'height', 'fps', 'seed'];
const samplerInputs = new Set([...commonInputs, 'frames']);
const generatorInputs = new Set([...commonInputs, 'num_frames']);

function checkRequiredInputs(catalog: ComfyObjectInfo, generator: string) {
  const sampler = generator === 'MiniMaxH3Sampler';
  const supported = sampler ? samplerInputs : generatorInputs;
  const required = Object.keys(catalog[generator].input?.required ?? {});
  if (required.some(key => !supported.has(key))) throw new LocalVideoError('invalid_request', undefined, generator);
  if (sampler && Object.keys(catalog.MiniMaxH3Loader.input?.required ?? {}).some(key => key !== 'model_name')) {
    throw new LocalVideoError('invalid_request', undefined, 'MiniMaxH3Loader');
  }
}

function inputType(field: unknown[] | undefined) {
  const type = field?.[0];
  if (type !== 'COMFY_MATCHTYPE_V3') return type;
  // V3 MatchType accepts any connection unless its template narrows the allowed types.
  const options = field?.[1];
  const template = record(options) ? options.template : undefined;
  return record(template) && typeof template.allowed_types === 'string' ? template.allowed_types : '*';
}

function loaderModelSlot(catalog: ComfyObjectInfo) {
  const outputs = catalog.MiniMaxH3Loader.output;
  const input = catalog.MiniMaxH3Sampler.input;
  const model = inputType(input?.required?.model ?? input?.optional?.model);
  // Older catalogs omit socket types. Keep the original link unless both ends are known.
  if (!Array.isArray(outputs) || !outputs.length || outputs.some(type => typeof type !== 'string' || !type.trim()) ||
    typeof model !== 'string' || !model.trim()) return 0;
  const types = (value: string) => value.split(',').map(type => type.trim());
  const any = ['*', 'COMFY_MATCHTYPE_V3'];
  const accepted = types(model);
  if (accepted.some(type => any.includes(type))) return 0;
  const slot = outputs.findIndex(output => types(output).some(type => any.includes(type) || accepted.includes(type)));
  if (slot < 0) throw new LocalVideoError('invalid_request', undefined, 'MiniMaxH3Sampler');
  return slot;
}

function checkImageInputs(input: ComfyObjectInfo[string]['input'], images: ImageInputs) {
  const field = (name: string) => input?.required?.[name] ?? input?.optional?.[name];
  // Older catalogs may list only the checkpoint. Keep the legacy graph in that case.
  if (!imageSlots.some(field)) return { inputsKnown: !imageSlots.some(name => images[name]) };
  const acceptsImage = (name: string) => {
    const type = inputType(field(name));
    return typeof type === 'string' && type.split(',').some(t => ['IMAGE', '*'].includes(t.trim()));
  };
  // Only the canvas's duplicate Ref2VA input can use a single socket. Decide
  // per generator so a rejected candidate cannot change a later node's links.
  let omitImage: 'first_frame' | 'reference_image' | undefined;
  if (images.sharedFirst) {
    const first = acceptsImage('first_frame'), reference = acceptsImage('reference_image');
    if (first !== reference) omitImage = first ? 'reference_image' : 'first_frame';
  }
  for (const name of imageSlots) {
    const connected = images[name] && name !== omitImage;
    if (connected ? !acceptsImage(name) : input?.required?.[name]) {
      throw new LocalVideoError('invalid_request', undefined, name);
    }
  }
  return { inputsKnown: true, omitImage };
}

export async function comfyVideoPlan(base: string, headers: Record<string, string>, model: string, images?: ImageInputs, signal?: AbortSignal) {
  const info = await discover(base + '/object_info', headers, signal);
  signal?.throwIfAborted();
  const catalog = record(info) ? info : {};
  const keys = Object.keys(catalog);
  const known = keys.some(key => /^(?:MiniMaxH3|FreeVideo|LoadImage$|SaveVideo$|VHS_|KSampler$)/i.test(key)
    || (record(catalog[key]) && record(catalog[key].input)));
  const complete = record(info) && known && !('error' in info) && Object.values(info).every(record);
  const generators: (string | undefined)[] = keys.filter(key => /^(FreeVideoMiniMaxH3|FreeVideoGenerate|MiniMaxH3Generate)$/i.test(key));
  // The standard loader/sampler pair is also an option on servers with FreeVideo installed.
  if (!generators.length || (catalog.MiniMaxH3Loader && catalog.MiniMaxH3Sampler)) generators.push(undefined);

  // Keep the existing preference, but check the other graphs before reporting a missing node.
  // Only plan against this catalog. Never retry a submitted job.
  let firstError: LocalVideoError | undefined;
  let emptyMiss: LocalVideoError | undefined;
  let modelMiss: LocalVideoError | undefined;
  let missedModel = false;
  let blankMiss = false;
  let best: GeneratorPlan | undefined;
  const nodes = complete ? catalog as ComfyObjectInfo : undefined;
  for (const freeVideoNode of generators) {
    try {
      const candidate = planGenerator(nodes, freeVideoNode, model, images);
      // An empty dropdown advertised no checkpoint. Keep looking so a later
      // STRING field can still take the request, and reject if none can.
      if (candidate.choices && candidate.choices.length === 0) {
        // Do not record this as firstError. A later unlisted STRING field is
        // still eligible, and an earlier miss would skip it.
        const variant = builtInVideoVariant(model);
        emptyMiss ??= new LocalVideoError('model', undefined, variant ? 'MiniMax H3 ' + variant.toUpperCase() : undefined);
        // A list with no entries is a miss. A blank placeholder is not, so a
        // later generic dropdown can still take the request.
        if (candidate.emptyList) missedModel = true;
        else blankMiss = true;
        continue;
      }
      // A generator that declares a prompt and no image input cannot take
      // this request. Legacy catalogs that omit prompt metadata still can.
      if (candidate.missingImage && (firstError || missedModel || blankMiss)) continue;
      if (!model || (candidate.listed && candidate.inputsKnown)) return candidate.plan;
      if (!candidate.listed && (best || firstError || missedModel)) {
        // An excluded node's checkpoint list says nothing about another
        // generator that can accept the shared image with a STRING or default model.
        if (candidate.choices) continue;
        // A later STRING field or a generator with no model list can still
        // take the request after an earlier dropdown missed.
        // ComfyUI drops undeclared literals. Only a FreeVideo STRING field gets
        // the custom ID here. An unlisted standard loader uses its built-in default.
        if (!builtInVideoVariant(model) && !(freeVideoNode && candidate.freeText)) continue;
      }
      if (!best || preferGenerator(candidate, best)) best = candidate;
    } catch (error) {
      if (!(error instanceof LocalVideoError)) throw error;
      // A shared-image miss still blocks an unlisted fallback. A non-shared
      // miss should leave a later STRING field eligible.
      if (images?.sharedFirst || error.code !== 'local_video_engine_not_ready') firstError ??= error;
      else {
        modelMiss ??= error;
        missedModel = true;
      }
    }
  }
  if (best && !(images?.sharedFirst && firstError && !best.listed && best.choices)) return best.plan;
  throw firstError ?? modelMiss ?? emptyMiss;
}

type GeneratorPlan = ReturnType<typeof planGenerator>;

function preferGenerator(candidate: GeneratorPlan, current: GeneratorPlan) {
  if (candidate.inputsKnown !== current.inputsKnown) {
    // Prefer declared image links unless the dropdown excludes the model
    // and the other generator has a confirmed checkpoint.
    const declared = candidate.inputsKnown ? candidate : current;
    if (declared.choices && !declared.listed && (candidate.listed || current.listed)) return candidate.listed;
    return candidate.inputsKnown;
  }
  if (candidate.listed !== current.listed) return candidate.listed;
  if (!!candidate.freeText !== !!current.freeText) return !!candidate.freeText;
  return !candidate.choices && !!current.choices;
}

function planGenerator(catalog: ComfyObjectInfo | undefined, freeVideoNode: string | undefined,
  model: string, images?: ImageInputs) {
  const loader = freeVideoNode ?? 'MiniMaxH3Loader';
  const generator = freeVideoNode ?? 'MiniMaxH3Sampler';
  const output = prepareComfyVideoOutput(catalog ?? {}, generator);
  if (output.image < 0 && output.video < 0) throw new LocalVideoError('invalid_request');
  if (catalog) {
    const required = freeVideoNode ? [loader] : [loader, 'MiniMaxH3Sampler'];
    required.push(catalog.SaveVideo || output.image < 0 ? 'SaveVideo' : 'VHS_VideoCombine');
    if (images && imageSlots.some(name => images[name])) required.push('LoadImage');
    const missing = required.filter(key => !catalog[key]);
    if (missing.length) throw new LocalVideoError('node', undefined, missing.join(', '));
    if (images) checkRequiredInputs(catalog, generator);
  }
  const { inputsKnown, omitImage } = images ? checkImageInputs(catalog?.[generator]?.input, images) : { inputsKnown: true };
  if (output.image < 0 && !output.native) throw new LocalVideoError('node', undefined, 'SaveVideo');
  if (output.native && output.video < 0 && !catalog?.CreateVideo && !catalog?.VHS_VideoCombine) {
    throw new LocalVideoError('node', undefined, 'CreateVideo');
  }
  const { choices, freeText, emptyList } = modelOptions(catalog?.[loader], freeVideoNode ? 'model' : 'model_name') ?? {};
  const fallback = freeVideoNode ? model : model.includes('ref2va') ? 'minimax-h3-ref2va' : 'minimax-h3-fl2va';
  // A built-in fallback may appear in the dropdown even for an unrelated custom model.
  // An empty list means the loader advertised no checkpoint. Leave resolution
  // open so a later STRING field can still take the request.
  const match = choices?.length ? resolveVideoModel(choices, model, true) : undefined;
  // Check shared Ref2VA fallbacks even without a checkpoint list.
  // Legacy catalogs may omit all inputs except the checkpoint.
  const input = catalog?.[generator]?.input;
  const declaresPrompt = !!(input?.required?.prompt || input?.optional?.prompt);
  if (images && !inputsKnown && (match !== undefined || images.sharedFirst) && declaresPrompt) {
    throw new LocalVideoError('invalid_request', undefined, imageSlots.find(name => images[name]));
  }
  const missingImage = !!(images && imageSlots.some(name => images[name]) && !inputsKnown && declaresPrompt);
  const checkpoint = match ?? fallback;
  // Require a shared-image node's dropdown to include the proposed checkpoint.
  // Generic dropdown entries can leave model resolution inconclusive.
  if (images?.sharedFirst && inputsKnown && choices && !choices.includes(checkpoint)) {
    throw new LocalVideoError('model', undefined, 'MiniMax H3 REF2VA');
  }
  const modelSlot = catalog && images && !freeVideoNode ? loaderModelSlot(catalog) : 0;
  return { plan: { freeVideoNode, output, checkpoint, modelSlot, omitImage }, choices, freeText, emptyList, missingImage, listed: match !== undefined, inputsKnown };
}

export async function probeVideoNodes(base: string, headers: Record<string, string>, signal: AbortSignal) {
  try {
    // Checkpoints and image inputs depend on the job.
    await comfyVideoPlan(base, headers, '', undefined, signal);
  } catch (error) {
    if (!(error instanceof LocalVideoError) || !error.missingVideoNodes) throw error;
    const missingVideoNodes = error.missingVideoNodes;
    return { missingVideoNodes, message: missingVideoNodes.join(', ') + ' · ' + videoWarning['en-US'] };
  }
}
