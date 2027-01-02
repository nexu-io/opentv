import type {
  LocalH3EngineModeCopy,
  LocalH3ExternalServerCopy,
  LocalH3SystemRequirementsCopy,
} from './local-h3.ts';

export const localH3ViSystemRequirements: LocalH3SystemRequirementsCopy = {
  title: 'Yêu cầu hệ thống',
  currentBadge: 'Hiện tại',
  expandLabel: 'Hiện',
  collapseLabel: 'Ẩn',
  columns: {
    item: 'Thành phần',
    minimum: 'Tối thiểu',
    recommended: 'Khuyến nghị',
  },
  platforms: [
    {
      platform: 'darwin',
      tabLabel: 'macOS',
      engine: 'Metal h3.c đi kèm',
      rows: [
        { key: 'chip', label: 'Chip', minimum: 'Apple Silicon (dòng M)', recommended: 'M3 / M4 / M5 Max' },
        { key: 'memory', label: 'RAM hợp nhất', minimum: '24 GB (phát trực tuyến từ SSD)', recommended: '64 GB+ (đỉnh ~33–40 GB)' },
        { key: 'os', label: 'Hệ điều hành', minimum: 'macOS 15+', recommended: 'macOS 15+' },
        { key: 'storage', label: 'Lưu trữ', minimum: '≥ 140 GB SSD NVMe (FL2VA ~135 GB, hỗ trợ SSD ngoài)' },
        { key: 'engine', label: 'Engine', minimum: 'Metal h3.c gốc đi kèm (không cần ứng dụng ngoài)' },
      ],
    },
    {
      platform: 'win32',
      tabLabel: 'Windows',
      engine: 'h3-ncnn-vulkan / FreeVideo / ComfyUI',
      rows: [
        { key: 'gpu', label: 'GPU', minimum: 'GPU Vulkan (NVIDIA / AMD / Intel Arc)', recommended: 'NVIDIA RTX 4090 / 5090 hoặc RX 9060 XT+' },
        { key: 'vram', label: 'VRAM', minimum: '6 GB VRAM (BF16 không lượng tử hóa qua h3-ncnn-vulkan)', recommended: '16–32 GB VRAM' },
        { key: 'ram', label: 'RAM hệ thống', minimum: '4 GB RAM (phát trực tuyến trọng số từ đĩa)', recommended: '32–64 GB+ RAM' },
        { key: 'storage', label: 'Lưu trữ', minimum: '≥ 50 GB SSD (lượng tử hóa) / ≥ 140 GB (BF16)', recommended: '≥ 140 GB SSD NVMe' },
        { key: 'engine', label: 'Engine', minimum: 'h3-ncnn-vulkan (không cần Python/CUDA), FreeVideo hoặc ComfyUI' },
      ],
    },
    {
      platform: 'linux',
      tabLabel: 'Linux / Từ xa',
      engine: 'h3-ncnn-vulkan / ComfyUI / SGLang',
      rows: [
        { key: 'gpu', label: 'GPU', minimum: 'GPU Vulkan (NVIDIA / AMD / Intel Arc)', recommended: 'Một hoặc nhiều GPU VRAM lớn' },
        { key: 'vram', label: 'VRAM', minimum: '6 GB VRAM (BF16 không lượng tử hóa qua h3-ncnn-vulkan)', recommended: '24–80 GB (BF16 đầy đủ cần 2×80 GB)' },
        { key: 'ram', label: 'RAM hệ thống', minimum: '4 GB RAM (phát trực tuyến trọng số từ đĩa)', recommended: '64–128 GB+ RAM' },
        { key: 'storage', label: 'Lưu trữ', minimum: '≥ 50 GB SSD (lượng tử hóa) / ≥ 140 GB (BF16)', recommended: '≥ 140 GB SSD NVMe' },
        { key: 'engine', label: 'Engine', minimum: 'h3-ncnn-vulkan (Vulkan), ComfyUI (8188) hoặc SGLang (30000 / 8000)' },
      ],
    },
  ],
  cloudNote:
    'GPU Vulkan VRAM thấp (từ 4 GB RAM + 6 GB VRAM trên NVIDIA/AMD/Intel) có thể chạy MiniMax H3 BF16 không lượng tử hóa qua h3-ncnn-vulkan; không có GPU hoặc thiếu dung lượng SSD thì dùng đám mây minimax/h3-developer (~$0.015/giây).',
};

export const localH3ViEngineMode: LocalH3EngineModeCopy = {
  sectionTitle: 'Chế độ engine suy luận',
  standardTabMac: 'Tiêu chuẩn · Metal h3.c',
  standardTabOther: 'Tiêu chuẩn · FreeVideo / ComfyUI',
  ncnnTab: 'VRAM thấp · h3-ncnn-vulkan',
  ncnnTag: '4GB RAM + 6GB VRAM',
  autoBadge: 'Khuyến nghị',
  ncnnSummary:
    'Engine Vulkan di động (phát trực tuyến trọng số từ đĩa + VAE chia ô): chạy MiniMax H3 BF16 không lượng tử hóa (video + âm thanh stereo) từ 4 GB RAM + 6 GB VRAM, không cần Python hay CUDA, trên NVIDIA, AMD, Intel và Mac.',
  standardSummaryMac:
    'Metal h3.c gốc đi kèm cho Apple Silicon có RAM hợp nhất từ 24 GB. Chuyển sang h3-ncnn-vulkan VRAM thấp bất cứ lúc nào để dùng ít bộ nhớ hơn hoặc suy luận Vulkan.',
  standardSummaryOther:
    'Tốt nhất cho GPU NVIDIA RTX 30/40/50 từ 8 GB. Chuyển sang h3-ncnn-vulkan VRAM thấp cho GPU 6 GB, GPU Vulkan AMD/Intel hoặc cài đặt di động không cần Python.',
  speedLabel: 'Tốc độ VRAM thấp',
  speedFast: 'Nhanh (rough-mode 2)',
  speedQuality: 'Chất lượng chuẩn (BF16 50 bước)',
  portableMissingWeightsBadge: 'Engine di động đã sẵn sàng · Thiếu trọng số',
  lowVramReadyBadge: 'Vulkan VRAM thấp · Sẵn sàng tải xuống',
  oneClickDownloadCta: 'Tải xuống & Bật',
};

export const localH3ViExternalServer: LocalH3ExternalServerCopy = {
  title: 'Kết nối máy chủ tại máy / LAN có sẵn (BYO)',
  badge: 'Tela / SGLang / ComfyUI',
  expandLabel: 'Hiện',
  collapseLabel: 'Ẩn',
  description:
    'Bạn đã chạy tela serve (mặc định :8765), SGLang (:30000) hoặc ComfyUI (:8188) tại máy hoặc trên máy GPU trong LAN? Hãy xác minh và kết nối trực tiếp mà không cần đóng gói binary bên ngoài.',
  urlLabel: 'URL máy chủ',
  urlPlaceholder: 'http://127.0.0.1:8765 hoặc http://192.168.x.x:8765',
  apiKeyLabel: 'API Key (tùy chọn)',
  apiKeyPlaceholder: 'Chỉ cần nếu máy chủ dùng --api-key',
  connectCta: 'Kiểm tra & Kết nối',
  connectingCta: 'Đang kết nối...',
  connectedToast: 'Đã kết nối máy chủ tại máy bên ngoài',
  connectFailedToast: 'Không kết nối được máy chủ bên ngoài',
  presetTela: 'Tela :8765',
  presetSglang: 'SGLang :30000',
  presetComfy: 'ComfyUI :8188',
};
