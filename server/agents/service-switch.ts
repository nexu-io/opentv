import type { UpdateAgentSessionPatch } from '../../shared/agent-session-utils.ts';
import type { AgentSession, AgentTextTarget } from '../../shared/types.ts';
import { agentModelRequest } from '../../shared/agent-model-id.ts';
import { isModelAvailable } from '../../shared/model-capabilities.ts';
import type { ProviderService } from '../providers/store.ts';
import { NATIVE_AGENT_ID, SessionProviderMismatchError, textProviderId } from './session-provider.ts';
import { currentTextTarget } from './text-target.ts';

async function replacementAvailable(providers: ProviderService, providerId: string, modelId: string) {
  const { model } = agentModelRequest(modelId);
  // Refresh so a model retired after the composer loaded its catalog cannot be
  // saved into the session; the original selection and draft stay untouched.
  const models = await providers.listModels({ providerId, modality: 'text', refresh: true }).catch(() => {
    // fail-open: an unreachable catalog leaves the replacement marked unavailable; the caller rejects it.
    return [];
  });
  return models.some(m => m.id === model && isModelAvailable(m));
}

export interface ServiceSwitchGuard {
  nextAgent: string;
  nextModel: string;
  target?: AgentTextTarget;
}

// Rebinding is opt-in. Consent must name the recipient shown in the preview:
// a changed endpoint or account yields a different target id, so stale consent
// is rejected and the session keeps its previous binding until the user
// re-confirms against the new recipient. Without consent, a provider change is
// still refused so a saved transcript is never handed to a new endpoint.
export async function guardServiceSwitch(
  providers: ProviderService,
  session: AgentSession,
  patch: UpdateAgentSessionPatch,
  nextAgent: string,
  nextModel: string,
  selectionChanged: boolean,
): Promise<ServiceSwitchGuard> {
  const consent = patch.confirmServiceSwitch;
  if (session.textOnly && (consent !== undefined || nextAgent !== NATIVE_AGENT_ID || nextModel !== session.modelId)) {
    throw new SessionProviderMismatchError();
  }
  if (consent !== undefined) {
    if (nextAgent !== NATIVE_AGENT_ID || typeof consent !== 'string' || !consent) throw new SessionProviderMismatchError();
    const provider = textProviderId(nextModel);
    const current = provider ? await currentTextTarget(providers, provider).catch(() => {
      // fail-open: an unresolved recipient is rejected below.
      return null;
    }) : null;
    if (!current || current.id !== consent) throw new SessionProviderMismatchError();
    if (provider && !await replacementAvailable(providers, provider, nextModel)) throw new SessionProviderMismatchError();
    return { nextAgent, nextModel, target: current };
  }
  if (selectionChanged && session.textTarget && nextAgent === NATIVE_AGENT_ID) {
    const provider = textProviderId(nextModel);
    if (provider && provider !== session.textTarget.providerId) throw new SessionProviderMismatchError();
  }
  return { nextAgent, nextModel };
}

const editLocks = new Map<string, Promise<void>>();

// Serializes the short read-modify-write section of a session edit. Validation
// and catalog refreshes stay outside the lock so edits keep saving while a
// service switch is pending; the edit then merges onto the latest saved copy.
export async function withSessionEditLock<Result>(key: string, work: () => Promise<Result>): Promise<Result> {
  const pending = editLocks.get(key) ?? Promise.resolve();
  const result = pending.then(work);
  // fail-open: the queued edit observes its own failure; the lock only tracks completion.
  const settled = result.then(() => undefined, () => undefined);
  editLocks.set(key, settled);
  try {
    return await result;
  } finally {
    if (editLocks.get(key) === settled) editLocks.delete(key);
  }
}

export function applySessionEdits(session: AgentSession, patch: UpdateAgentSessionPatch) {
  if (patch.localDraft !== undefined) {
    const draft = patch.localDraft;
    session.localDraft = draft && typeof draft.content === 'string'
      ? { content: draft.content, mentions: draft.mentions, attachments: draft.attachments } : undefined;
  }
  if (typeof patch.title === 'string' && patch.title.trim()) {
    session.title = patch.title.trim().slice(0, 120);
    session.titleCustomized = true;
  }
  if (typeof patch.pinned === 'boolean') session.pinned = patch.pinned;
  if (typeof patch.mode === 'string') session.mode = patch.mode;
  if (typeof patch.permissionMode === 'string') session.permissionMode = patch.permissionMode;
  if (typeof patch.reasoning === 'string') session.reasoning = patch.reasoning || undefined;
}
