import { BRAND } from '../../../shared/brand.ts';
import type { Locale } from './locale.ts';

export const mcpZh = {
  mcpEndpoint: 'HTTP Streamable MCP 地址',
  copyFailed: '复制失败，请允许访问剪贴板后重试。',
  privateConfig: '配置含会话令牌，仅粘贴到信任的客户端。',
  syncRetry: '同步失败。请检查宿主配置后重新同步。',
  repair: '一键修复',
  verifyFailed: '配置已更新，但连接验证失败',
  staleSession: 'HTTP 会话授权或地址已失效。选择「一键修复」重新连接本机服务。',
  httpSession: `重启 ${BRAND.displayName} 后，手动复制的 HTTP 配置会失效。请重新复制配置，或使用受管 Stdio 自动重连。`,
  httpAvailability: `使用 HTTP 时请保持 ${BRAND.displayName} 运行。`,
};

export const mcpEn = {
  mcpEndpoint: 'HTTP Streamable MCP Endpoint',
  copyFailed: 'Allow clipboard access and try copying again.',
  privateConfig: 'This configuration includes a session token. Paste it only into a trusted client.',
  syncRetry: 'Sync failed. Check the host configuration and try again.',
  repair: 'Repair',
  verifyFailed: 'Setup finished, but connection verification failed',
  staleSession: 'HTTP session authorization or address is stale. Choose Repair to reconnect to this app.',
  httpSession: `Copied HTTP settings expire when ${BRAND.displayName} restarts. Copy them again or use Managed Stdio to reconnect automatically.`,
  httpAvailability: `Keep ${BRAND.displayName} open to use HTTP.`,
};

export const mcpAssetToolsZh = {
  opentv_list_assets: {
    summary: '列出项目内已生成或导入的图片、视频、音频、脚本与 3D 资产。',
    keywords: '素材 资产 列表 媒体 文件',
  },
  opentv_extract_video_frame: {
    summary: '从本地视频截取首帧、尾帧或指定时间的画面，保存为 PNG，默认创建图片节点。',
    keywords: '视频 截帧 首帧 尾帧 当前帧 图片 PNG',
  },
  opentv_import_asset: {
    summary: '一步导入本地图片、视频、音频、字幕或脚本文件并登记为项目素材。',
    keywords: '导入 本地 文件 素材 图片 视频 音频 字幕',
  },
  opentv_inspect_media: {
    summary: '用 FFprobe 验收媒体文件的时长、分辨率、帧率、音轨与编码质量。',
    keywords: '媒体 验收 检测 信息 分辨率 时长 ffprobe',
  },
};

export const mcpVi = {
  mcpEndpoint: 'Địa chỉ MCP HTTP Streamable',
  copyFailed: 'Hãy cho phép truy cập bộ nhớ tạm rồi sao chép lại.',
  privateConfig: 'Cấu hình này chứa mã phiên. Chỉ dán vào ứng dụng khách đáng tin cậy.',
  syncRetry: 'Đồng bộ thất bại. Kiểm tra cấu hình máy chủ rồi thử lại.',
  repair: 'Sửa chữa',
  verifyFailed: 'Đã cập nhật cấu hình, nhưng kiểm tra kết nối thất bại',
  staleSession: 'Quyền hoặc địa chỉ phiên HTTP đã hết hiệu lực. Chọn Sửa chữa để kết nối lại với ứng dụng này.',
  httpSession: `Cấu hình HTTP đã sao chép sẽ hết hiệu lực khi ${BRAND.displayName} khởi động lại. Hãy sao chép lại, hoặc dùng Stdio được quản lý để tự kết nối lại.`,
  httpAvailability: `Hãy giữ ${BRAND.displayName} đang mở khi dùng HTTP.`,
};

export const mcpAssetToolsVi = {
  opentv_list_assets: {
    summary: 'Liệt kê hình ảnh, video, âm thanh, kịch bản và tài nguyên 3D đã tạo hoặc đã nhập trong dự án.',
    keywords: 'tài nguyên tư liệu danh sách phương tiện tệp',
  },
  opentv_extract_video_frame: {
    summary: 'Trích khung đầu, khung cuối hoặc khung tại thời điểm chỉ định từ video trên máy, lưu thành PNG và mặc định tạo nút hình ảnh.',
    keywords: 'video trích khung khung đầu khung cuối khung hiện tại hình ảnh PNG',
  },
  opentv_import_asset: {
    summary: 'Nhập trong một bước tệp hình ảnh, video, âm thanh, phụ đề hoặc kịch bản trên máy và đăng ký thành tư liệu của dự án.',
    keywords: 'nhập máy tệp tư liệu hình ảnh video âm thanh phụ đề',
  },
  opentv_inspect_media: {
    summary: 'Dùng FFprobe kiểm tra thời lượng, độ phân giải, tốc độ khung hình, rãnh âm thanh và chất lượng mã hoá của tệp phương tiện.',
    keywords: 'phương tiện kiểm tra thông tin độ phân giải thời lượng ffprobe',
  },
};

const mcpAssetToolsByLocale: Partial<Record<Locale, Record<string, { summary: string; keywords: string }>>> = {
  'zh-CN': mcpAssetToolsZh,
  'vi-VN': mcpAssetToolsVi,
};

export function mcpAssetToolsFor(locale: Locale) {
  return mcpAssetToolsByLocale[locale];
}
