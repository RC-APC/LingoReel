/**
 * 回归测试：popup / 生词本页的 MV3 通信层（v1.0.18）
 * ------------------------------------------------------------
 * 报障：设置面板点「测试连接」，换了很多家 API 都报
 *       「❌ 后台连接断开，正在重连…」——其实 HTTP 请求根本没发出去。
 *
 * 根因：v1.0.12 已把后台改成只监听 chrome.runtime.onMessage（删掉 onConnect），
 *       但 popup.js / vocab.js 还残留 v1.0.10 的 chrome.runtime.connect 长连接端口。
 *       端口一连上就因「无接收方」立刻断开，pending 请求在发出前就被 resolve 成连接错误，
 *       所以跟 Key / Base URL / 模型名完全无关。
 *
 * 这个测试故意在 chrome 桩里**保留 connect 且模拟立刻断开**：
 *   - 源码级：任何调用方再出现 chrome.runtime.connect / lrPort 都直接红；
 *   - 端到端：点「测试连接」必须真的发出 sendMessage({type:'testLlm'})；
 *     旧的端口代码会拿到「后台连接断开」，新版必须完全不碰 connect 且显示成功。
 * 用法：node test-popup-comm.js  （需要 jsdom，与 test-popup-llm.js 相同）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const DIR = __dirname;
const popupJs = fs.readFileSync(path.join(DIR, 'popup.js'), 'utf8');
const vocabJs = fs.readFileSync(path.join(DIR, 'vocab.js'), 'utf8');
const contentJs = fs.readFileSync(path.join(DIR, 'content.js'), 'utf8');
const bgJs = fs.readFileSync(path.join(DIR, 'background.js'), 'utf8');

let pass = 0, fail = 0;
function ok(label, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label + (detail ? '：' + detail : '')); }
}
function waitFor(fn, ms) {
  const deadline = Date.now() + (ms || 3000);
  return new Promise((resolve) => {
    const tick = () => {
      let v = false;
      try { v = !!fn(); } catch (_) {}
      if (v || Date.now() > deadline) return resolve(v);
      setTimeout(tick, 15);
    };
    tick();
  });
}
// 去掉注释再检查源码，避免「注释里解释旧 bug」被误判成还在用端口
// （URL 里的 // 前面是冒号，不会被当成行注释）
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:])\/\/[^\n\r]*/g, '$1');
}
// 按花括号配对抽取一个函数声明（与 test-translate-retry.js 同法）
function extractFn(src, name) {
  const start = src.indexOf('function ' + name);
  if (start < 0) throw new Error('找不到函数 ' + name);
  const brace = src.indexOf('{', start);
  let depth = 0, inStr = null, esc = false;
  for (let i = brace; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error('函数 ' + name + ' 花括号未闭合');
}

// ---------- 1) 源码级：端口层必须彻底清除 ----------
console.log('— 源码级：调用方不许再用长连接端口 —');
[['popup.js', popupJs], ['vocab.js', vocabJs], ['content.js', contentJs]].forEach(([f, raw]) => {
  const s = stripComments(raw);
  ok(f + ' 不再调用 chrome.runtime.connect', s.indexOf('chrome.runtime.connect') < 0);
  ok(f + ' 不再有 lrPort / lrPending 端口变量', !/lrPort|lrPending/.test(s));
  ok(f + ' 走官方 chrome.runtime.sendMessage', /chrome\.runtime\.sendMessage\(/.test(s));
});
// content.js 的 isTransientConnErr 需要识别「后台连接断开」这个错误文案（业务用途），
// 但 popup / 生词本不该再产生它。
ok('popup.js 不再报「后台连接断开」', stripComments(popupJs).indexOf('后台连接断开') < 0);
ok('vocab.js 不再报「后台连接断开」', stripComments(vocabJs).indexOf('后台连接断开') < 0);
ok('background.js 有 onMessage 监听', /chrome\.runtime\.onMessage\.addListener/.test(bgJs));
ok('background.js 没有 onConnect 监听（所以端口必然连不上）', !/chrome\.runtime\.onConnect/.test(bgJs));
ok('background.js 异步 onMessage 返回 true', /return true;/.test(bgJs));

// ---------- 2) 端到端：点「测试连接」真的走 sendMessage ----------
console.log('— popup 端到端：「测试连接」 —');
const PRESET_OPTIONS = ['deepseek', 'siliconflow', 'siliconflow2', 'zhipu', 'moonshot',
  'qwen', 'volc', 'openai', 'groq', 'ollama', 'custom'];
const html = `<!doctype html><html><body>
  <input type="checkbox" id="enabled">
  <input type="checkbox" id="autoPause">
  <input type="checkbox" id="searchCc">
  <select id="dictSource"><option value="api">api</option><option value="eudic">eudic</option><option value="llm">llm</option></select>
  <select id="eudicAction"><option value="lp-dict">lp</option></select>
  <input type="checkbox" id="autoTranslate">
  <select id="trEngine"><option value="auto">auto</option><option value="llm">llm</option></select>
  <select id="translateTarget"><option value="zh-CN">zh-CN</option></select>
  <input type="range" id="panelOpacity" value="85"><span id="opVal"></span>
  <input type="range" id="textOpacity" value="100"><span id="txVal"></span>
  <div id="eudicBox" class="show"></div>
  <input type="checkbox" id="llmOn">
  <select id="llmPreset">${PRESET_OPTIONS.map((v) => '<option value="' + v + '">' + v + '</option>').join('')}</select>
  <input id="llmBase" type="text"><input id="llmModel" type="text"><input id="llmKey" type="password">
  <button id="llmTest">测试连接</button>
  <div id="llmBox" class="show"></div><div id="llmResult"></div><div id="llmHint" class="show"></div>
  <div id="vocab"></div><button id="clearVocab"></button>
</body></html>`;

let connectCalls = 0, postCalls = 0;
const sent = [];
let failFirstMsg = false;
const chromeStub = {
  storage: {
    sync: { get: (k, cb) => cb({}), set: () => {} },
    local: { get: (k, cb) => cb({}), set: () => {} }
  },
  permissions: { contains: (o, cb) => cb(true), request: (o, cb) => cb(true) },
  runtime: {
    // 故意保留一个「一连上就断开」的端口：旧代码会用它，请求在发出前就失败
    connect: () => {
      connectCalls++;
      const port = {
        onMessage: { addListener: () => {} },
        onDisconnect: { addListener: (cb) => setTimeout(() => {
          chromeStub.runtime.lastError = { message: 'Receiving end does not exist.' };
          try { cb && cb(); } finally { chromeStub.runtime.lastError = null; }
        }, 0) },
        postMessage: () => { postCalls++; }
      };
      return port;
    },
    sendMessage: (m, cb) => {
      sent.push(m);
      const shouldFail = failFirstMsg && sent.length === 1;
      chromeStub.runtime.lastError = shouldFail ? { message: 'Receiving end does not exist.' } : null;
      try {
        cb && cb(shouldFail ? null : { ok: true, text: '早上好' });
      } finally { chromeStub.runtime.lastError = null; }
    }
  }
};

(async () => {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  const { window } = dom;
  window.chrome = chromeStub;
  window.eval(popupJs);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));

  const $ = (id) => window.document.getElementById(id);
  $('llmBase').value = 'https://api.siliconflow.cn/v1';
  $('llmModel').value = 'tencent/Hunyuan-MT-7B';
  $('llmKey').value = 'sk-test';

  $('llmTest').click();
  await waitFor(() => /通了|❌/.test($('llmResult').textContent), 3000);
  const result1 = $('llmResult').textContent;
  ok('「测试连接」发出了 testLlm 消息', sent.length >= 1 && sent[0].type === 'testLlm',
    JSON.stringify(sent[0]));
  ok('消息带上了用户填的 Base URL / 模型 / Key',
    !!sent[0] && sent[0].baseUrl === 'https://api.siliconflow.cn/v1' &&
    sent[0].model === 'tencent/Hunyuan-MT-7B' && sent[0].apiKey === 'sk-test');
  ok('完全没有调用长连接端口 connect（旧代码必红）', connectCalls === 0, 'connectCalls=' + connectCalls);
  ok('完全没有往端口 postMessage', postCalls === 0, 'postCalls=' + postCalls);
  ok('结果不再显示「后台连接断开」', result1.indexOf('后台连接断开') < 0, result1);
  ok('结果显示测试通过', /✅ 通了/.test(result1), result1);

  // 首次冷启动竞态：第一条 Receiving end 应自动重试，第二条成功
  sent.length = 0;
  failFirstMsg = true;
  $('llmTest').click();
  await waitFor(() => /✅ 通了/.test($('llmResult').textContent), 4000);
  ok('冷启动「Receiving end」会自动重试', sent.length === 2, '实际发送 ' + sent.length + ' 次');
  ok('重试后最终显示成功', /✅ 通了/.test($('llmResult').textContent));
  failFirstMsg = false;

  // ---------- 3) 生词本页通信层：抽取真实函数验证 ----------
  console.log('— 生词本页：真实 sendToBackground 源码 —');
  const seg = extractFn(vocabJs, 'sendToBackground');
  let vocabSent = [];
  const vocabCtx = {
    chrome: {
      runtime: {
        sendMessage: (m, cb) => { vocabSent.push(m); cb({ ok: true, word: 'test' }); }
      }
    },
    setTimeout, clearTimeout, Promise, console
  };
  vm.createContext(vocabCtx);
  vm.runInContext(seg, vocabCtx);
  const vr = await vocabCtx.sendToBackground({ type: 'lookup', word: 'test' });
  ok('生词本 sendToBackground 走 sendMessage', vocabSent.length === 1 && vocabSent[0].type === 'lookup',
    JSON.stringify(vocabSent));
  ok('生词本 sendToBackground 拿回后台响应', vr && vr.ok === true && vr.word === 'test', JSON.stringify(vr));

  console.log('\n通过 ' + pass + ' / ' + (pass + fail) + (fail ? '  ❌ 有失败' : '  ✅ 全部通过'));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
