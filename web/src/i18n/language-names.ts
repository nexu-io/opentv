import type { Locale } from './locale.ts';

// Kept out of locale.ts so the eager store chunk does not ship picker labels.
export const languageNames: Record<Locale, string> = {
  'zh-CN': '简体中文',
  'en-US': 'English',
  'ja-JP': '日本語',
  'ko-KR': '한국어',
  'vi-VN': 'Tiếng Việt',
};

export const systemLanguageLabel: Record<Locale, string> = {
  'zh-CN': '跟随系统',
  'en-US': 'System',
  'ja-JP': 'システム設定',
  'ko-KR': '시스템 설정',
  'vi-VN': 'Theo hệ thống',
};
