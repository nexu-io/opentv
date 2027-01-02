import type { StoreApi } from 'zustand';
import type { AppState } from './useAppStore';
import type { AccountStatus } from '../../../shared/types.ts';
import type { StartupHomePrompt } from '../components/home/homePrompt';
import type { Preferences } from './preferences';
import { agentDraftScope, homeOwnerUnknown, unassignedHomeDraft } from './draftScope';

// Text typed while a locked keychain or an expired session hides its owner.
export const UNASSIGNED_KEY = unassignedHomeDraft;

export function recoveryKey(account: AccountStatus | null) {
  if (!account?.signedIn || !account.userId || !account.workspaceId || !account.accountScope ||
      account.activeWorkspace?.workspaceId !== account.workspaceId || account.workspaceConfirmationRequired ||
      account.billingWorkspaceUnresolved || account.credentialError || account.reauthRequired ||
      account.loginPending || account.error) return;
  return 'homeDraft.recovery.' + agentDraftScope(account);
}

// Unassigned text can belong to anyone who uses this device, so a signed-in account never sees it.
export function savedRecoveryKey(account: AccountStatus | null) {
  if (!account) return;
  return account.signedIn ? recoveryKey(account) : UNASSIGNED_KEY;
}

export function saveHomeRecovery(preferences: Preferences, startup: StartupHomePrompt, account: AccountStatus) {
  const key = recoveryKey(account);
  if (!key || !startup.save || !startup.value || startup.resolved || startup.peerChange ||
      startup.recoveryScope !== account.accountScope) return;
  try {
    const previous = preferences.get(key);
    if (previous !== startup.value) preferences.set(key, previous ? previous + '\n\n' + startup.value : startup.value);
  } catch {
    // fail-open: Storage failure must not prevent the account refresh or write to a different draft.
    return;
  }
  startup.save = undefined;
}

// Bind locked text and staged references to the unassigned slot exactly once.
export function settleHomeOwner(store: StoreApi<AppState>, state: AppState, previous: AppState) {
  const { accountStatus: next, startupDraftScope } = state;
  if (previous.accountStatus) return;
  const startup = previous.startupHomePrompt;
  if (!next) {
    if (startupDraftScope && !previous.startupDraftScope) state.startupHomePrompt.save?.(startupDraftScope);
    return;
  }
  if (!next.signedIn) startup.save?.(next);
  // A later signed-in result alone cannot establish who wrote this text.
  else if (startup.save && startup.value) startup.save('recovery.unassigned');
  if (state.startupHomePrompt === startup) store.setState({ startupHomePrompt: {} });
}

// The first project list can still confirm the owner. Nothing else may claim the text before it answers.
export function startupOwnerLookup(store: StoreApi<AppState>) {
  const { bootstrapped, projectsLoaded, startupHomePrompt } = store.getState();
  if (bootstrapped || projectsLoaded || !startupHomePrompt.save) return;
  return new Promise<void>(resolve => {
    const stop = store.subscribe(state => {
      if (!state.projectsLoaded && !state.bootstrapped) return;
      stop();
      resolve();
    });
  });
}

// A failed sign-in may still leave a confirmed guest session. Do not hold up the failure notice while the
// owner lookup is pending.
export async function recheckHomeOwner(store: StoreApi<AppState>, isCurrent: () => boolean) {
  const recheck = async () => {
    const { accountStatus, startupHomePrompt, refreshAccount } = store.getState();
    if (!isCurrent() || !homeOwnerUnknown(accountStatus) || !startupHomePrompt.save) return;
    await refreshAccount(true, { skipModels: true, failedLogin: true });
  };
  const lookup = startupOwnerLookup(store);
  if (lookup) void lookup.then(recheck);
  else await recheck();
}

// Until the peer account resolves, new keystrokes have no verified owner unless a workspace is confirmed.
export function beginPeerHomeChange(store: StoreApi<AppState>) {
  const { accountStatus, startupDraftScope, startupHomePrompt } = store.getState();
  if (!homeOwnerUnknown(accountStatus) || startupDraftScope) return;
  // Text already stored for an owner stays there. Other text waits in place for the result.
  if (startupHomePrompt.resolved) store.setState({ startupHomePrompt: { peerChange: true } });
  else startupHomePrompt.peerChange = true;
}
