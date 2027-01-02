import { BRAND } from './brand.ts';
import type { MediaInputDiagnostic } from './media-refs.ts';
import diagnosticTemplates from './node-validation-diagnostics.json' with { type: 'json' };
import videoErrorCopy from './video-error-copy.json' with { type: 'json' };

export type NodeValidationCopyLocale = 'zh-CN' | 'en-US' | 'ja-JP' | 'ko-KR' | 'vi-VN';

// Vietnamese validation messages, merged into VALIDATION_MESSAGES by
// node-validation.ts so that file stays within its size budget.
export const validationMessagesVi: Record<string, string> = {
  text_missing_input: 'Nút văn bản thiếu dữ liệu đầu vào hợp lệ. Nhập văn bản/câu lệnh, chọn một mẫu có sẵn, hoặc kết nối một nút thượng nguồn có nội dung.',
  script_missing_input: 'Nút kịch bản thiếu dữ liệu đầu vào hợp lệ. Nhập câu lệnh câu chuyện hoặc kết nối một nút văn bản thượng nguồn.',
  director_missing_input: 'Nút đạo diễn thiếu dữ liệu đầu vào hợp lệ. Nhập câu lệnh câu chuyện hoặc kết nối một nút văn bản thượng nguồn.',
  image_t2i_missing_prompt: 'Chế độ văn bản thành hình ảnh cần một câu lệnh hoặc một nút văn bản thượng nguồn.',
  image_reference_model_conflict: 'Mô hình này chỉ nhận văn bản. Chọn một mô hình chỉnh sửa hình ảnh hoặc gỡ ảnh tham chiếu.',
  image_i2i_missing_source: 'Chế độ hình ảnh thành hình ảnh cần một nút hình ảnh thượng nguồn hoặc một hình ảnh nguồn đã tải lên.',
  image_upscale_missing_source: 'Nâng cấp độ phân giải hình ảnh cần một nút hình ảnh thượng nguồn hoặc một hình ảnh nguồn đã tải lên.',
  upscale_invalid_spec: 'Cài đặt nâng cấp độ phân giải không được hỗ trợ. Chọn tỉ lệ nâng cấp hoặc độ phân giải đầu ra được hỗ trợ.',
  video_t2v_missing_prompt: 'Chế độ văn bản thành video cần một câu lệnh hoặc một nút văn bản thượng nguồn.',
  video_i2v_missing_first_frame: 'Chế độ hình ảnh thành video cần một nút hình ảnh thượng nguồn hoặc một hình ảnh khung đầu đã tải lên.',
  video_frame_reference_conflict: 'không thể trộn khung đầu hoặc khung cuối với ảnh tham chiếu. Gỡ các hình ảnh thừa, tắt tham chiếu nhân vật, hoặc dùng chế độ tham chiếu thành video (ví dụ Magi-2).',
  video_flf_mode_required: videoErrorCopy.firstLastModeRequired['vi-VN'],
  video_flf_missing_frames: 'Chế độ khung đầu–khung cuối cần cả hình ảnh khung đầu và khung cuối.',
  video_flf_missing_first_frame: 'Chế độ khung đầu–khung cuối đang thiếu hình ảnh khung đầu.',
  video_flf_missing_last_frame: 'Chế độ khung đầu–khung cuối đang thiếu hình ảnh khung cuối. Cung cấp cả khung đầu và khung cuối.',
  video_ref_unsupported: videoErrorCopy.video_ref_unsupported['vi-VN'],
  video_ref_invalid: videoErrorCopy.video_ref_invalid['vi-VN'],
  video_ref_role: videoErrorCopy.video_ref_role['vi-VN'],
  video_ref_missing_image: 'Chế độ tham chiếu thành video cần một nút hình ảnh thượng nguồn hoặc một ảnh tham chiếu đã tải lên.',
  video_extend_missing_video: 'Chế độ nối dài video cần một nút video thượng nguồn hoặc một video nguồn đã tải lên.',
  video_upscale_missing_video: 'Chế độ nâng cấp độ phân giải video cần một nút video thượng nguồn hoặc một video nguồn đã tải lên.',
  video_v2v_missing_video: 'Chế độ video thành video cần một nút video thượng nguồn hoặc một video nguồn đã tải lên.',
  video_lipsync_missing_video_and_audio: 'Chế độ khớp khẩu hình cần cả một video nguồn và một rãnh âm thanh.',
  video_lipsync_missing_video: 'Chế độ khớp khẩu hình đang thiếu một video nguồn.',
  video_lipsync_missing_audio: 'Chế độ khớp khẩu hình đang thiếu một rãnh âm thanh.',
  video_lipsync_input_conflict: 'Chế độ khớp khẩu hình có nhiều dữ liệu đầu vào. Ngắt kết nối các nguồn thừa hoặc gỡ tài sản thừa để chỉ giữ một video và một rãnh âm thanh.',
  video_lipsync_model_conflict: 'Mô hình đã chọn xung đột với chế độ khớp khẩu hình. Chọn một mô hình khớp khẩu hình để giữ rãnh âm thanh.',
  audio_tts_missing_text: 'Chế độ văn bản thành giọng nói cần văn bản thoại, một câu lệnh, hoặc một nút văn bản thượng nguồn.',
  audio_sfx_missing_prompt: 'Chế độ hiệu ứng âm thanh cần một câu lệnh hiệu ứng âm thanh hoặc một nút văn bản thượng nguồn.',
  audio_bgm_missing_prompt: 'Chế độ nhạc/nhạc nền cần một câu lệnh nhạc hoặc một nút văn bản thượng nguồn.',
  editor_missing_media: 'Nút trình dựng cần ít nhất một đoạn video hoặc hình ảnh thượng nguồn.',
  media_input_cross_project: `Công cụ này không thể dùng phương tiện từ một dự án khác. Trong ${BRAND.displayName}, sao chép phương tiện vào dự án hiện tại, chọn bản sao rồi thử lại.`,
  media_input_missing: 'Một tệp phương tiện đầu vào thượng nguồn bị thiếu trên đĩa. Tải lên lại hoặc thay thế trước khi chạy.',
  media_input_empty: 'Một tệp phương tiện đầu vào thượng nguồn trống (0 byte). Thay bằng một tệp hợp lệ trước khi chạy.',
  media_input_corrupt: 'Một tệp phương tiện đầu vào thượng nguồn bị hỏng hoặc không đọc được. Thay bằng một tệp hợp lệ trước khi chạy.',
};

// Locales without a dedicated entry fall back to English, except Chinese.
export const validationFallbackKey: Record<NodeValidationCopyLocale, 'zh' | 'en'> = {
  'zh-CN': 'zh',
  'en-US': 'en',
  'ja-JP': 'en',
  'ko-KR': 'en',
  'vi-VN': 'en',
};

interface MediaDiagnosticCopy {
  single: (diag: MediaInputDiagnostic, label: string) => string;
  part: (diag: MediaInputDiagnostic, label: string) => string;
  invalidList: (parts: string[]) => string;
  nodeMessage: (label: string, message: string) => string;
}

type DiagnosticTemplates = typeof diagnosticTemplates['en-US'];

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}

function diagnosticCopy(templates: DiagnosticTemplates): MediaDiagnosticCopy {
  return {
    single: (diag, label) => {
      const kind = templates.kind[diag.kind];
      const file = diag.kind === 'audio' ? templates.audioFile : kind;
      const template = diag.reason === 'empty'
        ? templates.singleEmpty
        : diag.reason === 'missing'
          ? (diag.kind === 'image' ? templates.singleMissingImage : templates.singleMissing)
          : diag.reason === 'wrong_kind'
            ? templates.singleWrongKind
            : templates.singleCorrupt;
      return fill(template, { kind, file, label });
    },
    part: (diag, label) => {
      const kind = templates.kind[diag.kind];
      const reasonTemplate = diag.reason === 'empty'
        ? templates.partEmpty
        : diag.reason === 'missing'
          ? templates.partMissing
          : diag.reason === 'wrong_kind'
            ? templates.partWrongKind
            : templates.partCorrupt;
      return fill(templates.part, { kind, label, reason: fill(reasonTemplate, { kind }) });
    },
    invalidList: (parts) => fill(templates.invalidList, { parts: parts.join(templates.partSeparator) }),
    nodeMessage: (label, message) => fill(templates.nodeMessage, { label, message }),
  };
}

const enCopy = diagnosticCopy(diagnosticTemplates['en-US']);

export const mediaDiagnosticCopy: Record<NodeValidationCopyLocale, MediaDiagnosticCopy> = {
  'zh-CN': diagnosticCopy(diagnosticTemplates['zh-CN']),
  'en-US': enCopy,
  'ja-JP': enCopy,
  'ko-KR': enCopy,
  'vi-VN': diagnosticCopy(diagnosticTemplates['vi-VN']),
};
