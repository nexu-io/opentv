import { BRAND, DISPLAY_NAMES } from '../../../shared/brand.ts';
import type { Locale } from './locale.ts';

const localH3Keywords = 'local minimax h3 video freevideo comfyui sglang h3c gpu 本地视频 H3 本地 视频 免费 tela serve tela :8765';

export const settingsNav = {
  'zh-CN': {
    searchPlaceholder: '搜索设置...',
    clearSearch: '清除搜索',
    noMatchingSettings: '未找到相关设置',
    noMatchingSettingsHint: '试试其他关键词，或清除搜索查看全部设置',
    nav: {
      navigationAria: '设置导航',
      sectionsAria: '设置分区',
      goBack: '返回',
      groups: {
        personal: '个人',
        modelsConnections: '模型与连接',
        preferences: '偏好设置',
        resources: '资源',
      },
      items: {
        account: '账号',
        usage: '订阅与用量',
        providers: '模型供应商',
        'local-h3': '本地视频 H3',
        openskydive: 'OpenSkydive',
        defaults: '默认 Agent 与模型',
        local: '本机 Agent',
        mcp: 'MCP · 连接 Agent',
        general: '通用',
        appearance: '外观',
        privacy: '隐私与数据',
        help: '帮助',
        about: `关于 ${BRAND.displayName}`,
      },
      keywords: {
        account: 'account login opendesign oauth profile 账号 登录',
        usage: 'subscription & usage billing plan credits cost 订阅与用量 订阅 用量 积分',
        providers: 'model providers models atlascloud fal wavespeed openai byok api key 模型供应商 供应商 模型',
        'local-h3': localH3Keywords,
        openskydive: 'openskydive opendive voice vision dexter qwen vl mlx 语音 操控 看屏 本地模型 权限',
        defaults: 'default agent & models text image video audio 默认 Agent 与模型 默认 模型',
        local: 'local agents opendesign go codex claude antigravity agy opencode hermes cursor gemini 本机 Agent 本地 本机',
        mcp: 'mcp · connect agent server stdio http tools MCP · 连接 Agent 插件 连接',
        general: 'general language locale canvas shortcuts followups 通用 语言 画布 快捷键',
        appearance: 'appearance theme dark light system 外观 主题 深色 浅色',
        privacy: 'privacy & data telemetry diagnostics zip ffmpeg local folder 隐私与数据 隐私 数据 诊断',
        help: 'help docs feedback support community feishu 帮助 反馈 社区 飞书交流群',
        about: `about ${DISPLAY_NAMES.join(' ').toLowerCase()} version open source license 关于 ${DISPLAY_NAMES.join(' ')} 关于 版本`,
      },
    },
  },
  'en-US': {
    searchPlaceholder: 'Search settings...',
    clearSearch: 'Clear search',
    noMatchingSettings: 'No matching settings',
    noMatchingSettingsHint: 'Try another keyword or clear the search to browse all sections.',
    nav: {
      navigationAria: 'Settings navigation',
      sectionsAria: 'Settings sections',
      goBack: 'Go back',
      groups: {
        personal: 'Personal',
        modelsConnections: 'Models & connections',
        preferences: 'Preferences',
        resources: 'Resources',
      },
      items: {
        account: 'Account',
        usage: 'Subscription & usage',
        providers: 'Model providers',
        'local-h3': 'Local MiniMax H3',
        openskydive: 'OpenSkydive',
        defaults: 'Default Agent & models',
        local: 'Local Agents',
        mcp: 'MCP · Connect Agent',
        general: 'General',
        appearance: 'Appearance',
        privacy: 'Privacy & data',
        help: 'Help',
        about: `About ${BRAND.displayName}`,
      },
      keywords: {
        account: 'account login opendesign oauth profile 账号 登录',
        usage: 'subscription & usage billing plan credits cost 订阅与用量 订阅 用量 积分',
        providers: 'model providers models atlascloud fal wavespeed openai byok api key 模型供应商 供应商 模型',
        'local-h3': localH3Keywords,
        openskydive: 'openskydive opendive voice vision dexter qwen vl mlx 语音 操控 看屏 本地模型 权限',
        defaults: 'default agent & models text image video audio 默认 Agent 与模型 默认 模型',
        local: 'local agents opendesign go codex claude antigravity agy opencode hermes cursor gemini 本机 Agent 本地 本机',
        mcp: 'mcp · connect agent server stdio http tools MCP · 连接 Agent 插件 连接',
        general: 'general language locale canvas shortcuts followups 通用 语言 画布 快捷键',
        appearance: 'appearance theme dark light system 外观 主题 深色 浅色',
        privacy: 'privacy & data telemetry diagnostics zip ffmpeg local folder 隐私与数据 隐私 数据 诊断',
        help: 'help docs feedback support community discord 帮助 反馈',
        about: `about ${DISPLAY_NAMES.join(' ').toLowerCase()} version open source license 关于 ${DISPLAY_NAMES.join(' ')} 关于 版本`,
      },
    },
  },
  'es-ES': {
    searchPlaceholder: 'Buscar en ajustes…',
    clearSearch: 'Borrar búsqueda',
    noMatchingSettings: 'No se encontraron ajustes',
    noMatchingSettingsHint: 'Prueba con otra palabra o borra la búsqueda para ver todas las secciones.',
    nav: {
      navigationAria: 'Navegación de ajustes',
      sectionsAria: 'Secciones de ajustes',
      goBack: 'Volver',
      groups: {
        personal: 'Personal',
        modelsConnections: 'Modelos y conexiones',
        preferences: 'Preferencias',
        resources: 'Recursos',
      },
      items: {
        account: 'Cuenta',
        usage: 'Suscripción y uso',
        providers: 'Proveedores',
        'local-h3': 'MiniMax H3 local',
        openskydive: 'OpenSkydive',
        defaults: 'Agente y modelos',
        local: 'Agentes locales',
        mcp: 'MCP · Conectar agente',
        general: 'General',
        appearance: 'Apariencia',
        privacy: 'Privacidad y datos',
        help: 'Ayuda',
        about: `Acerca de ${BRAND.displayName}`,
      },
      keywords: {
        account: 'cuenta inicio sesión opendesign oauth perfil',
        usage: 'suscripción uso facturación plan créditos coste',
        providers: 'proveedor modelo atlascloud fal wavespeed openai byok clave api',
        'local-h3': localH3Keywords + ' video gratis',
        openskydive: 'openskydive opendive voz visión pantalla permisos dexter qwen vl mlx',
        defaults: 'predeterminado texto imagen video audio',
        local: 'agentes locales opendesign go codex claude antigravity agy opencode hermes cursor gemini',
        mcp: 'conexión servidor stdio http herramientas complementos',
        general: 'idioma lenguaje lienzo atajos mensajes de seguimiento',
        appearance: 'apariencia tema oscuro claro sistema',
        privacy: 'privacidad datos telemetría diagnóstico zip ffmpeg carpeta local',
        help: 'ayuda documentación comentarios asistencia comunidad discord',
        about: `acerca de ${DISPLAY_NAMES.join(' ').toLowerCase()} versión código abierto licencia`,
      },
    },
  },
} as const;

// Windows uses a custom title bar without a visible native Help menu.
export function settingsNavFor(locale: Locale, windowsUpdates: boolean) {
  const labels = settingsNav[locale === 'es-ES' || locale === 'zh-CN' ? locale : 'en-US'];
  if (!windowsUpdates) return labels;
  const { nav } = labels;
  return {
    ...labels,
    nav: {
      ...nav,
      items: { ...nav.items, about: locale === 'zh-CN' ? '关于与更新' : locale === 'es-ES' ? 'Acerca de y actualizaciones' : 'About & Updates' },
      keywords: { ...nav.keywords, about: nav.keywords.about + (locale === 'es-ES' ? ' buscar actualizaciones' : ' check for updates 检查更新 升级') },
    },
  };
}
