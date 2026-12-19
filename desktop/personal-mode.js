'use strict';

/**
 * personal-mode.js — 个人自用特化版开关与服务器上传配置
 * 正常版本保持 enabled: false；构建个人自用版时启用并填入服务器个人上传密钥。
 */
module.exports = {
    enabled: false,
    uploadKey: '',
    galleryUrl: 'https://zero-ai.cloud/api/app/gallery/upload',
    recordsUrl: 'https://zero-ai.cloud/api/app/records',
    promptsUrl: 'https://zero-ai.cloud/api/app/prompts'
};
