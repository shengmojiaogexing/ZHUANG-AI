/* Aurora Studio v5.9 · 五渠道模型与预设数据
 * 生图渠道：Google Flow / Google AI Studio / Vertex AI / GRS / New API
 * 对话渠道：Google AI Studio / Vertex AI / GRS / New API
 */
(function (root) {
    'use strict';

    var BUILT_IN_PRESETS = [
        {
            id: 'portrait',
            name: '人像精修',
            category: '人像',
            prompt: '对照片中人物面部进行自然高级的商业人像精修：统一提亮面部肤色，显著弱化黑眼圈、法令纹、痘印与干涩唇纹，同时保留细腻真实的自然皮肤毛孔与肌理质感，微提眼神光与轮廓清晰度。保持原构图、五官长相、表情、透视与光照方向不变，严禁过度磨皮成塑料感或人物漂移。'
        },
        {
            id: 'background',
            name: '场景替换',
            category: '合成',
            prompt: '将照片背景完整替换为干净通透的日落雪山实景风光，使远山景深、空气透视、柔和金色夕阳余晖与环境反光自然融入主体边缘与发丝，让人物边缘的轮廓光与环境色温和谐统一。严格保留主体的长相、姿势、服装、比例与原有主受光逻辑不变。'
        },
        {
            id: 'cinema',
            name: '电影调色',
            category: '调色',
            prompt: '为整张照片进行极具氛围感的电影级专业调色：塑造克制通透的柔和青橙层次对比，高光温润不溢出、暗部通透有细节，保持人物肤色自然红润通透不偏灰发脏，提升整体画面质感与影调层次。严格保持原图构图、人物五官、服装和场景结构不变。'
        },
        {
            id: 'product',
            name: '产品棚拍',
            category: '商业',
            prompt: '对照片中的产品进行商业级棚拍精修重塑：加入干净柔和的主光与清晰利落的轮廓边光，显著提升金属、玻璃、磨砂或织物等真实材质微纹理与精致高光反射，将背景净化为纯净高级的商业棚拍渐变并保留真实自然接触阴影。严格保持产品外形结构、比例和原有文字标识完全不变。'
        },
        {
            id: 'remove',
            name: '路人消除',
            category: '修图',
            prompt: '精准移除照片背景中多余的路人、观众与杂乱物品，严格依据周围地面、墙体与建筑的原有透视消失点、材质纹理、景深虚化及颗粒噪点自然无缝补全空缺区域。保持主体人物、服装、构图和原有光影完全不变，严禁产生模糊涂抹或重复伪影。'
        },
        {
            id: 'relight',
            name: '人像补光',
            category: '人像',
            prompt: '为照片中人物自然增添柔和通透的侧逆暖光与细腻清亮的眼神光，在发丝边缘、肩线与脸侧勾勒出立体唯美的轮廓光层次，提升面部立体感与皮肤通透度，使光影过渡真实可信。严格保持人物五官长相、表情、服装、姿势和背景结构不变。'
        }
    ];

    var MODEL_GROUPS = [
        {
            label: 'Google Flow · 本地协作',
            provider: 'google-flow',
            models: [
                { value: 'google-flow/flow-auto', name: 'Flow 智能协作', note: '自动判断传选区 / 续改' }
            ]
        },
        {
            label: 'Google AI Studio · 官方直连',
            provider: 'google',
            models: [
                { value: 'google/gemini-nano-banana-3', name: 'AI Studio · Nano Banana 3', shortName: 'Nano Banana 3', note: '最新 · 透明底 · 8K' },
                { value: 'google/gemini-nano-banana-2.1', name: 'AI Studio · Nano Banana 2.1', shortName: 'Nano Banana 2.1', note: '主力 · 1K/2K/4K' },
                { value: 'google/gemini-3-pro-image', name: 'AI Studio · Nano Banana Pro', shortName: 'Nano Banana Pro', note: '复杂精修 · 4K' },
                { value: 'google/gemini-3.1-flash-lite-image', name: 'AI Studio · Nano Banana 2 Lite', shortName: 'Nano Banana 2 Lite', note: '极速轻量' },
                { value: 'google/gemini-3.1-flash-image', name: 'AI Studio · Nano Banana 2', shortName: 'Nano Banana 2', note: '多参考 · 4K' }
            ]
        },
        {
            label: 'Vertex AI · 企业节点',
            provider: 'vertex-ai',
            models: [
                { value: 'vertex-ai/gemini-nano-banana-3', name: 'Vertex · Nano Banana 3', shortName: 'Nano Banana 3', note: '最新 · 透明底 · 8K' },
                { value: 'vertex-ai/gemini-nano-banana-2.1', name: 'Vertex · Nano Banana 2.1', shortName: 'Nano Banana 2.1', note: '主力 · 1K/2K/4K' },
                { value: 'vertex-ai/gemini-3-pro-image', name: 'Vertex · Nano Banana Pro', shortName: 'Nano Banana Pro', note: '复杂精修 · 4K' },
                { value: 'vertex-ai/gemini-3.1-flash-lite-image', name: 'Vertex · Nano Banana 2 Lite', shortName: 'Nano Banana 2 Lite', note: '极速轻量' },
                { value: 'vertex-ai/gemini-3.1-flash-image', name: 'Vertex · Nano Banana 2', shortName: 'Nano Banana 2', note: '多参考 · 4K' }
            ]
        },
        {
            label: 'GRS · Nano Banana',
            provider: 'grs',
            models: [
                { value: 'grs/nano-banana-3', name: 'Nano Banana 3', note: '最新 · 1K/2K/4K · 透明/拆图层' },
                { value: 'grs/nano-banana-2.1', name: 'Nano Banana 2.1', note: '主力 · 1K/2K/4K' },
                { value: 'grs/nano-banana-2', name: 'Nano Banana 2', note: '1K/2K/4K · 多比例' },
                { value: 'grs/nano-banana-pro', name: 'Nano Banana Pro', note: '复杂精修 · 1K/2K/4K' },
                { value: 'grs/nano-banana-pro-vt', name: 'Nano Banana Pro VT', note: '文档通道 · 1K/2K/4K' },
                { value: 'grs/nano-banana-2-cl', name: 'Nano Banana 2 CL', note: '稳定通道 · 1K' },
                { value: 'grs/nano-banana-2-2k-cl', name: 'Nano Banana 2 2K CL', note: '稳定通道 · 2K' },
                { value: 'grs/nano-banana-2-4k-cl', name: 'Nano Banana 2 4K CL', note: '稳定通道 · 4K' },
                { value: 'grs/nano-banana-pro-cl', name: 'Nano Banana Pro CL', note: '1K · 维护中' },
                { value: 'grs/nano-banana-pro-vip', name: 'Nano Banana Pro VIP', note: '1K/2K · 维护中' },
                { value: 'grs/nano-banana-pro-4k-vip', name: 'Nano Banana Pro 4K VIP', note: '4K · 维护中' },
                { value: 'grs/nano-banana', name: 'Nano Banana', note: '文档通道 · 1K' },
                { value: 'grs/nano-banana-2-lite', name: 'Nano Banana 2 Lite', note: '轻量 · 维护中' },
                { value: 'grs/nano-banana-fast', name: 'Nano Banana Fast', note: '特价快速 · 维护中' }
            ]
        },
        {
            label: 'GRS · GPT Image',
            provider: 'grs',
            models: [
                { value: 'grs/gpt-image-2.6', name: 'GPT Image 2.6', note: '1K · 支持 GIF/SVG' },
                { value: 'grs/gpt-image-2.6-sunburst', name: 'GPT Image 2.6 Sunburst', note: '1K/2K/4K · 高画质' },
                { value: 'grs/gpt-image-2.6-flare', name: 'GPT Image 2.6 Flare', note: '1K/2K/4K · 快速' },
                { value: 'grs/gpt-image-2.5', name: 'GPT Image 2.5', note: '1K' },
                { value: 'grs/gpt-image-2.5-sunburst', name: 'GPT Image 2.5 Sunburst', note: '1K/2K/4K · 透明底' },
                { value: 'grs/gpt-image-2.5-flare', name: 'GPT Image 2.5 Flare', note: '1K/2K/4K · 透明底' },
                { value: 'grs/gpt-image-2', name: 'GPT Image 2', note: '1K · 指令精准' },
                { value: 'grs/gpt-image-2-vip', name: 'GPT Image 2 VIP', note: '1K/2K/4K · 透明底' }
            ]
        },
        {
            label: 'New API · 中转',
            provider: 'newapi',
            models: [
                { value: 'newapi/gemini-nano-banana-3', name: 'Nano Banana 3 (中转)', note: '中转 · 8K' },
                { value: 'newapi/gemini-nano-banana-2.1', name: 'Nano Banana 2.1 (中转)', note: '中转 · Gemini' },
                { value: 'newapi/gemini-3-pro-image', name: 'Gemini 3 Pro Image', note: '中转 · 高清' },
                { value: 'newapi/gpt-image-1', name: 'GPT Image 1', note: '中转 · OpenAI' }
            ]
        },
        {
            label: '墨墨API · 谷歌系',
            provider: 'momo',
            models: [
                { value: 'momo/[Mo]nano-banana-pro', name: '[Mo] Nano Banana Pro', note: '墨墨 · 8K' },
                { value: 'momo/[O]nano-banana-pro', name: '[O] Nano Banana Pro', note: 'O 线 · 8K' },
                { value: 'momo/[Mo]nano-banana3', name: '[Mo] Nano Banana 3', note: '墨墨 · 8K' },
                { value: 'momo/[yu]gemini-nano-banana-3', name: '[yu] Gemini Nano Banana 3', note: 'yu 线 · 8K' },
                { value: 'momo/[神秘小渠道1]gemini-3-pro-image-preview', name: '[神秘小渠道1] Gemini 3 Pro Image', note: '墨墨 · 预览版' },
                { value: 'momo/[yu]gemini-3-pro-image-preview', name: '[yu] Gemini 3 Pro Image', note: 'yu 线 · 预览版' },
                { value: 'momo/[Mo]nano-banana2', name: '[Mo] Nano Banana 2', note: '墨墨 · Gemini' },
                { value: 'momo/[O]nano-banana2', name: '[O] Nano Banana 2', note: 'O 线 · Gemini' },
                { value: 'momo/[O]nano-banana-2.1', name: '[O] Nano Banana 2.1', note: 'O 线 · Gemini' },
                { value: 'momo/[神秘小渠道1]nano-banana-2.1', name: '[神秘小渠道1] Nano Banana 2.1', note: '墨墨 · Gemini' },
                { value: 'momo/[yu]gemini-nano-banana-2.1', name: '[yu] Gemini Nano Banana 2.1', note: 'yu 线 · Gemini' },
                { value: 'momo/[yu]gemini-3.1-flash-image-preview', name: '[yu] Gemini 3.1 Flash Image', note: 'yu 线 · 快速' },
                { value: 'momo/[神秘小渠道1]gemini-3.1-flash-image-preview', name: '[神秘小渠道1] Gemini 3.1 Flash Image', note: '墨墨 · 快速' }
            ]
        },
        {
            label: '墨墨API · GPT 系',
            provider: 'momo',
            models: [
                { value: 'momo/gpt-image-2.6-flare', name: 'GPT Image 2.6 Flare', note: 'OpenAI · 创意' },
                { value: 'momo/gpt-image-2.6-sunburst', name: 'GPT Image 2.6 Sunburst', note: 'OpenAI · 高饱和' },
                { value: 'momo/gpt-image-2.5-flare', name: 'GPT Image 2.5 Flare', note: 'OpenAI · 创意' },
                { value: 'momo/gpt-image-2.5-sunburst', name: 'GPT Image 2.5 Sunburst', note: 'OpenAI · 高饱和' },
                { value: 'momo/gpt-image-2', name: 'GPT Image 2', note: 'OpenAI · 标准' }
            ]
        },
        {
            label: '墨墨API · 其他',
            provider: 'momo',
            models: [
                { value: 'momo/seedream-5.5', name: 'Seedream 5.5', note: '即梦 · 写实' },
                { value: 'momo/midjourney', name: 'Midjourney', note: 'MJ · 风格化' }
            ]
        }
    ];

    var CHAT_MODEL_GROUPS = [
        {
            label: 'Google AI Studio · 对话',
            provider: 'google',
            models: [
                { value: 'google/gemini-4-hydrogen', name: 'AI Studio · Gemini 4 Hydrogen', shortName: 'Gemini 4 Hydrogen', note: '均衡多模态' },
                { value: 'google/gemini-4-neon', name: 'AI Studio · Gemini 4 Neon', shortName: 'Gemini 4 Neon', note: '旗舰快速' },
                { value: 'google/gemini-4-carbon', name: 'AI Studio · Gemini 4 Carbon', shortName: 'Gemini 4 Carbon', note: '深度推理' },
                { value: 'google/gemini-4-argon', name: 'AI Studio · Gemini 4 Argon', shortName: 'Gemini 4 Argon', note: '高效推理' },
                { value: 'google/gemini-3.5-flash-lite', name: 'AI Studio · Gemini 3.5 Flash-Lite', shortName: 'Gemini 3.5 Flash-Lite', note: '极速轻量' }
            ]
        },
        {
            label: 'Vertex AI · 对话',
            provider: 'vertex-ai',
            models: [
                { value: 'vertex-ai/gemini-4-hydrogen', name: 'Vertex · Gemini 4 Hydrogen', shortName: 'Gemini 4 Hydrogen', note: '均衡多模态' },
                { value: 'vertex-ai/gemini-4-neon', name: 'Vertex · Gemini 4 Neon', shortName: 'Gemini 4 Neon', note: '旗舰快速' },
                { value: 'vertex-ai/gemini-4-carbon', name: 'Vertex · Gemini 4 Carbon', shortName: 'Gemini 4 Carbon', note: '深度推理' },
                { value: 'vertex-ai/gemini-3.5-flash-lite', name: 'Vertex · Gemini 3.5 Flash-Lite', shortName: 'Gemini 3.5 Flash-Lite', note: '极速轻量' }
            ]
        },
        {
            label: 'GRS · Gemini 对话',
            provider: 'grs',
            models: [
                { value: 'grs/gemini-3.8-flash', name: 'GRS · Gemini 3.8 Flash', shortName: 'Gemini 3.8 Flash', note: '推荐 · 快速多模态' },
                { value: 'grs/gemini-3.7-flash', name: 'GRS · Gemini 3.7 Flash', shortName: 'Gemini 3.7 Flash', note: '快速多模态' },
                { value: 'grs/gemini-3.5-flash', name: 'GRS · Gemini 3.5 Flash', shortName: 'Gemini 3.5 Flash', note: '强推理 · 多模态' },
                { value: 'grs/gemini-3.5-flash-lite', name: 'GRS · Gemini 3.5 Flash-Lite', shortName: 'Gemini 3.5 Flash-Lite', note: '极速轻量' },
                { value: 'grs/gemini-3.1-flash-lite', name: 'GRS · Gemini 3.1 Flash-Lite', shortName: 'Gemini 3.1 Flash-Lite', note: '高性价比' },
                { value: 'grs/gemini-3-flash', name: 'GRS · Gemini 3 Flash', shortName: 'Gemini 3 Flash', note: '3.0 快速' },
                { value: 'grs/gemini-2.5-flash', name: 'GRS · Gemini 2.5 Flash', shortName: 'Gemini 2.5 Flash', note: '2.5 快速' },
                { value: 'grs/gemini-3.1-pro', name: 'GRS · Gemini 3.1 Pro', shortName: 'Gemini 3.1 Pro', note: '维护中' },
                { value: 'grs/gemini-3-pro', name: 'GRS · Gemini 3 Pro', shortName: 'Gemini 3 Pro', note: '维护中' },
                { value: 'grs/gemini-2.5-pro', name: 'GRS · Gemini 2.5 Pro', shortName: 'Gemini 2.5 Pro', note: '维护中' }
            ]
        },
        {
            label: 'GRS · GPT 对话',
            provider: 'grs',
            models: [
                { value: 'grs/gpt-6.2-astra', name: 'GRS · GPT 6.2 Astra', shortName: 'GPT 6.2 Astra', note: '旗舰推理' },
                { value: 'grs/gpt-6.2-sol', name: 'GRS · GPT 6.2 Sol', shortName: 'GPT 6.2 Sol', note: '高性价比' },
                { value: 'grs/gpt-6.1-terra', name: 'GRS · GPT 6.1 Terra', shortName: 'GPT 6.1 Terra', note: '通用均衡' },
                { value: 'grs/gpt-6.1-sol', name: 'GRS · GPT 6.1 Sol', shortName: 'GPT 6.1 Sol', note: '高效对话' },
                { value: 'grs/gpt-6-astra', name: 'GRS · GPT 6 Astra', shortName: 'GPT 6 Astra', note: '强推理' },
                { value: 'grs/gpt-5.6-sol', name: 'GRS · GPT 5.6 Sol', shortName: 'GPT 5.6 Sol', note: '深度对话' },
                { value: 'grs/gpt-5.6-terra', name: 'GRS · GPT 5.6 Terra', shortName: 'GPT 5.6 Terra', note: '轻量实用' }
            ]
        },
        {
            label: 'New API · 对话',
            provider: 'newapi',
            models: [
                { value: 'newapi/gemini-4-hydrogen', name: 'New API · Gemini 4 Hydrogen', shortName: 'Gemini 4 Hydrogen', note: '中转' },
                { value: 'newapi/gpt-4o', name: 'New API · GPT-4o', shortName: 'GPT-4o', note: '中转' }
            ]
        },
        {
            label: '墨墨API · 对话',
            provider: 'momo',
            models: [
                { value: 'momo/gemini-2.5-pro', name: '墨墨API · Gemini 2.5 Pro', shortName: 'Gemini 2.5 Pro', note: '墨墨' },
                { value: 'momo/gemini-2.5-flash', name: '墨墨API · Gemini 2.5 Flash', shortName: 'Gemini 2.5 Flash', note: '墨墨' },
                { value: 'momo/gpt-4o', name: '墨墨API · GPT-4o', shortName: 'GPT-4o', note: '墨墨' },
                { value: 'momo/gpt-5', name: '墨墨API · GPT-5', shortName: 'GPT-5', note: '墨墨' },
                { value: 'momo/claude-sonnet-4-5', name: '墨墨API · Claude Sonnet 4.5', shortName: 'Claude 4.5', note: '墨墨' },
                { value: 'momo/deepseek-v3.2', name: '墨墨API · DeepSeek V3.2', shortName: 'DeepSeek V3.2', note: '墨墨' }
            ]
        }
    ];

    var CHAT_MODELS = [];
    CHAT_MODEL_GROUPS.forEach(function (grp) {
        grp.models.forEach(function (m) {
            CHAT_MODELS.push({
                value: m.value,
                name: m.name,
                shortName: m.shortName || m.name,
                note: m.note || '',
                provider: grp.provider
            });
        });
    });

    var PROVIDERS = {
        'google-flow': {
            id: 'google-flow',
            name: 'Google Flow',
            keyField: 'googleFlowApiKey',
            urlField: 'googleFlowApiUrl',
            urlPlaceholder: 'http://127.0.0.1:18765',
            optionalKey: true,
            keyHint: '在桌面端点击顶部「展开 Flow」并进入项目页即可免 Key 直连。'
        },
        google: {
            id: 'google',
            name: 'Google AI Studio',
            keyField: 'googleApiKey',
            urlField: 'googleApiUrl',
            urlPlaceholder: 'https://generativelanguage.googleapis.com',
            optionalKey: false,
            keyHint: '填写 Google AI Studio 获取的 Gemini API Key（AIza...）。'
        },
        'vertex-ai': {
            id: 'vertex-ai',
            name: 'Vertex AI',
            keyField: 'vertexApiKey',
            urlField: 'vertexApiUrl',
            urlPlaceholder: 'https://aiplatform.googleapis.com',
            optionalKey: false,
            keyHint: '填写 Vertex AI Express API Key（免 Project 直连）或 GCP Access Token。'
        },
        grs: {
            id: 'grs',
            name: 'GRS',
            keyField: 'imgApiKey',
            urlField: 'imgApiUrl',
            urlPlaceholder: '留空 = 自动按国内/海外线直连',
            optionalKey: false,
            keyHint: '填写 GRS 的 API Key。'
        },
        newapi: {
            id: 'newapi',
            name: 'New API',
            keyField: 'newApiKey',
            urlField: 'newApiUrl',
            urlPlaceholder: 'http://127.0.0.1:3000',
            optionalKey: false,
            keyHint: '填写 New API 中转站地址与 sk-... 密钥。'
        },
        momo: {
            id: 'momo',
            name: '墨墨API',
            keyField: 'momoApiKey',
            urlField: 'momoApiUrl',
            urlPlaceholder: 'https://api.momoapi.icu',
            optionalKey: false,
            keyHint: '墨墨API 中转独立密钥（默认 https://api.momoapi.icu，与 New API 互不影响）。'
        },
        'newapi-openai': {
            id: 'newapi',
            name: 'New API',
            keyField: 'newApiKey',
            urlField: 'newApiUrl',
            urlPlaceholder: 'http://127.0.0.1:3000',
            optionalKey: false,
            keyHint: '填写 New API 中转站地址与 sk-... 密钥。'
        },
        'newapi-gemini': {
            id: 'newapi',
            name: 'New API',
            keyField: 'newApiKey',
            urlField: 'newApiUrl',
            urlPlaceholder: 'http://127.0.0.1:3000',
            optionalKey: false,
            keyHint: '填写 New API 中转站地址与 sk-... 密钥。'
        }
    };

    function parseProvider(value) {
        var text = String(value || '').trim().toLowerCase();
        if (!text) return 'google-flow';
        if (text.indexOf('google-flow/') === 0 || text.indexOf('flow/') === 0) return 'google-flow';
        if (text.indexOf('google/') === 0 || text.indexOf('aistudio/') === 0 || text.indexOf('google-ai-studio/') === 0) return 'google';
        if (text.indexOf('vertex-ai/') === 0 || text.indexOf('vertex/') === 0) return 'vertex-ai';
        if (text.indexOf('newapi/') === 0 || text.indexOf('newapi-openai/') === 0 || text.indexOf('newapi-gemini/') === 0) return 'newapi';
        if (text.indexOf('momo/') === 0) return 'momo';
        if (text.indexOf('grs/') === 0) return 'grs';
        return 'grs';
    }

    function modelName(value) {
        var text = String(value || '').trim();
        var lower = text.toLowerCase();
        var prefixes = ['google-flow/', 'flow/', 'google-ai-studio/', 'aistudio/', 'google/', 'vertex-ai/', 'vertex/', 'newapi-openai/', 'newapi-gemini/', 'newapi/', 'momo/', 'grs/'];
        for (var i = 0; i < prefixes.length; i++) {
            if (lower.indexOf(prefixes[i]) === 0) return text.slice(prefixes[i].length).trim() || text;
        }
        return text;
    }

    function findModel(value) {
        var wanted = String(value || '').toLowerCase();
        // 兼容旧版 flow-img2img / context-edit 自动映射到统一智能模型
        if (wanted === 'google-flow/flow-img2img' || wanted === 'google-flow/context-edit'
            || wanted === 'google-flow/flow-native' || wanted === 'google-flow/flow-browser') {
            wanted = 'google-flow/flow-auto';
        }
        for (var g = 0; g < MODEL_GROUPS.length; g++) {
            var list = MODEL_GROUPS[g].models;
            for (var i = 0; i < list.length; i++) {
                if (list[i].value.toLowerCase() === wanted) {
                    return {
                        value: list[i].value,
                        name: list[i].name,
                        note: list[i].note,
                        provider: MODEL_GROUPS[g].provider,
                        group: MODEL_GROUPS[g].label
                    };
                }
            }
        }
        var provider = parseProvider(wanted);
        return {
            value: value || 'google-flow/flow-auto',
            name: modelName(value) || 'Flow 智能协作',
            note: '自定义模型',
            provider: provider,
            group: (PROVIDERS[provider] && PROVIDERS[provider].name) || provider
        };
    }

    function providerInfo(value) {
        var key = PROVIDERS[value] ? value : parseProvider(value);
        return Object.assign({ id: key }, PROVIDERS[key] || PROVIDERS.grs);
    }

    function builtIns() {
        return BUILT_IN_PRESETS.map(function (p) {
            return Object.assign({ builtIn: true }, p);
        });
    }

    root.MalouData = {
        builtInPresets: builtIns,
        modelGroups: MODEL_GROUPS,
        chatModelGroups: CHAT_MODEL_GROUPS,
        chatModels: CHAT_MODELS,
        providers: PROVIDERS,
        providerInfo: providerInfo,
        findModel: findModel,
        modelName: modelName,
        parseProvider: parseProvider
    };
})(window);
