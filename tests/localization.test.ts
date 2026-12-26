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
  assert.equal(es.app.newProject, 'Nuevo proyecto');
  assert.equal(es.dockAudio.musicDuration, 'Duración de la música');
  assert.equal(es.scriptShots.append, 'Añadir plano');
  assert.equal(es.stageActors.limit(4), 'Máximo de 4 actores en escena');
  assert.equal(es.remake.studio.title, 'Adaptación de series');
  assert.equal(localizedSpec('native audio · 10s', 'es-ES'), 'audio nativo · 10 s');
});
