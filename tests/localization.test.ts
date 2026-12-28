import assert from 'node:assert/strict';
import { test } from 'node:test';
import updatePromptStrings from '../desktop/src/i18n/update-prompts.json' with { type: 'json' };
import { creationNames } from '../server/projects/default-names.ts';
import { turnLanguage } from '../server/agents/turn-language.ts';
import { extractPersistedUiPreferences } from '../shared/ui-preferences.ts';
import { nativeStrings, resolveNativeLocale } from '../desktop/src/i18n.ts';
import { storageText } from '../shared/storage.ts';
import { languageNames, systemLanguageLabel, locales, systemLocale } from '../web/src/i18n/locale.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

function messageKeys(dictionary: object, prefix = ''): string[] {
  return Object.entries(dictionary).flatMap(([key, value]) => {
    const path = prefix + key;
    if (value && typeof value === 'object') return messageKeys(value, path + '.');
    if (typeof value === 'function') return [path + '(' + value.length + ')'];
    assert.ok(typeof value === 'string', 'Invalid translation at ' + path);
    return [path];
  }).sort();
}

test('all desktop locales provide the same messages, formatters and button labels', () => {
  for (const locale of locales) {
    assert.deepEqual(messageKeys(updatePromptStrings[locale]), messageKeys(updatePromptStrings['en-US']), locale);
    assert.deepEqual(messageKeys(nativeStrings[locale]), messageKeys(nativeStrings['en-US']), locale);
  }
});

test('storage, pricing and language labels cover the supported locales', async t => {
  const server = await createTestViteModuleLoader(t);
  const { pricingLabels, pricingText, pricingUnavailable, workspaceUnavailable } =
    await server.ssrLoadModule('/src/i18n/pricing.ts');
  for (const labels of [languageNames, systemLanguageLabel, pricingLabels, pricingUnavailable, workspaceUnavailable]) {
    assert.deepEqual(messageKeys(labels), [...locales].sort());
  }
  for (const locale of locales) {
    assert.deepEqual(messageKeys(storageText[locale]), messageKeys(storageText['en-US']), locale);
    assert.deepEqual(messageKeys(pricingText(locale)), messageKeys(pricingText('en-US')), locale);
  }
});

test('the renderer falls back to English for unsupported device languages', t => {
  t.mock.getter(navigator, 'languages', () => ['fr-FR']);
  t.mock.getter(navigator, 'language', () => 'fr-FR');
  assert.equal(systemLocale(), 'en-US');
});

test('all web locales resolve every translation key and retain localized navigation', async t => {
  const server = await createTestViteModuleLoader(t);
  const { getTranslations, zh, navigationOverrides } = await server.ssrLoadModule('/src/i18n/index.ts');
  for (const locale of locales) {
    assert.deepEqual(messageKeys(getTranslations(locale)), messageKeys(zh), locale);
  }

  // English fallback is intentional outside this set. A missing override would
  // otherwise silently revert a translated label to English.
  for (const locale of ['ja-JP', 'ko-KR']) {
    const { app } = getTranslations(locale);
    for (const key of [
      'cloudBalanceLabel', 'apiBalanceLabel', 'home', 'projects', 'assets', 'plugins',
      'community', 'academy', 'featured', 'challenge', 'language', 'feedback', 'settings',
      'signIn', 'signOut', 'byokMode', 'help', 'shortcuts', 'darkMode', 'lightMode',
      'newProject', 'projectSwitcher',
    ]) {
      assert.ok(Object.hasOwn(navigationOverrides[locale], key), locale + '.app.' + key);
      assert.equal(app[key], navigationOverrides[locale][key]);
    }
  }
});

test('Spanish regional preferences survive system detection, persistence and project creation', async t => {
  t.mock.getter(navigator, 'languages', () => ['es-419', 'en-US']);
  assert.equal(systemLocale(), 'es-ES');
  assert.equal(languageNames['es-ES'], 'Español');
  for (const tag of ['es', 'es-ES', 'es-MX', 'es-419', 'ES_ar']) {
    assert.deepEqual(extractPersistedUiPreferences({ locale: tag }), { locale: 'es-ES' });
    assert.equal(resolveNativeLocale('system', () => tag), 'es-ES');
    assert.equal((await creationNames(tag, async () => 'en-US')).canvas, 'Lienzo');
  }
  assert.equal(nativeStrings['es-ES'].newProject, 'Nuevo proyecto');
  assert.match(turnLanguage('es-ES').instruction, /Spanish \(es-ES\)/);
});

test('Spanish Studio includes navigation, shots, staging, adaptation and pricing units', async t => {
  const server = await createTestViteModuleLoader(t);
  const { getTranslations } = await server.ssrLoadModule('/src/i18n/index.ts');
  const { localizedSpec } = await server.ssrLoadModule('/src/i18n/pricing.ts');
  const es = getTranslations('es-ES');
  const { getInteractiveStudioCopy } = await server.ssrLoadModule('/src/i18n/interactive-studio.ts');
  const interactive = getInteractiveStudioCopy('es-ES');
  for (const section of ['toolbar', 'chrome', 'storyboard', 'hub', 'studio', 'graph', 'topology']) {
    assert.deepEqual(messageKeys(interactive[section]), messageKeys(getInteractiveStudioCopy('en-US')[section]));
  }
  assert.equal(interactive.toolbar.labels.canvas, 'Lienzo de nodos');
  assert.equal(interactive.storyboard.media, 'Archivos del proyecto');
  assert.equal(interactive.hub.buildTree, 'Crear árbol de la historia');
  assert.equal(interactive.graph.newEnding, 'Nuevo final');
  const { getInteractiveShareCopy } = await server.ssrLoadModule('/src/i18n/interactive-share.ts');
  const { getInteractivePlayerCopy } = await server.ssrLoadModule('/src/i18n/interactive-player.ts');
  assert.equal(getInteractiveShareCopy('es-ES').button, 'Compartir');
  const player = getInteractivePlayerCopy('es-ES');
  assert.deepEqual(messageKeys(player), messageKeys(getInteractivePlayerCopy('en-US')));
  assert.equal(player.storyTree, 'Árbol de la historia');
  assert.equal(player.issue({ code: 'missing_entry' }), 'Elige una escena inicial.');
  assert.equal(interactive.studio.issues(1), '1 problema');
  assert.equal(interactive.studio.issues(2), '2 problemas');
  assert.equal(es.home.projectActions.canvases, 'lienzos');
  assert.equal(es.app.newProject, 'Nuevo proyecto');
  assert.equal(es.dockAudio.musicDuration, 'Duración de la música');
  assert.equal(es.scriptShots.append, 'Añadir plano');
  assert.equal(es.stageActors.limit(4), 'Máximo de 4 actores en escena');
  assert.equal(es.director3d.openDesk, 'Abrir mesa de dirección 3D');
  assert.equal(es.director3d.rail.lighting, 'Luz');
  assert.equal(es.director3d.poses.run, 'Correr');
  assert.equal(es.director3d.camNumber(7), 'Cám. 7');
  assert.match(es.director3d.framePrompt('El andén', 'Luz, Inés'), /«El andén».*Luz, Inés/);
  assert.equal(es.remake.studio.title, 'Adaptación de series');
  const guide = es.remake.studio.guide;
  assert.equal(guide.links(2, 1), '2 personajes · 1 relación');
  assert.equal(guide.shots(1), '1 plano');
  assert.equal(guide.fallback['no-track'], 'El original no tiene pista de audio');
  assert.equal(guide.stage.twist, 'Giro');
  assert.equal(guide.prompt(guide.tags[0]), 'Adapta la trama con el tema «Herederas intercambiadas». Ajusta el ritmo a la nueva historia.');
  assert.equal(guide.include('No cambies el final', 'Misterio'), 'No cambies el final — incluye «Misterio».');
  assert.equal(localizedSpec('native audio · 10s', 'es-ES'), 'audio nativo · 10 s');
});
