import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { storeFixture } from './fixtures/account-store.ts';

const original = { signedIn: true, userId: 'creator', workspaceId: 'one' };
const workspace = { ...original, workspaceId: 'two' };
const other = { ...original, userId: 'another' };
const guest = { signedIn: false };
const locked = { ...guest, credentialError: 'KEYCHAIN_UNAVAILABLE', error: 'Keychain unavailable' };
const proposed = { ...workspace, workspaceConfirmationRequired: true };
const unresolved = { signedIn: true, userId: original.userId, billingWorkspaceUnresolved: true };

for (const { scenario, account, expected, clear, peerDraft, peerChange, login, confirmed, retryFailure } of [
  { scenario: 'confirmed edit', account: original, expected: 'new', confirmed: true },
  { scenario: 'confirmed clear', account: original, expected: null, clear: true, confirmed: true },
  { scenario: 'another tab saved', account: original, expected: 'peer\n\nnew', peerDraft: true, confirmed: true },
  { scenario: 'another tab saved before clear', account: original, expected: 'peer', peerDraft: true, clear: true, confirmed: true },
  { scenario: 'unconfirmed owner', account: original, expected: 'old' },
  { scenario: 'unconfirmed clear', account: original, expected: 'old', clear: true },
  { scenario: 'confirmed owner before workspace switch', account: workspace, expected: 'new', confirmed: true },
  { scenario: 'confirmed owner before account switch', account: other, expected: null, confirmed: true, clear: true },
  { scenario: 'silent workspace switch', account: workspace, expected: 'old' },
  { scenario: 'silent account switch', account: other, expected: 'old' },
  { scenario: 'silent workspace switch after clear', account: workspace, expected: 'old', clear: true },
  { scenario: 'silent account switch after clear', account: other, expected: 'old', clear: true },
  { scenario: 'peer switched workspace', account: workspace, expected: 'old', peerChange: true },
  { scenario: 'peer switched workspace after clear', account: workspace, expected: 'old', peerChange: true, clear: true },
  { scenario: 'peer switched account', account: other, expected: 'old', peerChange: true },
  { scenario: 'peer switched account after clear', account: other, expected: 'old', peerChange: true, clear: true },
  { scenario: 'workspace confirmation required', account: proposed, expected: 'old' },
  { scenario: 'workspace confirmation required after clear', account: proposed, expected: 'old', clear: true },
  { scenario: 'billing workspace unresolved', account: unresolved, expected: 'old' },
  { scenario: 'billing workspace unresolved after clear', account: unresolved, expected: 'old', clear: true },
  { scenario: 'failed login, signed out', account: guest, expected: 'old', login: true },
  { scenario: 'failed login, signed-out clear', account: guest, expected: 'old', login: true, clear: true },
  { scenario: 'failed login, status retry also fails', account: guest, expected: 'old', login: true, retryFailure: true },
  { scenario: 'failed login, locked keychain', account: locked, expected: 'old', login: true },
  { scenario: 'failed login, locked keychain after clear', account: locked, expected: 'old', login: true, clear: true },
  { scenario: 'failed login, different account', account: other, expected: 'old', login: true },
]) {
  test(`Home draft recovery after an account lookup fails: ${scenario}`, async t => {
    const { store, apiUrl, vite } = await storeFixture(t);
    const { startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
    const state = store.useAppStore.getState;
    const { preferences, startupHomePrompt: startup } = state();
    const lookup = Promise.withResolvers<void>();
    const projects = Promise.withResolvers<void>();
    let refreshes = 0;
    const key = store.homeDraftKey(original);
    preferences.set(key, 'old');
    preferences.set(store.homeDraftKey(workspace), 'workspace');
    preferences.set(store.homeDraftKey(other), 'other');
    preferences.set(store.homeDraftKey(guest), 'local');
    preferences.set(store.homeDraftKey(unresolved), 'unresolved workspace');
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === apiUrl('/account/status')) {
        await lookup.promise;
        return new Response(null, { status: 503 });
      }
      if (url === apiUrl('/account/login')) return new Response(null, { status: 500 });
      if (url === apiUrl('/account/status?refresh=true')) {
        if (++refreshes === 1 && retryFailure) return new Response(null, { status: 503 });
        return Response.json({ account: account === locked && refreshes > 1 ? guest : account });
      }
      if (url.startsWith(apiUrl('/projects'))) {
        await projects.promise;
        return Response.json({ projects: [], ...(confirmed && { draftScope: JSON.stringify([original.userId, original.workspaceId]) }) });
      }
      return Response.json({ providers: [], projects: [], agents: [], tasks: [], templates: [], models: [] });
    });
    const complete = state().bootstrap();
    const draft = startupHomePrompt(preferences, startup);
    draft.write('new');
    if (clear) draft.write('');
    if (peerDraft) preferences.set(key, 'peer');
    projects.resolve();
    await state().bootstrap('local');
    lookup.resolve();
    await complete;
    assert.equal(state().accountStatus, null);
    if (login) {
      assert.equal(await state().loginOpenDesign(), false);
      if (retryFailure) {
        assert.equal(state().accountStatus, null);
        assert.equal(preferences.get(store.homeDraftKey(guest)), 'local');
        await state().syncAccountOnReturn();
      }
      if (account === other) {
        // The recovered account may not own this text, so it stays in the composer until the next account check.
        assert.equal(state().accountStatus, null);
        assert.equal(draft.read(), 'new');
        await state().syncAccountOnReturn();
      }
    } else {
      await state().syncAccountOnReturn(peerChange);
    }
    if (account === locked) {
      assert.equal(state().accountStatus?.credentialError, locked.credentialError);
      assert.equal(preferences.get(store.homeDraftKey(guest)), 'local');
      assert.equal(draft.read(), clear ? '' : 'new');
      assert.equal(preferences.get(unassigned), clear ? null : 'new');
      await state().syncAccountOnReturn();
    }
    assert.equal(store.homeDraftKey(state().accountStatus), store.homeDraftKey(account === locked ? guest : account));
    assert.equal(preferences.get(store.homeDraftKey(unresolved)), 'unresolved workspace');
    assert.equal(preferences.get(store.homeDraftKey(workspace)), 'workspace');
    assert.equal(preferences.get(key), expected);
    assert.equal(preferences.get(store.homeDraftKey(other)), 'other');
    assert.equal(preferences.get(store.homeDraftKey(guest)), account === guest ? (clear ? '' : 'new') : 'local');
  });
}

for (const scenario of ['match', 'cleared', 'no hint', 'late hint', 'rotated', 'peer change', 'authorization', 'proposed', 'unresolved']) {
  test('Home separates recovery from saved workspace drafts: ' + scenario, async t => {
    const { store, apiUrl, vite, storage } = await storeFixture(t);
    const { startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
    const state = store.useAppStore.getState;
    const { preferences, startupHomePrompt: startup } = state();
    const account = {
      ...original, accountScope: scenario === 'rotated' ? 'rotated' : 'verified',
      activeWorkspace: { workspaceId: original.workspaceId },
      workspaceConfirmationRequired: scenario === 'proposed', billingWorkspaceUnresolved: scenario === 'unresolved',
    };
    const projects = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<void>();
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.startsWith(apiUrl('/projects'))) {
        await projects.promise;
        return Response.json({ projects: [], recoveryScope: scenario === 'no hint' ? undefined : 'verified' });
      }
      if (url === apiUrl('/account/status')) {
        await lookup.promise;
        return new Response(null, { status: 503 });
      }
      if (url === apiUrl('/account/status?refresh=true')) return Response.json({ account });
      return Response.json({ providers: [], agents: [], tasks: [], templates: [], models: [] });
    });
    const key = store.homeDraftKey(original);
    preferences.set(key, 'workspace text');
    const complete = state().bootstrap();
    const draft = startupHomePrompt(preferences, startup);
    if (scenario === 'late hint') draft.write('early');
    projects.resolve();
    await state().bootstrap('local');
    draft.write('startup writing');
    if (scenario === 'cleared') draft.write('');
    lookup.resolve();
    await complete;
    preferences.set(key, 'newer tab edit');
    const record = () => [...storage].find(([k]) => k.endsWith('.homeDrafts'))?.[1];
    const before = record();
    if (scenario === 'authorization') state().handleAppEvent({ type: 'account:updated' });
    await state().syncAccountOnReturn(scenario === 'peer change');
    assert.equal(preferences.get(key), 'newer tab edit');
    assert.equal(record(), before);
    const recovery = [...storage].find(([k]) => k.endsWith('.homeRecoveries'))?.[1];
    if (scenario === 'match') assert.match(recovery ?? '', /startup writing/);
    else {
      const { savedRecoveryKey } = await vite.ssrLoadModule('/src/store/homeRecovery.ts');
      const visible = savedRecoveryKey(account);
      if (visible) assert.equal(preferences.get(visible), null);
      assert.equal(preferences.get(unassigned), scenario === 'cleared' ? null : 'startup writing');
    }
  });
}

const reauth = { ...guest, reauthRequired: true };
const unassigned = 'homeDraft.recovery.unassigned';

for (const { scenario, recovered, clear, peerDraft, focus, expected } of [
  { scenario: 'signed-in recovery keeps an edit', recovered: original, expected: 'new' },
  { scenario: 'signed-in recovery keeps a clear', recovered: original, clear: true, expected: null },
  { scenario: 'signed-in recovery keeps a newer save from another tab', recovered: original, peerDraft: true, expected: 'peer\n\nnew' },
  { scenario: 'signed-out recovery keeps an edit', recovered: guest, expected: 'new' },
  { scenario: 'signed-out recovery keeps a clear', recovered: guest, clear: true, expected: null },
  { scenario: 'expired session keeps an edit', recovered: reauth, expected: 'new' },
  { scenario: 'focus refresh keeps an edit', recovered: original, focus: true, expected: 'new' },
  { scenario: 'focus refresh with a newer peer edit', recovered: original, focus: true, peerDraft: true, expected: 'peer\n\nnew' },
  { scenario: 'focus refresh keeps a clear', recovered: original, focus: true, clear: true, expected: null },
]) {
  test('Home waits for the startup project list before assigning text: ' + scenario, async t => {
    const { store, apiUrl, vite } = await storeFixture(t);
    const { startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
    const state = store.useAppStore.getState;
    const { preferences, startupHomePrompt: startup } = state();
    const projects = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<void>();
    const key = store.homeDraftKey(original);
    preferences.set(key, 'old');
    preferences.set(store.homeDraftKey(guest), 'local');
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.startsWith(apiUrl('/projects'))) {
        await projects.promise;
        return Response.json({ projects: [], draftScope: JSON.stringify([original.userId, original.workspaceId]) });
      }
      if (url === apiUrl('/account/login')) return new Response(null, { status: 500 });
      if (url === apiUrl('/account/status')) {
        await lookup.promise;
        if (focus) return Response.json({ account: guest });
        return new Response(null, { status: 503 });
      }
      if (url === apiUrl('/account/status?refresh=true')) {
        return Response.json({ account: recovered });
      }
      return Response.json({ providers: [], agents: [], tasks: [], templates: [], models: [] });
    });
    const complete = state().bootstrap();
    const draft = startupHomePrompt(preferences, startup);
    draft.write('new');
    if (clear) draft.write('');
    if (peerDraft) preferences.set(key, 'peer');
    // A pending project list must not hold up the sign-in failure.
    const returning = focus ? state().syncAccountOnReturn() : undefined;
    if (!focus) assert.equal(await state().loginOpenDesign(), false);
    // Give an early account check time to finish and claim the text.
    if (focus) {
      lookup.resolve();
      await delay(50);
      assert.equal(state().accountStatus, null);
    }
    assert.equal(preferences.get(key), peerDraft ? 'peer' : 'old');
    projects.resolve();
    await state().bootstrap('local');
    await returning;
    lookup.resolve();
    await complete;
    assert.equal(preferences.get(key), expected);
    assert.equal(preferences.get(store.homeDraftKey(guest)), 'local');
    assert.equal(preferences.get(unassigned), null);
  });
}

test('Home keeps unassigned text in the composer after a failed sign-in, then sets it aside', async t => {
  const { store, apiUrl, vite } = await storeFixture(t);
  const { startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
  const state = store.useAppStore.getState;
  const { preferences, startupHomePrompt: startup } = state();
  const key = store.homeDraftKey(original);
  preferences.set(key, 'old');
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/status')) return new Response(null, { status: 503 });
    if (url === apiUrl('/account/login')) return new Response(null, { status: 500 });
    if (url === apiUrl('/account/status?refresh=true')) return Response.json({ account: original });
    return Response.json({ providers: [], projects: [], agents: [], tasks: [], templates: [], models: [] });
  });
  await state().bootstrap();
  const draft = startupHomePrompt(preferences, startup);
  draft.write('x');
  assert.equal(await state().loginOpenDesign(), false);
  assert.equal(state().startupHomePrompt, startup);
  assert.equal(draft.read(), 'x');
  draft.write('xz');
  assert.equal(preferences.get(key), 'old');
  await state().syncAccountOnReturn();
  assert.equal(state().accountStatus.userId, original.userId);
  assert.equal(preferences.get(key), 'old');
  assert.equal(preferences.get(unassigned), 'xz');
});

for (const { name, status } of [{ name: 'locked keychain', status: locked }, { name: 'expired session', status: reauth }]) {
  for (const during of ['startup', 'failed sign-in']) {
    for (const clear of [false, true]) {
      test(`Home leaves the guest draft alone: ${name} during ${during}${clear ? ', then a clear' : ''}`, async t => {
        const { store, apiUrl, vite } = await storeFixture(t);
        const { startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
        const state = store.useAppStore.getState;
        const { preferences, startupHomePrompt: startup } = state();
        const lookup = Promise.withResolvers<void>();
        const key = store.homeDraftKey(original);
        let account: object = status;
        preferences.set(store.homeDraftKey(guest), 'local');
        preferences.set(key, 'old');
        preferences.set(unassigned, 'earlier');
        t.mock.method(globalThis, 'fetch', async (url: string) => {
          if (url === apiUrl('/account/status')) {
            await lookup.promise;
            return during === 'startup' ? Response.json({ account }) : new Response(null, { status: 503 });
          }
          if (url === apiUrl('/account/login')) return new Response(null, { status: 500 });
          if (url === apiUrl('/account/status?refresh=true')) return Response.json({ account });
          return Response.json({ providers: [], projects: [], agents: [], tasks: [], templates: [], models: [] });
        });
        const complete = state().bootstrap();
        const draft = startupHomePrompt(preferences, startup);
        draft.write('new');
        lookup.resolve();
        await complete;
        if (during === 'failed sign-in') assert.equal(await state().loginOpenDesign(), false);
        assert.equal(state().accountStatus.signedIn, false);
        assert.equal(draft.read(), 'earlier\n\nnew');
        draft.write(clear ? 'earlier' : 'earlier\n\nnew text');
        assert.equal(preferences.get(store.homeDraftKey(guest)), 'local');
        assert.equal(preferences.get(unassigned), clear ? 'earlier' : 'earlier\n\nnew text');
        account = original;
        await state().syncAccountOnReturn();
        assert.equal(preferences.get(key), 'old');
        assert.equal(preferences.get(store.homeDraftKey(guest)), 'local');
        assert.equal(preferences.get(unassigned), clear ? 'earlier' : 'earlier\n\nnew text');
      });
    }
  }
}

test('Home reads both generations of locked writing without resurrecting a dismissed copy', async t => {
  const { vite, storage } = await storeFixture(t);
  const { localPreferences, storagePrefix } = await vite.ssrLoadModule('/src/store/preferences.ts');
  const old = storagePrefix + 'homeDrafts';
  storage.set(old, JSON.stringify([[unassigned, 'before upgrade'], ['homeDraft.private', 'private']]));
  assert.equal(localPreferences().get(unassigned), 'before upgrade');
  storage.set(storagePrefix + 'homeRecoveries', JSON.stringify([[unassigned, 'recent']]));
  const draft = localPreferences();
  assert.equal(draft.get(unassigned), 'before upgrade\n\nrecent');
  draft.set(unassigned, draft.get(unassigned) + ' edit');
  assert.equal(localPreferences().get(unassigned), 'before upgrade\n\nrecent edit');
  draft.set(unassigned, '');
  assert.equal(localPreferences().get(unassigned), null);
  assert.equal(localPreferences().get('homeDraft.private'), 'private');
});

for (const action of ['edit', 'clear', 'peer']) {
  test('Home keeps locked writing separate after guest confirmation: ' + action, async t => {
    const { store, vite } = await storeFixture(t);
    const { startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
    const { localPreferences } = await vite.ssrLoadModule('/src/store/preferences.ts');
    const { preferences, startupHomePrompt: startup } = store.useAppStore.getState();
    preferences.set('homeDraft', 'guest');
    const draft = startupHomePrompt(preferences, startup);
    draft.write('x');
    if (action === 'clear') draft.write('');
    store.useAppStore.setState({ accountStatus: locked });
    if (action === 'peer') localPreferences().set('homeDraft', 'peer');
    store.useAppStore.setState({ accountStatus: guest });
    assert.equal(localPreferences().get('homeDraft'), action === 'peer' ? 'peer' : 'guest');
    assert.equal(localPreferences().get(unassigned), action === 'clear' ? null : 'x');
  });
}
