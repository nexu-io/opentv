import type { Locale } from './locale.ts';

export const inputImageNotice: Record<Locale, string> = {
  'zh-CN': '这张图没有通过内容审核，可能包含真人面孔，请换一张再试',
  'en-US': 'This image didn’t pass content review. It may contain a real person’s face. Try a different image.',
  'ja-JP': 'この画像はコンテンツ審査を通過しませんでした。実在の人物の顔が含まれている可能性があります。別の画像でお試しください。',
  'ko-KR': '이 이미지는 콘텐츠 심사를 통과하지 못했습니다. 실제 인물의 얼굴이 포함되어 있을 수 있습니다. 다른 이미지로 다시 시도해 주세요.',
  'vi-VN': 'Ảnh này không qua được kiểm duyệt nội dung. Ảnh có thể chứa khuôn mặt người thật. Hãy thử ảnh khác.',
};

export const outputPolicyNotice: Record<Locale, string> = {
  'zh-CN': '生成结果未通过安全审核，请调整描述后重试',
  'en-US': 'The generated content did not pass safety checks. Adjust your prompt and try again.',
  'ja-JP': '生成されたコンテンツが安全性チェックに合格しませんでした。プロンプトを調整して、もう一度お試しください。',
  'ko-KR': '생성된 콘텐츠가 안전성 검사를 통과하지 못했습니다. 프롬프트를 수정한 후 다시 시도해 주세요.',
  'vi-VN': 'Nội dung đã tạo không qua được kiểm tra an toàn. Hãy chỉnh lại prompt rồi thử lại.',
};
