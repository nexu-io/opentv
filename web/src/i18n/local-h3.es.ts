import type { LocalH3SystemRequirementsCopy, LocalH3EngineModeCopy, LocalH3ExternalServerCopy } from './local-h3.ts';

export const esSystemRequirements: LocalH3SystemRequirementsCopy = {
  title: 'Requisitos del sistema',
  currentBadge: 'Actual',
  expandLabel: 'Mostrar',
  collapseLabel: 'Ocultar',
  columns: {
    item: 'Componente',
    minimum: 'Mínimo',
    recommended: 'Recomendado',
  },
  platforms: [
    {
      platform: 'darwin',
      tabLabel: 'macOS',
      engine: 'Metal h3.c integrado',
      rows: [
        { key: 'chip', label: 'Chip', minimum: 'Apple Silicon (serie M)', recommended: 'M3 / M4 / M5 Max' },
        { key: 'memory', label: 'RAM unificada', minimum: '24 GB (lectura continua desde SSD)', recommended: '64 GB o más (pico de unos 33–40 GB)' },
        { key: 'os', label: 'Sistema operativo', minimum: 'macOS 15+', recommended: 'macOS 15+' },
        { key: 'storage', label: 'Almacenamiento', minimum: 'SSD NVMe de 140 GB o más (FL2VA ocupa unos 135 GB y admite SSD externos)' },
        { key: 'engine', label: 'Motor', minimum: 'Metal h3.c nativo integrado (sin aplicaciones externas)' },
      ],
    },
    {
      platform: 'win32',
      tabLabel: 'Windows',
      engine: 'h3-ncnn-vulkan / FreeVideo / ComfyUI',
      rows: [
        { key: 'gpu', label: 'GPU', minimum: 'GPU compatible con Vulkan (NVIDIA / AMD / Intel Arc)', recommended: 'NVIDIA RTX 4090 / 5090 o RX 9060 XT o superior' },
        { key: 'vram', label: 'VRAM', minimum: '6 GB de VRAM (BF16 sin cuantizar con h3-ncnn-vulkan)', recommended: '16–32 GB de VRAM' },
        { key: 'ram', label: 'RAM del sistema', minimum: '4 GB de RAM (lectura de pesos desde disco)', recommended: '32–64 GB de RAM o más' },
        { key: 'storage', label: 'Almacenamiento', minimum: 'SSD de 50 GB o más (cuantizado) / 140 GB o más (BF16)', recommended: 'SSD NVMe de 140 GB o más' },
        { key: 'engine', label: 'Motor', minimum: 'h3-ncnn-vulkan (sin Python ni CUDA), FreeVideo o ComfyUI' },
      ],
    },
    {
      platform: 'linux',
      tabLabel: 'Linux / Remoto',
      engine: 'h3-ncnn-vulkan / ComfyUI / SGLang',
      rows: [
        { key: 'gpu', label: 'GPU', minimum: 'GPU compatible con Vulkan (NVIDIA / AMD / Intel Arc)', recommended: 'Una o varias GPU con mucha VRAM' },
        { key: 'vram', label: 'VRAM', minimum: '6 GB de VRAM (BF16 sin cuantizar con h3-ncnn-vulkan)', recommended: '24–80 GB (BF16 completo requiere 2 × 80 GB)' },
        { key: 'ram', label: 'RAM del sistema', minimum: '4 GB de RAM (lectura de pesos desde disco)', recommended: '64–128 GB de RAM o más' },
        { key: 'storage', label: 'Almacenamiento', minimum: 'SSD de 50 GB o más (cuantizado) / 140 GB o más (BF16)', recommended: 'SSD NVMe de 140 GB o más' },
        { key: 'engine', label: 'Motor', minimum: 'h3-ncnn-vulkan (Vulkan), ComfyUI (8188) o SGLang (30000 / 8000)' },
      ],
    },
  ],
  cloudNote:
    'Con h3-ncnn-vulkan, las GPU Vulkan con poca VRAM (NVIDIA, AMD o Intel, a partir de 4 GB de RAM y 6 GB de VRAM) pueden ejecutar MiniMax H3 en BF16 sin cuantizar. Si no tienes GPU o espacio en el SSD, usa minimax/h3-developer en la nube (unos 0,015 USD/s).',
};

export const esEngineMode: LocalH3EngineModeCopy = {
  sectionTitle: 'Modo del motor de inferencia',
  standardTabMac: 'Estándar · Metal h3.c',
  standardTabOther: 'Estándar · FreeVideo / ComfyUI',
  ncnnTab: 'Bajo consumo de VRAM · h3-ncnn-vulkan',
  ncnnTag: '4 GB de RAM + 6 GB de VRAM',
  autoBadge: 'Recomendado',
  ncnnSummary:
    'Motor Vulkan portátil con lectura de pesos desde disco y VAE por bloques. Ejecuta MiniMax H3 en BF16 sin cuantizar (video y audio estéreo) a partir de 4 GB de RAM y 6 GB de VRAM, sin Python ni CUDA, en NVIDIA, AMD, Intel y Mac.',
  standardSummaryMac:
    'Metal h3.c nativo integrado para Apple Silicon con al menos 24 GB de RAM unificada. Cambia a h3-ncnn-vulkan de bajo consumo de VRAM para reducir el uso de memoria o usar Vulkan.',
  standardSummaryOther:
    'Recomendado para GPU NVIDIA RTX 30/40/50 con al menos 8 GB. Cambia a h3-ncnn-vulkan de bajo consumo de VRAM para GPU de 6 GB, GPU Vulkan de AMD o Intel o una instalación portátil sin Python.',
  speedLabel: 'Velocidad con poca VRAM',
  speedFast: 'Rápido (rough-mode 2)',
  speedQuality: 'Calidad exacta (BF16 de 50 pasos)',
  portableMissingWeightsBadge: 'Motor portátil listo · Faltan los pesos',
  lowVramReadyBadge: 'Vulkan de bajo consumo de VRAM · Listo para descargar',
  oneClickDownloadCta: 'Descargar y activar',
};

export const esExternalServer: LocalH3ExternalServerCopy = {
  title: 'Conectar tu servidor local o de red (LAN)',
  badge: 'Tela / SGLang / ComfyUI',
  expandLabel: 'Mostrar',
  collapseLabel: 'Ocultar',
  description:
    '¿Ya usas tela serve (puerto predeterminado 8765), SGLang (30000) o ComfyUI (8188) en este equipo o en un equipo con GPU de tu red local? Verifica y conecta el servidor directamente sin incluir binarios externos.',
  urlLabel: 'URL del servidor',
  urlPlaceholder: 'http://127.0.0.1:8765 o http://192.168.x.x:8765',
  apiKeyLabel: 'Clave de API (opcional)',
  apiKeyPlaceholder: 'Solo si el servidor usa --api-key',
  connectCta: 'Probar y conectar',
  connectingCta: 'Conectando…',
  connectedToast: 'Servidor local externo conectado',
  connectFailedToast: 'No se pudo conectar al servidor externo',
  presetTela: 'Tela :8765',
  presetSglang: 'SGLang :30000',
  presetComfy: 'ComfyUI :8188',
};
