function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Some reverse proxies serve a successful HTML page for every unknown route.
// Verify the endpoint payload before replacing the saved provider.
async function readProbe(response: Response) {
  try {
    const value: unknown = await response.json();
    if (isRecord(value) && !value.error) return value;
  } catch (error) {
    // JSON parse errors can include parts of the response. Keep transport failures intact.
    if (!(error instanceof SyntaxError)) throw error;
  }
  return undefined;
}

export async function localModelCount(response: Response) {
  const models = await readProbe(response);
  if (!Array.isArray(models?.data)) {
    throw new Error('Expected a model list from /v1/models. Check the server URL and selected engine.');
  }
  return models.data.length;
}

async function comfySystemStats(response: Response) {
  const stats = await readProbe(response);
  const system = stats?.system;
  const devices = stats?.devices;
  if (!isRecord(system) && !Array.isArray(devices)) {
    throw new Error('Expected ComfyUI system information from /system_stats. Check the server URL and selected engine.');
  }
  const version = isRecord(system) ? system.comfyui_version : undefined;
  const device = Array.isArray(devices) ? devices[0]?.name : undefined;
  return {
    version: typeof version === 'string' ? version : undefined,
    device: typeof device === 'string' ? device : undefined,
  };
}

export async function probeComfyVideo(response: Response, options: {
  baseUrl: string; headers: Record<string, string>; engine: 'freevideo' | 'comfyui';
  customWorkflow: boolean; modelCount: number; startedAt: number;
}) {
  const { version, device } = await comfySystemStats(response);
  if (!options.customWorkflow) {
    const { comfyVideoPlan, LocalVideoError } = await import('./local-video-preflight.ts');
    try {
      // Only check shared requirements. Checkpoints and image inputs depend on the job.
      await comfyVideoPlan(options.baseUrl, options.headers, '', false);
    } catch (error) {
      if (!(error instanceof LocalVideoError) || !error.missingVideoNodes) throw error;
      // Keep the connection usable for image workflows.
      return {
        ok: true, missingVideoNodes: error.missingVideoNodes, message: error.message,
        latencyMs: Date.now() - options.startedAt,
      };
    }
  }
  const meta = [version ? `v${version}` : null, device || null].filter(Boolean).join(' · ');
  return {
    ok: true,
    message: `Connected to local ${options.engine === 'freevideo' ? 'FreeVideo' : 'ComfyUI'}${meta ? ` (${meta})` : ''}`,
    modelCount: options.modelCount,
    latencyMs: Date.now() - options.startedAt,
  };
}
