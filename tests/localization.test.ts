import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeStrings } from '../desktop/src/i18n.ts';
import { storageText } from '../shared/storage.ts';
import { locales, systemLocale } from '../web/src/i18n/locale.ts';
import { languageNames, systemLanguageLabel } from '../web/src/i18n/language-names.ts';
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

test('language detection matches the full primary subtag', t => {
  t.mock.getter(navigator, 'languages', () => ['kok-IN', 'en-US']);
  t.mock.getter(navigator, 'language', () => 'kok-IN');
  assert.equal(systemLocale(), 'en-US');
  t.mock.getter(navigator, 'languages', () => ['vi-VN']);
  t.mock.getter(navigator, 'language', () => 'vi-VN');
  assert.equal(systemLocale(), 'vi-VN');
  t.mock.getter(navigator, 'languages', () => ['ko-KR']);
  t.mock.getter(navigator, 'language', () => 'ko-KR');
  assert.equal(systemLocale(), 'ko-KR');
  t.mock.getter(navigator, 'languages', () => ['zh_CN']);
  t.mock.getter(navigator, 'language', () => 'zh_CN');
  assert.equal(systemLocale(), 'zh-CN');
  t.mock.getter(navigator, 'languages', () => ['vi_VN']);
  t.mock.getter(navigator, 'language', () => 'vi_VN');
  assert.equal(systemLocale(), 'vi-VN');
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
