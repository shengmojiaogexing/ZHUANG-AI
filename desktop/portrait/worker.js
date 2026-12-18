'use strict';

/**
 * portrait/worker.js — 人像精修本地推理工作线程
 * 与橙子AI人像精修核心保持一致的操作集，模型全部来自插件内置 models 目录。
 */

const { parentPort } = require('worker_threads');
const work = require('./core/portrait/work');

const OPS = {
  init: work.init,
  prep: work.prep,
  loadFull: work.loadFull,
  precompute: work.precompute,
  preflat: work.preflat,
  apply: work.apply,
  flat: work.flat,
  exportImg: work.exportImg,
  forget: work.forget,
  jawDepth: work.jawDepth,
  releaseAll: work.releaseAll
};

let chain = Promise.resolve();
parentPort.on('message', (e) => {
  const { id, op, args } = e || {};
  chain = chain.then(async () => {
    try {
      const fn = OPS[op];
      if (!fn) throw new Error('未知人像步骤：' + op);
      const result = await fn(args || {});
      parentPort.postMessage({ id, ok: true, result });
    } catch (err) {
      parentPort.postMessage({ id, ok: false, error: String((err && err.message) || err) });
    }
  });
});
