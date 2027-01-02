import { draftScope } from '../../shared/canvas-drafts.ts';
import type { AccountStatus } from '../../shared/types.ts';
import type { VelaProfile } from './vela-profile.ts';

interface CachedAccount {
  status: AccountStatus;
  token?: string;
  selectionKey: string;
  fetchedAt: number;
}

// Local identity can bind new writes. An implicit workspace needs a second,
// independent confirmation, even when a recent verified session is cached.
export function startupDraft(profile: VelaProfile | null, workspaceId: string | undefined,
  prior: CachedAccount | null, selectionKey: string, ttl: number, onRecoveryScope?: (scope: string) => void) {
  if (!profile) return draftScope({ signedIn: false });
  const userId = typeof profile.user?.id === 'string' && profile.user.id.trim();
  if (!userId || typeof profile.controlKey !== 'string' || !profile.controlKey.trim()) return;
  if (workspaceId) return draftScope({ signedIn: true, userId, workspaceId });
  if (!prior || prior.token !== profile.controlKey || prior.selectionKey !== selectionKey ||
      Date.now() - prior.fetchedAt >= ttl) return;
  const status = prior.status;
  if (status.signedIn && status.userId === userId && status.workspaceId && status.accountScope &&
      status.activeWorkspace?.workspaceId === status.workspaceId && !status.workspaceConfirmationRequired &&
      !status.billingWorkspaceUnresolved && !status.reauthRequired && !status.error &&
      !status.loginPending && !status.credentialError) onRecoveryScope?.(status.accountScope);
}
