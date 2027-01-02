import { readFile } from 'node:fs/promises';
import { win32 } from 'node:path';
import { NodeValidationError, validationMessage } from '../../shared/node-validation.ts';
import type { ComfyHistoryOutputItem } from './comfy-output.ts';
import type { LocalGenerationResult, LocalVideoGenerationOptions } from './local-video.ts';

export type VideoFrameInputs = Pick<LocalVideoGenerationOptions, 'image' | 'lastImage' | 'referenceImages' | 'preferGif'>;
type ComfyNode = { class_type: string; inputs: Record<string, unknown> };
type Graph = Record<string, ComfyNode>;
export type PreparedImageWorkflow = { graph?: Graph; referenceCount: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isGraph(value: unknown): value is Graph {
  return isRecord(value) && Object.keys(value).length > 0 && Object.values(value).every(node =>
    isRecord(node) && typeof node.class_type === 'string' && node.class_type.trim() && isRecord(node.inputs));
}

async function readGraph(spec: string, setting: string, numbers?: Record<string, number>): Promise<Graph> {
  let graph: unknown;
  try {
    const text = spec.startsWith('{') ? spec : await readFile(spec, 'utf8');
    // Legacy video templates allow bare numeric tokens. Preserve quotes around string inputs.
    const json = text.replace(/^\uFEFF/, '');
    graph = JSON.parse(numbers ? json.replace(placeholder, (token, key) =>
      Object.hasOwn(numbers, key) ? String(numbers[key]) : token) : json);
  } catch {
    // Filesystem and JSON errors can include local paths or fragments of a private workflow.
    throw new NodeValidationError(`Cannot read ${setting}. Provide a readable ComfyUI API JSON file or inline JSON.`);
  }
  if (!isGraph(graph)) throw new NodeValidationError(`Export ${setting} in ComfyUI API format with class_type and inputs per node.`);
  return graph;
}

const placeholder = /\{\{([A-Z0-9_]+)\}\}/g;

function isFrameField(key: string, node: string) {
  // These loaders read only image. Extra fields can point at a different file.
  if (node === 'LoadImage' || node === 'VHS_LoadImagePath') return key === 'image';
  // Custom nodes use both source_image and firstFrameImage, sometimes numbered.
  const field = key.toLowerCase().replace(/[_ -]/g, '').replace(/\d+$/, '');
  // Save nodes can use the same filename fields for their output.
  if (/^(?:file(?:name|path)s?|paths?)$/.test(field)) return !/save|export|output|writer|preview|combine/i.test(node);
  if (/^(?:start|end|refs?|references?)$/.test(field)) return true;
  const input = field.replace(/^(?:start|end|first|last|input|reference|ref|source|target|init)/, '');
  return /^(?:frames?|(?:frame)?images?)(?:batch|paths?|list|files?|names?)?$/.test(input);
}

function frameSlot(value: string, node: string) {
  // VideoHelperSuite strips pasted whitespace and double quotes before lookup.
  if (node === 'VHS_LoadImagePath') value = value.trim().replace(/^"|"$/g, '');
  const path = value.replace(/ \[input\]$/, '');
  // LoadImage resolves relative names under the input directory. An extra
  // folder could silently select an older image with the same assigned name.
  const absolute = win32.isAbsolute(path);
  if (node === 'LoadImage' && !absolute) return path.replace(/^(?:\.[\\/]+)+/, '');
  // Compare only the filename. Resolving the path on the Studio host would
  // lose parent segments and use the wrong working directory for remote engines.
  const parts = path.split(/[\\/]/);
  const filename = parts.pop()!;
  if (parts.includes('..')) return '';
  // Keep relative folders with interior spaces, but reject URLs and prose
  // prepended to a rooted path. The engine can use either slash direction.
  if (!absolute && parts.some(dir => dir !== dir.trim() || dir.includes(':'))) return '';
  return filename;
}

const stringNodes = new Set(['PrimitiveString', 'PrimitiveStringMultiline', 'StringConcatenate', 'StringTrim']);

function frameLiterals(graph: Graph) {
  // Only follow output zero of known string nodes. An in-progress lookup
  // resolves to undefined on a cycle, and shared inputs are read once.
  const cache = new Map<string, string | undefined>();
  function read(value: unknown, depth = 0): string | undefined {
    if (!Array.isArray(value)) {
      const literal = isRecord(value) ? value.__value__ : value;
      if (typeof literal !== 'string') return;
      // Binding happens before concatenation. Two fragments that only form a
      // placeholder after joining will never receive an upload name.
      return literal.replace(/\{\{[A-Z0-9_]+\}\}|[{}]/g, part => part.length === 1 ? '_' : part);
    }
    const [id, output] = value;
    if (value.length !== 2 || typeof id !== 'string' || output !== 0) return;
    if (cache.has(id)) return cache.get(id);
    const node = graph[id];
    if (!node || !stringNodes.has(node.class_type) || depth >= 256) return;
    cache.set(id, undefined);
    const { inputs } = node;
    let result: string | undefined;
    if (node.class_type === 'StringConcatenate') {
      const a = read(inputs.string_a, depth + 1);
      const b = read(inputs.string_b, depth + 1);
      const delimiter = read(inputs.delimiter, depth + 1);
      // Repeatedly joining a node with itself can expand a tiny graph exponentially.
      if (a !== undefined && b !== undefined && delimiter !== undefined && a.length + b.length + delimiter.length <= 32768) {
        result = a + delimiter + b;
      }
    } else if (node.class_type === 'StringTrim') {
      const text = read(inputs.string, depth + 1);
      const mode = read(inputs.mode, depth + 1);
      if (text !== undefined && (mode === 'Both' || mode === 'Left' || mode === 'Right')) {
        // Python str.strip includes the ASCII separators and leaves a BOM intact.
        const whitespace = /[\p{White_Space}\x1c-\x1f]/u;
        let start = 0, end = text.length;
        if (mode !== 'Right') while (start < end && whitespace.test(text[start])) start++;
        if (mode !== 'Left') while (end > start && whitespace.test(text[end - 1])) end--;
        result = text.slice(start, end);
      }
    } else result = read(inputs.value, depth + 1);
    cache.set(id, result);
    return result;
  }
  return (value: unknown) => Array.isArray(value) ? read(value) : isRecord(value) ? value.__value__ : value;
}

function knownBoolean(graph: Graph, value: unknown): boolean | undefined {
  const cache = new Map<string, boolean | undefined>();
  function read(input: unknown, depth: number): boolean | undefined {
    const seen = new Set<string>();
    while (Array.isArray(input)) {
      const [id, slot] = input;
      if (input.length !== 2 || typeof id !== 'string' || slot !== 0 || seen.has(id)) return;
      const node = graph[id];
      if (node?.class_type === 'ComfySwitchNode') {
        if (cache.has(id)) return cache.get(id);
        if (depth >= 256) return;
        // A cycle or a runtime selector is unknown. Only visit the selected branch.
        cache.set(id, undefined);
        const { inputs } = node;
        const selected = read(inputs.switch, depth + 1);
        if (selected === undefined) return;
        const result = read(selected ? inputs.on_true : inputs.on_false, depth + 1);
        cache.set(id, result);
        return result;
      }
      if (node?.class_type !== 'PrimitiveBoolean') return;
      seen.add(id);
      input = node.inputs.value;
    }
    const literal = isRecord(input) ? input.__value__ : input;
    return typeof literal === 'boolean' ? literal : undefined;
  }
  return read(value, 0);
}

// Each saver must supply its own frames. A separate preview or another movie
// cannot satisfy a missing input, even if both are in the same history entry.
const priorities = ['movie', 'custom', 'gif', 'generic', 'temporaryMovie', 'temporaryGif', 'animation'] as const;
type OutputKind = typeof priorities[number];
export type ComfyPromptOptions = {
  baseUrl: string;
  apiKey?: string;
  workflow: Record<string, unknown>;
  preferImages?: boolean;
  frameOutputs?: FrameOutputs;
  preferGif?: boolean;
  signal?: AbortSignal;
  onProgress?: (status: string) => void | Promise<void>;
};

type FrameOutputs = {
  forHistory?: (items: ComfyHistoryOutputItem[]) => FrameOutputs | undefined;
  primary: Set<string>;
  checked: Map<string, boolean | undefined>;
  requireMovie: boolean;
  savedPreviews: ReadonlySet<string>;
  temporaryPreviews: ReadonlySet<string>;
  temporaryMovies: ReadonlySet<string>;
  temporaryGifs: ReadonlySet<string>;
  gifSavers: ReadonlySet<string>;
  movieSavers: ReadonlySet<string>;
  genericSavers: ReadonlySet<string>;
  dynamicSavers: ReadonlySet<string>;
  confirmThumbnails?: Set<string>;
  fallbackGifs?: Set<string>;
};

const gifName = /^(?:(?:save|export)[ _-]?(?:animated[ _-]?)?gif|gif[ _-]?(?:saver|writer|exporter))$/i;
const movieName = /video|movie|mp4|webm|mkv/i;

function outputKind(node: ComfyNode, format: unknown, temporary: boolean): OutputKind | undefined {
  const { class_type: name, inputs } = node;
  if (name === 'SaveLatent') return; // Intermediate samples never occupy a numbered media slot.
  if (name === 'SaveVideo' || name === 'SaveWEBM') return 'movie';
  if (name === 'SaveAnimatedWEBP' || name === 'SaveAnimatedPNG') return 'animation';
  const vhs = name === 'VHS_VideoCombine';
  if (!vhs && (/preview/i.test(name) || !/save|export|writer|output|sink|mux/i.test(name))) return;
  const implicitGif = name === 'SaveAnimatedGIF' || (format == null && gifName.test(name));
  if (implicitGif || (typeof format === 'string' && /^(?:(?:image|video)\/)?gif$/i.test(format))) {
    return temporary ? 'temporaryGif' : 'gif';
  }
  if (vhs) {
    if (typeof format === 'string' && format.startsWith('image/')) return 'animation';
    return temporary ? 'temporaryMovie' : 'movie';
  }
  if (typeof format === 'string' && /^(?:image|audio)\//i.test(format)) return;
  if (movieName.test(name) || (typeof format === 'string' && /^video\//i.test(format))) {
    return temporary ? 'temporaryMovie' : 'custom';
  }
  if (/image|audio|gif|webp|png|jpe?g|thumb|mask|text|still|poster|cover/i.test(name)) return;
  // Only the download can tell whether an images-only saver made a movie.
  if (!temporary && !Object.keys(inputs).some(key => /video|movie|clip|frame|batch/i.test(key))) return 'generic';
  return temporary ? 'temporaryMovie' : 'custom';
}

function* videoSavers(graph: Graph, literal: ReturnType<typeof frameLiterals>, history?: ComfyHistoryOutputItem[]) {
  const previews = new Set(history?.filter(item => item.type === 'temp').flatMap(item => item.nodeIds ?? []));
  const saved = new Set(history?.filter(item => item.type !== 'temp' && item.type !== 'input').flatMap(item => item.nodeIds ?? []));
  for (const [id, node] of Object.entries(graph)) {
    const format = literal(node.inputs.format);
    const destination = node.inputs.save_output;
    const setting = knownBoolean(graph, destination);
    const runtime = destination != null && setting === undefined;
    // History settles runtime controls. In a temporary-only batch a missing
    // runtime saver still owns its slot, even when it reported no files.
    const temporary = setting === false || (runtime && !!history && !saved.has(id) && (previews.has(id) || !saved.size));
    const kind = outputKind(node, format, temporary);
    if (!kind) continue;
    // A linked format or a generic exporter can produce either a GIF or a
    // movie. SaveVideo and SaveWEBM still need movies, even with a GIF preview.
    const custom = kind === 'generic' || kind === 'custom' || kind === 'temporaryMovie';
    const dynamic = format === undefined && (node.class_type === 'VHS_VideoCombine' ||
      (custom && (Array.isArray(node.inputs.format) || !movieName.test(node.class_type))));
    yield { id, node, kind, dynamic, runtime, temporary };
  }
}

// Text workflows have no uploaded frames to trace. Only dedicated savers
// declare what they will write. A generic output can also be a thumbnail.
export function textVideoSavers(workflow: unknown, history: ComfyHistoryOutputItem[]) {
  if (!isGraph(workflow)) return;
  const dynamicSavers = new Set<string>();
  const movieSavers = new Set<string>(), gifSavers = new Set<string>();
  const candidates: string[] = [];
  const genericSavers = new Set<string>();
  const temporaryMovies = new Set<string>(), temporaryGifs = new Set<string>();
  for (const { id, kind, dynamic } of videoSavers(workflow, frameLiterals(workflow), history)) {
    if (dynamic) dynamicSavers.add(id);
    candidates.push(id);
    if (kind === 'generic') genericSavers.add(id);
    if (kind === 'temporaryMovie') temporaryMovies.add(id);
    if (kind === 'temporaryGif') temporaryGifs.add(id);
    if (kind === 'gif') gifSavers.add(id);
    if (kind === 'movie' || kind === 'custom' || kind === 'generic') movieSavers.add(id);
  }
  return { movieSavers, gifSavers, genericSavers, dynamicSavers, temporaryMovies, temporaryGifs,
    single: candidates.length === 1 ? candidates : undefined };
}

function dependencies(graph: Graph, node: ComfyNode) {
  const connected = new Set<ComfyNode>();
  function follow(link: unknown) {
    if (!Array.isArray(link) || link.length !== 2) return;
    const [id, slot] = link;
    if (typeof id === 'string' && Object.hasOwn(graph, id) && Number.isInteger(slot) && slot >= 0) connected.add(graph[id]);
  }
  const { class_type: name, inputs } = node;
  if (name === 'SaveVideo') follow(inputs.video ?? inputs.images);
  else if (/^(?:SaveWEBM|SaveAnimated(?:WEBP|PNG|GIF)|VHS_VideoCombine)$/.test(name)) follow(inputs.images);
  else {
    // Custom exporters also accept literal frame names and wrapped lists.
    // Exclude output filenames and control links from their dependency graph.
    const media = Object.entries(inputs).filter(([key]) => isFrameField(key, name) ||
      /^(?:(?:input|source)[ _-]?)?(?:videos?|movies?|clips?|(?:image[ _-]?)?batch|pixels)$/i.test(key));
    // Some custom exporters use these names for a link, not a literal filename.
    follow(inputs.input);
    follow(inputs.image_sequence);
    if (media.length) connected.add({ class_type: name, inputs: Object.fromEntries(media) });
  }
  // Set iteration visits newly discovered nodes once, including in cycles.
  for (const current of connected) {
    // GetImageSize supplies only dimensions and batch size. Its source can size an entirely different frame.
    if (current.class_type === 'GetImageSize') continue;
    if (current.class_type === 'ComfySwitchNode') {
      // ComfyUI evaluates only the selected input. A runtime switch can still select either branch.
      const selected = knownBoolean(graph, current.inputs.switch);
      if (selected !== false) follow(current.inputs.on_true);
      if (selected !== true) follow(current.inputs.on_false);
      continue;
    }
    for (const value of Object.values(current.inputs)) follow(value);
  }
  return connected;
}

function checkFrameInputs(graph: Graph, frames: VideoFrameInputs, history?: ComfyHistoryOutputItem[]): FrameOutputs | undefined {
  const literal = frameLiterals(graph);
  const groups = new Map<OutputKind, Map<string, string | undefined>>();
  const checked = new Map<string, boolean | undefined>();
  const savedPreviews = new Set<string>(), temporaryPreviews = new Set<string>();
  const dynamicSavers = new Set<string>();
  let resolveDestination = false;
  for (const { id, node, kind, dynamic, runtime, temporary } of videoSavers(graph, literal, history)) {
    const nodes = dependencies(graph, node);
    if (!nodes.size && kind === 'animation') continue;
    if (runtime && !history) resolveDestination = true;
    // Keep an untraceable movie's history slot without letting it prove
    // frame coverage or displace a checked primary. A traced stale movie is false.
    if (!nodes.size && kind !== 'gif' && kind !== 'temporaryGif') {
      checked.set(id, undefined);
      (temporary ? temporaryPreviews : savedPreviews).add(id);
      continue;
    }
    if (dynamic) dynamicSavers.add(id);
    const missing = missingFrame(nodes, literal, frames);
    if (!groups.has(kind)) groups.set(kind, new Map());
    groups.get(kind)!.set(id, missing);
    checked.set(id, !missing);
    // A saver without all requested frames cannot supply a movie, but its
    // downloaded GIF can still occupy a numbered slot. Its format may only
    // become known at runtime. Explicit GIF savers are tracked separately.
    if (missing && kind !== 'gif' && kind !== 'temporaryGif') {
      (temporary ? temporaryPreviews : savedPreviews).add(id);
    }
  }
  // A requested GIF must use its own loaders, even alongside a saved movie.
  const gif = frames.preferGif ? priorities.find(key => (key === 'gif' || key === 'temporaryGif') && groups.has(key)) : undefined;
  let kind = gif ?? priorities.find(key => groups.has(key));
  // An images-only saver may produce a movie. A separate GIF, even one
  // with incomplete inputs, cannot displace that movie at a video path.
  const valid = (key: OutputKind) => Array.from(groups.get(key)?.keys() ?? []).filter(id => checked.get(id));
  if (!frames.preferGif && kind === 'gif' && valid('generic').length) kind = 'generic';
  const group = kind && groups.get(kind);
  const primary = new Set(kind && valid(kind));
  let confirmThumbnails: Set<string> | undefined;
  let fallbackGifs: Set<string> | undefined;
  if (kind === 'generic' && primary.size) {
    // Require confirmed thumbnails before using a temporary result. A GIF
    // may be the only animation on canvas, but cannot fill a movie path.
    const gifKind = groups.has('gif') ? 'gif' : 'temporaryGif';
    if (frames.preferGif === undefined && groups.has(gifKind)) {
      fallbackGifs = new Set(valid(gifKind));
      confirmThumbnails = new Set(primary);
    }
    if (!groups.has('gif') && groups.has('temporaryMovie')) {
      confirmThumbnails ??= new Set(primary);
      for (const id of valid('temporaryMovie')) primary.add(id);
    }
  }
  if (primary.size) {
    const requireMovie = kind === 'movie' || kind === 'custom' || kind === 'temporaryMovie' ||
      (kind === 'generic' && groups.size > 1);
    const gifSavers = new Set(groups.get('gif')?.keys());
    const genericSavers = new Set(valid('generic'));
    const movieSavers = new Set([...valid('movie'), ...valid('custom'), ...genericSavers]);
    const gifOnly = frames.preferGif && kind === 'temporaryGif';
    // A lone requested GIF can skip previews. With numbered takes, even a
    // first-frame GIF occupies a slot, though it cannot become the primary.
    const temporaryGifs = gifOnly && primary.size === 1 ? primary : new Set(groups.get('temporaryGif')?.keys());
    const temporaryMovies = new Set(gifOnly ? [] : valid('temporaryMovie'));
    if (gifOnly && primary.size > 1) {
      // A runtime format can also supply a GIF. Track it until download
      // without requiring a GIF from a generator that can produce either.
      for (const id of groups.get('temporaryMovie')?.keys() ?? []) {
        if (dynamicSavers.has(id)) temporaryMovies.add(id);
      }
    }
    const forHistory = resolveDestination ? (items: ComfyHistoryOutputItem[]) => checkFrameInputs(graph, frames, items) : undefined;
    return { forHistory, primary, checked, requireMovie, confirmThumbnails, fallbackGifs, gifSavers, movieSavers, genericSavers,
      dynamicSavers, savedPreviews, temporaryPreviews: gifOnly ? new Set() : temporaryPreviews,
      temporaryMovies, temporaryGifs };
  }
  // With no known output, retain the graph-wide check for custom workflows.
  const missing = group ? group.values().next().value : missingFrame(Object.values(graph), literal, frames);
  if (missing) throw new NodeValidationError('OPENTV_LOCAL_H3_WORKFLOW needs {{' + missing + '}} in a frame input.');
}

function missingFrame(nodes: Iterable<ComfyNode>, frameLiteral: ReturnType<typeof frameLiterals>,
  { image, lastImage, referenceImages = [] }: VideoFrameInputs) {
  const slots = new Set<string>();
  for (const { class_type, inputs } of nodes) {
    // A string only counts at its destination, under that loader's path rules.
    if (stringNodes.has(class_type)) continue;
    // These output nodes consume links, never uploaded filenames.
    if (/^(?:SaveImage|PreviewImage|SaveVideo|SaveWEBM|SaveAnimated(?:WEBP|PNG|GIF)|VHS_VideoCombine)$/i.test(class_type)) continue;
    for (const [key, value] of Object.entries(inputs)) {
      if (!isFrameField(key, class_type)) continue;
      // Bare arrays are links. Only an explicit __value__ can hold a literal list.
      const literal = frameLiteral(value);
      const items = Array.isArray(literal) ? literal : [literal];
      if (items.every(item => typeof item === 'string')) {
        // Normalize for comparison only. Binding preserves the loader's path and annotation.
        for (const item of items) slots.add(frameSlot(item, class_type));
      }
    }
  }
  for (const [key, frame] of [['FIRST_FRAME', image], ['LAST_FRAME', lastImage]] as const) {
    if (!frame || slots.has('{{' + key + '}}')) continue;
    // The uploader reuses a frame for numbered references to the same file.
    if (referenceImages.some((ref, i) => ref === frame && slots.has('{{REF_IMAGE_' + (i + 1) + '}}'))) continue;
    return key;
  }
}

// A checked primary anchors a saved or temporary batch. Keep its potential
// movie companions in history order even when the graph cannot identify their
// exporter. Only the graph can qualify a primary, never a history label.
export function frameDownloads(items: ComfyHistoryOutputItem[], opts: ComfyPromptOptions,
  isVideoCandidate: (item: ComfyHistoryOutputItem) => boolean) {
  const selection = opts.frameOutputs;
  if (!selection) return items;
  const requested = items.filter(item => item.type !== 'input' && item.nodeIds?.some(id => selection.primary.has(id)));
  const batches = new Set(requested.map(item => item.type === 'temp'));
  const candidates = items.filter(item => !item.nodeIds ||
    item.nodeIds.some(id => !Object.hasOwn(opts.workflow, id) || selection.checked.has(id)) ||
    (batches.has(item.type === 'temp') && isVideoCandidate(item)));
  if (opts.preferGif && requested.length && requested.every(item => item.type === 'temp')) {
    if (!requested.some(item => item.nodeIds?.some(id => selection.temporaryGifs.has(id)))) return requested;
    return candidates.filter(item => item.type === 'temp' &&
      item.nodeIds?.some(id => selection.temporaryGifs.has(id) || selection.temporaryMovies.has(id)));
  }
  return candidates;
}

// Use the same eligibility for failed transfers and successfully downloaded movies.
// A preview alias cannot rescue a stale movie. Another checked saver can.
export function acceptsFrameMovie({ checked }: FrameOutputs, nodeIds: string[] = []) {
  const known = nodeIds.filter(id => checked.get(id) !== undefined);
  return !known.length || known.some(id => checked.get(id));
}

export function selectVideoOutputs(outputs: LocalGenerationResult['outputs'], selection: FrameOutputs | undefined,
  sources: Map<string, string[]>, preferGif: boolean | undefined, thumbnailsConfirmed: boolean) {
  const ids = (output: typeof outputs[number]) => sources.get(output.sourceUrl ?? '') ?? [];
  const files = selection
    ? outputs.filter(file => file.mimeType === 'image/gif' || acceptsFrameMovie(selection, ids(file))) : outputs;
  let index = files.findIndex(file => {
    if (selection && !ids(file).some(id => selection.primary.has(id))) return false;
    if (preferGif) return file.mimeType === 'image/gif';
    return (preferGif === undefined && !selection?.requireMovie) || file.mimeType.startsWith('video/');
  });
  // Prefer a movie on canvas, but a runtime format can resolve to a GIF.
  // Never substitute it for a definite movie or an explicit video destination.
  if (index < 0 && preferGif === undefined && selection &&
      [...selection.primary].every(id => selection.dynamicSavers.has(id))) {
    index = files.findIndex(file => file.mimeType === 'image/gif' && ids(file).some(id => selection.primary.has(id)));
  }
  if (index < 0 && thumbnailsConfirmed && selection?.fallbackGifs) {
    const gifs = selection.fallbackGifs;
    index = files.findIndex(file => file.mimeType === 'image/gif' && ids(file).some(id => gifs.has(id)));
  }
  if (index < 0) throw Object.assign(new Error('Local generation completed without a matching video output'), {
    code: 'LOCAL_OUTPUT_INVALID',
  });
  return [files[index], ...files.slice(0, index), ...files.slice(index + 1)];
}

function collectInputs(value: unknown, names: Set<string>) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(placeholder)) names.add(match[1]);
  } else if (Array.isArray(value) || isRecord(value)) {
    for (const item of Object.values(value)) collectInputs(item, names);
  }
}

function bind(value: unknown, vars: Record<string, string | number>): unknown {
  if (Array.isArray(value)) return value.map(item => bind(item, vars));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bind(v, vars)]));
  if (typeof value !== 'string') return value;

  // Keep numeric inputs numeric. Never expand tokens inside a prompt or an uploaded filename.
  const key = /^\{\{([A-Z0-9_]+)\}\}$/.exec(value)?.[1];
  if (key && Object.hasOwn(vars, key)) return vars[key];
  return value.replace(placeholder, (token, name) => Object.hasOwn(vars, name) ? String(vars[name]) : token);
}

function requireImageInputs(graph: Graph, setting: string, referenceCount: number) {
  const imageSlots = new Set<string>();
  for (const { inputs } of Object.values(graph)) {
    // LoadImage uses "image". Custom nodes can take a ref or a list of refs directly.
    for (const [key, value] of Object.entries(inputs)) {
      if (!/^(?:images?|refs?|references?|ref(?:erence)?_images?)(?:_?\d+)?$/i.test(key)) continue;
      // Inspect ComfyUI literals without changing the wrapper or annotation used by bind().
      const literal = isRecord(value) ? value.__value__ : value;
      const items = Array.isArray(literal) ? literal : [literal];
      // ComfyUI links are [nodeId, outputIndex], not lists of uploaded files.
      if (items.every(item => typeof item === 'string')) {
        for (const item of items) {
          imageSlots.add(item.endsWith('[input]') ? item.slice(0, -'[input]'.length).trimEnd() : item);
        }
      }
    }
  }
  for (let i = 1; i <= referenceCount; i++) {
    const slot = '{{REF_IMAGE_' + i + '}}';
    if (!imageSlots.has(slot)) {
      throw new NodeValidationError(`${setting} needs ${slot} in an image input. Number slots from {{REF_IMAGE_1}} without gaps.`);
    }
  }
}

export async function prepareComfyVideoWorkflow(
  spec: string | undefined, referenceCount: number,
  // Preflight only needs to parse the graph. Dispatch supplies the actual numeric inputs.
  numbers: Record<string, number> = { WIDTH: 1, HEIGHT: 1, FRAMES: 1, FPS: 1, SEED: 0 },
  frames?: VideoFrameInputs,
) {
  if (!spec) {
    if (referenceCount > 1) {
      throw new NodeValidationError(validationMessage('video_ref_single_image', 'en-US'), 'video_ref_single_image');
    }
    return;
  }
  const graph = await readGraph(spec, 'OPENTV_LOCAL_H3_WORKFLOW', numbers);
  const frameOutputs = frames?.image || frames?.lastImage ? checkFrameInputs(graph, frames) : undefined;
  // A shared graph may have an unused reference branch in frame or text mode.
  if (referenceCount > 0) {
    const names = new Set<string>();
    for (const node of Object.values(graph)) collectInputs(node.inputs, names);
    const slots = [...names].filter(name => name.startsWith('REF_IMAGE_'));
    const hasGap = slots.some((_, i) => !names.has('REF_IMAGE_' + (i + 1)));
    if (slots.length !== referenceCount || hasGap) {
      // One image request can return multiple files. A planned shortfall can still resolve at dispatch.
      const code = hasGap || referenceCount > slots.length ? 'video_ref_slot_limit' : 'video_ref_unfilled_slots';
      throw new NodeValidationError(validationMessage(code, 'en-US'), code);
    }
    requireImageInputs(graph, 'OPENTV_LOCAL_H3_WORKFLOW', referenceCount);
  }
  // Keep the checked graph in memory until the server assigns the upload names.
  const build = (vars: Record<string, string>, references: string[]) => {
    const inputs: Record<string, string> = { ...vars, REF_IMAGE_1: '' };
    for (const [i, name] of references.entries()) inputs['REF_IMAGE_' + (i + 1)] = name;
    return bind(graph, inputs) as Graph;
  };
  return Object.assign(build, { frameOutputs });
}

export async function prepareComfyImageWorkflow(
  textSpec: string | undefined, editSpec: string | undefined, directCount: number, optionalCount: number,
): Promise<PreparedImageWorkflow> {
  let referenceCount = directCount + optionalCount;
  const spec = referenceCount ? editSpec : textSpec;
  const setting = referenceCount ? 'OPENTV_LOCAL_H3_IMAGE_EDIT_WORKFLOW' : 'OPENTV_LOCAL_H3_IMAGE_WORKFLOW';
  const graph = spec ? await readGraph(spec, setting) : undefined;
  if (graph) {
    const names = new Set<string>();
    for (const node of Object.values(graph)) collectInputs(node.inputs, names);
    if (!names.has('PROMPT')) throw new NodeValidationError(`${setting} needs a {{PROMPT}} input.`);
    const slots = [...names].filter(name => name.startsWith('REF_IMAGE_'));
    if (!referenceCount && slots.length) throw new NodeValidationError(`Use {{REF_IMAGE_1}} only in the image edit workflow. Check ${setting}.`);
    const hasGap = slots.some((_, i) => !names.has('REF_IMAGE_' + (i + 1)));
    if (referenceCount && (!slots.length || hasGap)) {
      throw new NodeValidationError(`${setting} needs image slots numbered from {{REF_IMAGE_1}} without gaps.`);
    }
    if (referenceCount) requireImageInputs(graph, setting, slots.length);
    // Only a valid edit graph may fall back when the optional character images do not fit.
    if (optionalCount && slots.length !== referenceCount) {
      referenceCount = directCount;
      if (!referenceCount) return prepareComfyImageWorkflow(textSpec, editSpec, 0, 0);
    }
    if (slots.length !== referenceCount) {
      throw new NodeValidationError(`${setting} must have one slot per image starting at {{REF_IMAGE_1}}. Expected ${referenceCount}, found ${slots.length}.`);
    }
  } else if (referenceCount > 1) {
    throw new NodeValidationError(`For multiple references, set ${setting} with slots {{REF_IMAGE_1}}, {{REF_IMAGE_2}} and so on.`);
  }
  return { graph, referenceCount };
}

export async function buildComfyImageWorkflow(
  graph: Graph | undefined,
  input: { prompt: string; negativePrompt?: string; width: number; height: number; seed: number },
  uploads: Array<() => Promise<string>>,
): Promise<Graph> {
  const { prompt, negativePrompt, width, height, seed } = input;
  if (graph) {
    const vars: Record<string, string | number> = {
      PROMPT: prompt, NEGATIVE_PROMPT: negativePrompt ?? '', WIDTH: width, HEIGHT: height, SEED: seed,
    };
    for (const [i, upload] of uploads.entries()) vars['REF_IMAGE_' + (i + 1)] = await upload();
    for (const node of Object.values(graph)) {
      node.inputs = bind(node.inputs, vars) as ComfyNode['inputs'];
    }
    return graph;
  }

  const refName = await uploads[0]?.();
  const builtin: Graph = {
    '1': {
      class_type: 'MiniMaxH3ImageGenerate',
      inputs: {
        prompt, ...(negativePrompt ? { negative_prompt: negativePrompt } : {}), width, height, seed,
        ...(refName ? { reference_image: ['3', 0] } : {}),
      },
    },
    '2': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'opentv_h3_img' } },
  };
  if (refName) builtin['3'] = { class_type: 'LoadImage', inputs: { image: refName } };
  return builtin;
}
