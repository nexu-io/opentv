import copy from './compatible-edit.json' with { type: 'json' };
import type { ModelDescriptor } from './types.ts';

export const editCopy = {
  ...copy,
  'ja-JP': copy['en-US'],
  'ko-KR': copy['en-US'],
  'vi-VN': {
    unconfirmed: 'Chưa xác nhận mô hình này hỗ trợ chỉnh sửa ảnh tham chiếu. Kiểm tra giao thức chỉnh sửa trong Cài đặt.',
    missing_endpoint: 'Nhà cung cấp này không có điểm cuối khả dụng cho tác vụ này.',
    editing_unsupported: 'Mô hình này không hỗ trợ chỉnh sửa ảnh tham chiếu.',
  },
};

// Only the resolved protocol is authoritative. An unknown alias can claim edits
// in /models without having a sender configured for it.
export function editFailure(model: ModelDescriptor): { code: keyof typeof copy['en-US'] } {
  const info = model.compatible;
  const declared = info?.declared;
  if (declared?.supportsImageEdits === false || declared?.supportsReferenceImages === false ||
      declared?.maxInputImages === 0 || info?.protocol === 'ark-images') return { code: 'editing_unsupported' };
  if (info?.source === 'manual' || info?.source === 'known' || info?.protocol?.startsWith('openai-images-edit')) {
    return { code: 'missing_endpoint' };
  }
  return { code: 'unconfirmed' };
}
