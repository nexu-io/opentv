import { agentDraftScope, homeDraftKey, homeDraftSlot } from '../../store/draftScope';
import { useAppStore } from '../../store/useAppStore';

// The locally stored identity owns the draft until the account status arrives.
export function useHomeDraftScope() {
  const account = useAppStore(s => s.accountStatus);
  const drafts = useAppStore(s => s.preferences);
  const scope = useAppStore(s => s.startupDraftScope);
  const startup = useAppStore(s => s.startupHomePrompt);
  if (account || !scope) {
    const storageKey = homeDraftKey(account);
    return { drafts, scope: homeDraftSlot(agentDraftScope(account), storageKey), storageKey, startup: account ? undefined : startup };
  }
  return { drafts, scope, storageKey: scope === 'local' ? 'homeDraft' : 'homeDraft.' + scope };
}
