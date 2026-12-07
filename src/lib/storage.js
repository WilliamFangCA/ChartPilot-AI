/**
 * 本機設定與狀態儲存管理 (chrome.storage.local)
 * 完全保存在使用者瀏覽器本地，不經過任何第三方伺服器。
 */

export const STORAGE_KEYS = {
  API_CONFIG: 'cp_api_config',
  THEME: 'cp_theme',
  PREFS: 'cp_preferences',
  SESSIONS: 'cp_chat_sessions',
  ACTIVE_SESSION: 'cp_active_session',
  TEMPLATES_COPILOT: 'cp_templates_copilot',
  TEMPLATES_PINE: 'cp_templates_pine',
  LOCAL_DRAWINGS: 'cp_local_drawings',
};

/**
 * 內建 API 供應商預設集（使用者可隨時自訂 API 地址、API Key 與模型名稱）
 */
export const PROVIDER_PRESETS = {
  custom: {
    id: 'custom',
    name: '自訂 API 端點 (OpenAI 相容)',
    protocol: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6.2-astra',
    suggestedModels: ['gpt-6.2-astra', 'gpt-6.2-sol', 'claude-opus-5-5', 'gemini-4-carbon', 'deepseek-v4-pro'],
    placeholderUrl: 'https://your-api-endpoint.com/v1',
    placeholderKey: 'sk-...',
    keyOptional: true,
    hint: '支援任何相容 OpenAI /v1/chat/completions 格式的中轉站、企業閘道、OneAPI、NewAPI、DeepSeek、xAI 或本地 Ollama (http://localhost:11434/v1)。',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI 官方',
    protocol: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6.2-astra',
    suggestedModels: ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
    placeholderUrl: 'https://api.openai.com/v1',
    placeholderKey: 'sk-proj-...',
    keyOptional: false,
    hint: '直連 OpenAI 官方 API，完整支援串流輸出、圖片視覺分析與多輪工具呼叫。',
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    protocol: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-opus-5-5',
    suggestedModels: [
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ],
    placeholderUrl: 'https://api.anthropic.com/v1',
    placeholderKey: 'sk-ant-...',
    keyOptional: false,
    hint: '採用 Anthropic 原生 /v1/messages 協議（亦支援相容 Claude 原生格式的反向代理端點），撰寫 Pine Script v6 能力極強。',
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    protocol: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-4-carbon',
    suggestedModels: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash'],
    placeholderUrl: 'https://generativelanguage.googleapis.com/v1beta',
    placeholderKey: 'AIzaSy...',
    keyOptional: false,
    hint: '採用 Google Gemini 原生 v1beta 協議，支援長上下文、圖表視覺辨識與 Function Calling。',
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-opus-5.5',
    suggestedModels: [
      'anthropic/claude-opus-5.5',
      'anthropic/claude-sonnet-5.5',
      'openai/gpt-6.2-astra',
      'google/gemini-4-carbon',
      'deepseek/deepseek-v4.1-flash',
    ],
    placeholderUrl: 'https://openrouter.ai/api/v1',
    placeholderKey: 'sk-or-v1-...',
    keyOptional: false,
    hint: '透過單一 OpenRouter 金鑰即可自由切換 Claude、GPT、Gemini、DeepSeek 等數百種模型。',
  },
};

export const DEFAULT_TEMPLATES = {
  copilot: [
    {
      id: 'tpl-full-plan',
      name: '完整盤面解析與畫線',
      body: '請完整分析目前這張圖表：先讀取近期 K 線並計算關鍵支撐與壓力區間，直接在圖表上畫出支撐區、壓力區與關鍵水平價位；接著依結構與動能給我多空偏見、進場價、停損、停利與盈虧比計畫，並在圖上畫出對應的多/空倉位框，最後說明哪個價位跌破或突破會讓此觀點失效。',
    },
    {
      id: 'tpl-sr-zones',
      name: '標記支撐與壓力區',
      body: '請讀取當前圖表的 K 線數據，找出最重要的支撐與壓力區間，直接用矩形區間（附標籤）與水平線畫在圖表上，並簡短說明每個價位的重要性。',
    },
    {
      id: 'tpl-smc',
      name: 'SMC 結構與 FVG 缺口',
      body: '請對當前圖表執行 SMC 聰明錢結構分析（Swing 高低點、BOS/CHoCH 與未回補的 FVG 公允價值缺口），把最重要的供需區與缺口畫在圖表上並解讀目前趨勢。',
    },
    {
      id: 'tpl-mtf',
      name: '多時框共振檢查',
      body: '請幫我檢查目前商品在大時框與當前時框的趨勢方向與動能指標（如 EMA 50/200 與 RSI），整理多時框是否共振，並在當前時框標出關鍵價位。',
    },
    {
      id: 'tpl-clear',
      name: '清空圖表繪圖',
      body: '請幫我清除目前圖表上所有的繪圖物件，保留技術指標。',
    },
  ],
  pine: [
    {
      id: 'tpl-pine-ema',
      name: '雙均線趨勢策略 (含 ATR 停損)',
      body: '請幫我用 Pine Script v6 寫一個雙 EMA（預設 9 與 21）交叉策略：包含趨勢過濾（200 EMA）、基於 ATR 的動態停損與停利倍數輸入參數、只用已收盤 K 棒確認訊號不重繪，並在圖表上畫出進出場標記與均線。',
    },
    {
      id: 'tpl-pine-bb-rsi',
      name: '布林通道 + RSI 均值回歸指標',
      body: '請用 Pine Script v6 撰寫一個結合布林通道與 RSI 超買超賣的均值回歸指標（indicator），當價格觸及下軌且 RSI < 30 標示做多訊號、觸及上軌且 RSI > 70 標示做空訊號，並附帶 alertcondition 快訊條件。',
    },
    {
      id: 'tpl-pine-audit',
      name: '檢查目前腳本是否重繪 (Repaint)',
      body: '請讀取我目前在 Pine 編輯器打開的腳本，幫我做完整程式碼健檢：檢查是否有未來函數、request.security 重繪風險或邏輯漏洞，指出具體行號與改進建議（先不要直接覆寫）。',
    },
    {
      id: 'tpl-pine-fix',
      name: '修復編輯器內的編譯錯誤',
      body: '請讀取我目前 Pine 編輯器裡的腳本與所有編譯錯誤標記，幫我修復所有紅字錯誤，保持原本的交易邏輯不變，並確認通過編譯檢查。',
    },
  ],
};

function createDefaultApiConfig() {
  const profiles = {};
  for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
    profiles[id] = {
      protocol: preset.protocol,
      baseUrl: preset.defaultBaseUrl,
      apiKey: '',
      model: preset.defaultModel,
    };
  }
  return {
    activeProvider: 'custom',
    temperature: 0.2,
    profiles,
  };
}

export async function getApiConfig() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.API_CONFIG);
  const def = createDefaultApiConfig();
  const saved = data?.[STORAGE_KEYS.API_CONFIG];
  if (!saved || typeof saved !== 'object') return def;

  const mergedProfiles = { ...def.profiles };
  if (saved.profiles && typeof saved.profiles === 'object') {
    for (const [id, prof] of Object.entries(saved.profiles)) {
      if (mergedProfiles[id]) {
        mergedProfiles[id] = { ...mergedProfiles[id], ...prof };
      } else {
        mergedProfiles[id] = prof;
      }
    }
  }

  const activeProvider = PROVIDER_PRESETS[saved.activeProvider] ? saved.activeProvider : 'custom';
  return {
    activeProvider,
    temperature: typeof saved.temperature === 'number' ? saved.temperature : 0.2,
    profiles: mergedProfiles,
  };
}

export async function saveApiConfig(config) {
  await chrome.storage.local.set({ [STORAGE_KEYS.API_CONFIG]: config });
}

export function getActiveEndpoint(apiConfig) {
  const providerId = apiConfig?.activeProvider || 'custom';
  const preset = PROVIDER_PRESETS[providerId] || PROVIDER_PRESETS.custom;
  const profile = apiConfig?.profiles?.[providerId] || {
    protocol: preset.protocol,
    baseUrl: preset.defaultBaseUrl,
    apiKey: '',
    model: preset.defaultModel,
  };
  return {
    providerId,
    providerName: preset.name,
    protocol: profile.protocol || preset.protocol,
    baseUrl: (profile.baseUrl || preset.defaultBaseUrl || '').trim(),
    apiKey: (profile.apiKey || '').trim(),
    model: (profile.model || preset.defaultModel || '').trim(),
    temperature: typeof apiConfig?.temperature === 'number' ? apiConfig.temperature : 0.2,
    keyOptional: !!preset.keyOptional,
  };
}

export function isEndpointConfigured(endpoint) {
  if (!endpoint.baseUrl || !endpoint.model) return false;
  if (!endpoint.apiKey) {
    // 本地端點（如 Ollama / LM Studio）允許免填 API Key
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.)/i.test(endpoint.baseUrl);
    return isLocal;
  }
  return true;
}

export async function getTheme() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.THEME);
  return data?.[STORAGE_KEYS.THEME] === 'dark' ? 'dark' : 'light';
}

export async function setTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  await chrome.storage.local.set({ [STORAGE_KEYS.THEME]: next });
  return next;
}

const DEFAULT_AVATAR_COLOR = '#2962ff';

function sanitizeAvatar(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const color = /^#[0-9a-f]{6}$/i.test(String(obj.color || '')) ? obj.color : DEFAULT_AVATAR_COLOR;
  if (obj.type === 'image' && typeof obj.value === 'string' && obj.value.startsWith('data:image/')) {
    return { type: 'image', value: obj.value, color };
  }
  if (obj.type === 'emoji' && typeof obj.value === 'string' && obj.value.trim()) {
    return { type: 'emoji', value: obj.value.trim().slice(0, 8), color };
  }
  return { type: 'initial', value: '', color };
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

function sanitizeHexColor(raw, fallback = DEFAULT_AVATAR_COLOR) {
  return /^#[0-9a-f]{6}$/i.test(String(raw || '').trim()) ? String(raw).trim().toLowerCase() : fallback;
}

export async function getPreferences() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.PREFS);
  const saved = data?.[STORAGE_KEYS.PREFS] || {};
  const chatFontSize = clampInt(saved.chatFontSize ?? saved.fontSize, 11, 22, 13);
  const uiFontSize = clampInt(saved.uiFontSize, 10, 18, 12);
  const userName = typeof saved.userName === 'string' ? saved.userName.trim().slice(0, 30) : '';
  return {
    confirmDestructive: saved.confirmDestructive !== false,
    autoVerifyPine: saved.autoVerifyPine !== false,
    defaultMode: saved.defaultMode === 'pine' ? 'pine' : 'copilot',
    chatFontSize,
    uiFontSize,
    accentColor: sanitizeHexColor(saved.accentColor, DEFAULT_AVATAR_COLOR),
    onboardingDone: saved.onboardingDone === true,
    userName,
    userAvatar: sanitizeAvatar(saved.userAvatar),
  };
}

export async function savePreferences(patch) {
  const cur = await getPreferences();
  const merged = { ...cur, ...patch };
  const next = {
    confirmDestructive: merged.confirmDestructive !== false,
    autoVerifyPine: merged.autoVerifyPine !== false,
    defaultMode: merged.defaultMode === 'pine' ? 'pine' : 'copilot',
    chatFontSize: clampInt(merged.chatFontSize, 11, 22, 13),
    uiFontSize: clampInt(merged.uiFontSize, 10, 18, 12),
    accentColor: sanitizeHexColor(merged.accentColor, DEFAULT_AVATAR_COLOR),
    onboardingDone: merged.onboardingDone === true,
    userName: typeof merged.userName === 'string' ? merged.userName.trim().slice(0, 30) : '',
    userAvatar: sanitizeAvatar(merged.userAvatar),
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.PREFS]: next });
  return next;
}

export async function getTemplates(mode) {
  const key = mode === 'pine' ? STORAGE_KEYS.TEMPLATES_PINE : STORAGE_KEYS.TEMPLATES_COPILOT;
  const data = await chrome.storage.local.get(key);
  const list = data?.[key];
  if (Array.isArray(list) && list.length > 0) return list;
  return DEFAULT_TEMPLATES[mode === 'pine' ? 'pine' : 'copilot'];
}

export async function saveTemplates(mode, list) {
  const key = mode === 'pine' ? STORAGE_KEYS.TEMPLATES_PINE : STORAGE_KEYS.TEMPLATES_COPILOT;
  await chrome.storage.local.set({ [key]: list.slice(0, 30) });
}

export async function getSessions() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.SESSIONS);
  return Array.isArray(data?.[STORAGE_KEYS.SESSIONS]) ? data[STORAGE_KEYS.SESSIONS] : [];
}

export async function upsertSession(session) {
  const list = await getSessions();
  const idx = list.findIndex((s) => s.id === session.id);
  if (idx >= 0) {
    list[idx] = session;
  } else {
    list.unshift(session);
  }
  // 最多保留最近 40 筆對話紀錄，避免撐爆 storage
  const trimmed = list
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 40);
  await chrome.storage.local.set({ [STORAGE_KEYS.SESSIONS]: trimmed });
}

export async function deleteSession(sessionId) {
  const list = await getSessions();
  const next = list.filter((s) => s.id !== sessionId);
  await chrome.storage.local.set({ [STORAGE_KEYS.SESSIONS]: next });
}

export async function clearAllSessions() {
  await chrome.storage.local.remove([STORAGE_KEYS.SESSIONS, STORAGE_KEYS.ACTIVE_SESSION]);
}

function normalizeSymbolKey(symbol) {
  return String(symbol || '').trim().toUpperCase();
}

export async function getLocalDrawingsMap() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.LOCAL_DRAWINGS);
  const map = data?.[STORAGE_KEYS.LOCAL_DRAWINGS];
  return map && typeof map === 'object' ? map : {};
}

export async function getLocalDrawingsForSymbol(symbol) {
  const key = normalizeSymbolKey(symbol);
  if (!key) return null;
  const map = await getLocalDrawingsMap();
  if (map[key]) return map[key];
  // 容錯：若交易所前綴略有不同（如延遲報價前綴），嘗試比對 Ticker
  const ticker = key.includes(':') ? key.split(':').pop() : key;
  for (const [k, v] of Object.entries(map)) {
    const kt = k.includes(':') ? k.split(':').pop() : k;
    if (kt === ticker && Array.isArray(v?.specs) && v.specs.length > 0) {
      return v;
    }
  }
  return null;
}

export async function saveLocalDrawingsForSymbol(symbol, specs) {
  const key = normalizeSymbolKey(symbol);
  if (!key) throw new Error('無法取得當前商品代號。');
  const map = await getLocalDrawingsMap();
  map[key] = {
    symbol: key,
    updatedAt: Date.now(),
    specs: Array.isArray(specs) ? specs : [],
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.LOCAL_DRAWINGS]: map });
  return map[key];
}

export async function deleteLocalDrawingsForSymbol(symbol) {
  const key = normalizeSymbolKey(symbol);
  if (!key) return;
  const map = await getLocalDrawingsMap();
  delete map[key];
  await chrome.storage.local.set({ [STORAGE_KEYS.LOCAL_DRAWINGS]: map });
}

