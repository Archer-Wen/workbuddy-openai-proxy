// 上游（CodeBuddy / WorkBuddy，国内版与国际版同构）客户端：
//   - 请求体改写（上游只接受流式；tool_choice 只接受字符串）
//   - SSE 读取（带首字节/空闲超时，客户端断开即中止）
//   - 模型清单（含积分倍率）、额度查询
import crypto from 'node:crypto';
import { ensureToken } from './auth.mjs';
import { markSuccess, markFailure, isQuotaError, shouldRotateAccount, explainFailure, usableCount } from './pool.mjs';
import {
  fitMessages,
  estimateMessages,
  estimateTokensAccurate,
  learnedLimit,
  isTooLongError,
  isProviderParamRejection,
  calibrationFactor,
  calibrateEstimate,
  parseActualTokens,
} from './compress.mjs';
import { chatHeaders, billingHeaders } from './headers.mjs';
import { warn } from './log.mjs';

/**
 * 上游对 system 消息做「客户端指纹」精确匹配，命中就回：
 *   400 Illegal API invocation from an unapproved channel
 *
 * 实测（2026-09，cn-cli 与 intl-cli、/v1/chat/completions 与 /v1/messages 均一致）：
 *   ❌ 完整原句 "You are Claude Code, Anthropic's official CLI for Claude."
 *   ✅ 只留 "You are Claude Code"
 *   ✅ 只留 "Anthropic's official CLI for Claude"
 *   ✅ 同样内容放 user 位置
 * 说明上游维护的是一份**精确黑名单**，而不是关键词过滤。
 *
 * 已知影响面：Claude Code、以及 Claude desktop 的 /code 面板（开头就是这句话）。
 * Claude desktop 的 /cowork 面板提示词不同，所以同一账号下 /cowork 正常、/code 报 400。
 *
 * 只剥离命中的那一句，system 提示词的其余内容原样保留，不改动用户的实质指令。
 * 多一条可疑模式就多一份误伤风险，所以**这里只放实测确认过的**，
 * 以后遇到新的指纹再按同样方式验证后追加。
 */
const CLIENT_FINGERPRINTS = [
  /You are Claude Code,\s*Anthropic's official CLI for Claude\.?/i,
];

/**
 * 从 system 消息里剥离客户端指纹。返回被改动的消息条数。
 * 若剥离后内容为空，用 fallbackPrompt 兜底（否则首条 system 会变成空串）。
 */
export function stripClientFingerprint(messages, fallbackPrompt) {
  if (!Array.isArray(messages)) return 0;
  let 改动数 = 0;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (String(m.role || '').toLowerCase() !== 'system') continue;
    if (typeof m.content !== 'string' || !m.content) continue;
    let next = m.content;
    for (const re of CLIENT_FINGERPRINTS) {
      if (!re.test(next)) continue;
      next = next.replace(re, '').replace(/\n{3,}/g, '\n\n').trim();
    }
    if (next !== m.content) {
      m.content = next || fallbackPrompt;
      改动数++;
    }
  }
  return 改动数;
}

/** 上游请求体改写：强制流式 + 首条必须为 system + 角色/工具选择归一 + 剔除配置中要求剔除的字段。 */
export function prepareBody(cfg, src) {
  const body = { ...src };
  body.stream = true;

  // 上游 role 白名单里没有 developer，等价改写为 system
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m && typeof m === 'object' && typeof m.role === 'string' && m.role.toLowerCase() === 'developer') {
        m.role = 'system';
      }
    }

    // 剥离客户端指纹。放在「首条必须 system」之前：
    // 这样万一整条 system 就是指纹，兜底后的默认提示词也能顶上去。
    if (cfg.stripClientFingerprint !== false) {
      const fallback = cfg.defaultSystemPrompt || 'You are a helpful AI assistant.';
      const n = stripClientFingerprint(body.messages, fallback);
      if (n) {
        warn(`已剥离 ${n} 处客户端指纹（上游会因此回 400 "Illegal API invocation from an unapproved channel"）`);
      }
    }

    // 国际版硬性要求：第一条消息必须是 system，否则 400 "first message is not system prompt"
    const first = body.messages[0];
    const firstRole = first && typeof first === 'object' ? String(first.role || '').toLowerCase() : '';
    if (firstRole !== 'system') {
      body.messages = [
        { role: 'system', content: cfg.defaultSystemPrompt || 'You are a helpful AI assistant.' },
        ...body.messages,
      ];
    }
  }

  // tool_choice：上游是字符串字段，对象形式会 400
  normalizeToolChoice(body);

  for (const key of cfg.stripFields || []) delete body[key];
  return body;
}

/**
 * 按模型上下文上限裁剪 messages（原地改 body.messages）。
 *
 * 单独成一个函数而不是塞进 prepareBody：
 *   - prepareBody 只做「格式归一」，不依赖模型上限，纯函数好测
 *   - 裁剪依赖「上限已知」，而上限可能要等上游报错才知道，见 openChat 的重试逻辑
 *
 * 上限来源（优先用学到的真实值）：
 *   目录里的 maxInputTokens 实测会偏大 —— glm-5.1 目录写 200000，
 *   真实上限只有 100000。所以一旦上游报「太长」，就记下它给的真实数字。
 *
 * 返回裁剪统计；没裁返回 null。
 */
/**
 * 估算请求体里「除 messages 之外、但同样占用上游上下文」的部分。
 *
 * 为什么必须算：agent 客户端（DSH / Codex 等）会在 body 里带一大坨工具定义，
 * 那部分同样计入上游的 prompt。原先只估 messages，于是出现
 * 「本地估算 454,711、真值远超上限」的偏差 —— 预压缩以为装得下、发出去吃 400，
 * 而重试只会反复压 messages（实测 454711 → 229754 → 116101 → 58682）
 * 却怎么都压不下去，因为大头根本不在 messages 里。
 */
function estimateSideTokens(body) {
  const parts = [];
  if (Array.isArray(body?.tools) && body.tools.length) parts.push(body.tools);
  if (Array.isArray(body?.functions) && body.functions.length) parts.push(body.functions);
  if (body?.tool_choice !== undefined) parts.push(body.tool_choice);
  return parts.length ? estimateTokensAccurate(parts) : 0;
}

export function applyContextFit(cfg, body, { site = null, limitOverride = null } = {}) {
  const conf = cfg.context || {};
  if (conf.enabled === false) return null;
  if (!Array.isArray(body.messages) || !body.messages.length) return null;

  const model = String(body.model || '');
  const limit = limitOverride || (site ? learnedLimit(site, model) : null);
  if (!Number.isFinite(limit) || limit <= 0) return null; // 不知道上限就先原样发，撞墙后再学

  // 预算拿的是**本地估算值**，而估算器对长文本可能偏低。
  // 把上限按实测倍率折回去，才能让「估算 ≤ 折算上限」等价于「真实 ≤ 上限」，
  // 否则预压缩看着压够了、发出去照样超限，每个请求先白撞一次 400。
  const 折算上限 = site ? Math.floor(limit / calibrationFactor(site, model)) : limit;

  // 工具定义同样占上下文，而且往往很大。裁剪只能动 messages、压不动工具，
  // 所以必须先把工具的份额扣掉 —— 否则「messages 装得下」根本不等于「整个请求装得下」。
  const 安全比 = conf.safetyRatio ?? 0.95;
  const 附属 = estimateSideTokens(body);
  // 安全余量必须覆盖**整个请求**，而 fitMessages 只会对 messages 那一份打折，
  // 工具那部分得在这里自己留出来。否则工具占大头时总余量薄得几乎没有：
  // 实测消息 114,790 + 工具 928,990 在估算口径下刚好卡进上限，真值却超了，
  // 于是白多打两轮、白等 25 秒。
  const 消息预算 = (附属 ? Math.floor(折算上限 * 安全比) : 折算上限) - 附属;
  if (消息预算 <= 0) {
    // 工具定义已经吃满全部预算（连安全余量都不剩）。这时预压缩只会把 messages
    // 截到极小、把整段对话弄没，还不如直接发出去，让下面「按比例收缩」的重试
    // 去试探真实边界 —— 它不做安全余量扣除，能留住的上下文更多。
    warn(
      `[${site}] ${model} 的工具定义约 ${附属} tokens，已吃满上下文上限 ${limit}，`
      + `预压缩跳过（改由重试按比例收缩试探；若持续失败请精简客户端的工具 / MCP 数量）`,
    );
    return null;
  }

  const { messages, stats } = fitMessages(body.messages, {
    maxInputTokens: 消息预算,
    reserveForOutput: Number(body.max_tokens) || conf.reserveForOutput || 4096,
    minKeepMessages: conf.minKeepMessages ?? 4,
    safetyRatio: 安全比,
  });
  body.messages = messages;
  if (!stats.applied) return null;
  stats.sideTokens = 附属;
  return stats;
}

function normalizeToolChoice(body) {
  if (!('tool_choice' in body)) return;
  const tc = body.tool_choice;
  const drop = () => {
    delete body.tool_choice;
    delete body.tools;
    delete body.functions;
  };
  if (typeof tc === 'string') {
    if (tc.toLowerCase() === 'none') drop();
    return;
  }
  if (tc && typeof tc === 'object') {
    const type = String(tc.type || '').toLowerCase();
    if (type === 'none') return drop();
    if (type === 'auto' || type === 'required') {
      body.tool_choice = type;
      return;
    }
    if (type === 'function') {
      const name = tc.function?.name || tc.name;
      body.tool_choice = name ? String(name) : 'auto';
      return;
    }
  }
  delete body.tool_choice;
}

export class UpstreamError extends Error {
  constructor(message, { status = 502, code = null, transport = false, site = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.transport = transport;
    this.site = site;
  }
}

/**
 * 发起一次站点聊天请求。
 *
 * 返回：`{ ok:true, status, frames, close(), payload }` 或 `{ ok:false, status, text }`。
 *
 * 两个关键语义：
 *
 * 1) **凭据是请求级快照**。`ensureToken` 返回的 `{ token, account }` 直接喂给
 *    `chatHeaders`，不再走 `getAuth()` 读全局「当前账号」。
 *    旧写法在两次读取之间隔着 `await`，池里多号并发时可能把 A 的 token
 *    配 B 的账号头发出去。
 *
 * 2) **首个有效帧才算成功**。上游会把额度类业务错误放在 HTTP 200 的流里下发，
 *    旧实现一拿到响应头就 `markSuccess`，于是坏号被记成健康号，
 *    状态在「耗尽 ↔ 健康」之间反复横跳。现在改为：
 *      - 先偷看第一帧；
 *      - 是错误信封 → 当失败返回（status 用业务码/200），交给上层决定换号还是降级；
 *      - 是正常 chunk → 此刻才 markSuccess，并把这一帧缓存起来照常吐出；
 *      - 流直接结束 → 当「空响应」失败。
 *    偷看只等一帧，不改变首字节延迟的量级。
 */
export async function openChat(cfg, site, body, { signal, exclude = [], accountId = null } = {}) {
  const siteCfg = cfg.sites[site];
  // 凭据快照：token 与账号头必须来自同一次读取
  const { accountId: usedAccount, token, account } = await ensureToken(cfg, site, { exclude, accountId });
  const auth = account || { accessToken: token };
  const model = String(body?.model || '');
  const payload = prepareBody(cfg, body);
  const fit = applyContextFit(cfg, payload, { site });
  if (fit) {
    warn(
      `[${site}] ${model} 上下文超限，已自动压缩：丢弃 ${fit.dropped} 条、截断 ${fit.truncated} 条，`
      + `${fit.before} → ${fit.after} tokens（上限 ${fit.limit}`
      + (fit.sideTokens ? `，另扣掉不参与裁剪的工具定义 ${fit.sideTokens} tokens` : '')
      + '）',
    );
  }

  const ac = new AbortController();
  const onOuterAbort = () => ac.abort(new Error('client closed'));
  if (signal) {
    if (signal.aborted) onOuterAbort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  let settled = false;
  let headerTimer = setTimeout(() => ac.abort(new Error('upstream header timeout')), cfg.timeouts.headerMs);
  let idleTimer = null;
  const cleanup = () => {
    if (settled) return;
    settled = true;
    clearTimeout(headerTimer);
    clearTimeout(idleTimer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  };
  const bumpIdle = () => {
    if (settled) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(new Error('upstream idle timeout')), cfg.timeouts.idleMs);
  };

  // 连接级失败自动重试：国际版（codebuddy.ai）实测约有 17% 的 ECONNRESET / socket 抖动，
  // 这类瞬时网络错误重试一两次即可恢复。只重试「连接建立/传输」错误，
  // 不重试 HTTP 业务错误，也不重试客户端主动断开（那是用户取消）。
  //
  // 外层再套一圈「太长就压缩后重试」：上游的真实上限常常比目录里写的小
  // （glm-5.1 目录 200000 / 真实 100000），第一次发过去才知道，
  // 这时学到真实值、按它重新裁剪，再发一次，客户端就不用看到裸报错了。
  const 最大尝试 = Number(cfg.upstreamRetry?.attempts ?? 3);
  const 退避 = Array.isArray(cfg.upstreamRetry?.backoffMs) ? cfg.upstreamRetry.backoffMs : [400, 1000];
  let res;
  let 最后错误;
  let 当前payload = payload;
  let 压缩重试次数 = 0;
  const 最大压缩重试 = 3; // 上限未知时要从全量往下爬，多留一次

  for (;;) {
    for (let 尝试 = 1; 尝试 <= 最大尝试; 尝试++) {
      try {
        res = await fetch(siteCfg.apiBase + '/v2/chat/completions', {
          method: 'POST',
          headers: chatHeaders(siteCfg, auth),
          body: JSON.stringify(当前payload),
          signal: ac.signal,
        });
        最后错误 = null;
        break;
      } catch (e) {
        最后错误 = e;
        const 客户端取消 = signal?.aborted || /client closed/i.test(String(e?.message || ''));
        if (客户端取消) break; // 用户取消，不重试
        if (尝试 < 最大尝试) {
          warn(`[${site}] 连接失败（${e?.cause?.code || e?.message || e}），第 ${尝试} 次重试…`);
          await new Promise((r) => setTimeout(r, 退避[Math.min(尝试 - 1, 退避.length - 1)] ?? 500));
        }
      }
    }
    if (!res) break; // 连接失败，交给下面统一抛错

    // 只在「输入太长」且还有机会压缩时重试
    if (res.status < 400 || 压缩重试次数 >= 最大压缩重试) break;
    const text = await res.text().catch(() => '');
    const 已知上限 = learnedLimit(site, model);
    // 工具定义不参与裁剪，但**要算进体积**：否则「messages 装得下」会被误当成
    // 「整个请求装得下」，预压缩不动作、发出去吃 400，而重试怎么压 messages 都没用。
    const 附属 = estimateSideTokens(当前payload);
    const 消息估计 = estimateMessages(当前payload.messages);
    const 当前估计 = 消息估计 + 附属;
    // 供应商侧把「输入远超上限」也报成 400 + 11133 model_param_invalid（没有 token 数字），
    // 任何「too long」关键词都匹配不到，压缩逻辑完全不触发 —— 请求硬失败。
    //
    // 这里**不能**用本地估算去排除超限的可能：本地估算恰恰就是会低估的那个东西
    // （实测真实 1,193,121 / 本地估 620,249，差 1.92 倍）。曾经想过「已知上限能证明
    // 体积合规时就不当超限」——那是自相矛盾的：预压缩正是因为信了这个偏低的估算才没压，
    // 再用它去排除超限，就变成「体积没问题，一定是参数问题」，于是拒绝压缩、硬失败。
    //
    // 所以只要没有 token 数字，一律按超限处理。代价可控：真要是别的参数非法，
    // 压缩后重试仍会失败，最终照样把上游的原始错误如实抛给客户端。
    const 可能是超限 = isProviderParamRejection(text);
    if (!isTooLongError(res.status, text) && !可能是超限) {
      // 不是「太长」，把读掉的 body 还原成一个可返回的结果
      res = { status: res.status, _text: text };
      break;
    }

    // 上游亲口报的真实 token 数是最可靠的样本，据此校准本地估算器
    // （本地对混合长文本会低估，不校准的话「压到目标」其实仍然超限）。
    const 真实tokens = parseActualTokens(text);
    if (真实tokens !== null) calibrateEstimate(site, model, 真实tokens, 当前估计);

    // 上游报的「too long: N > M maximum」里的数字**不可信**，实测：
    //   glm-5.1 报 "100001 tokens > 100000 maximum"，但同一模型
    //   34 万字符（实测 180030 tokens）明明能正常返回 200。
    //   真正触发 400 的是请求体积（约 34~40 万字符），报错信息是误导性的。
    //   所以这里不把它当成模型的真实上限，只当「这次发太大了」的信号，
    //   用「相对收缩 + 重试」逐步逼近，而不是一步跳到那个数字。
    // 没有 token 数字（11133）说明我们对体积的估计本来就不可信，第一次就压得更狠一些，
    // 免得 0.75 压完仍然超限、白多打一轮（每轮都要等上游 5~20 秒）。
    const 收缩比 = 压缩重试次数 === 0 ? (真实tokens === null ? 0.5 : 0.75) : 0.5;
    // 上限先扣掉「压不动的工具定义」，剩下的才是 messages 的可用额度；
    // 收缩比也只作用于 messages（工具定义不参与裁剪，不能跟着一起缩）。
    const 折算上限 =
      已知上限 === null
        ? Number.POSITIVE_INFINITY
        : Math.floor(已知上限 / calibrationFactor(site, model)) - 附属;
    const 预算 = Math.min(折算上限, Math.floor(消息估计 * 收缩比));
    if (!(预算 > 0)) {
      warn(
        `[${site}] ${model} 的工具定义约 ${附属} tokens，已占满上下文上限 ${已知上限}，`
        + `压缩 messages 无法解决（请精简客户端启用的工具 / MCP 数量）`,
      );
      break;
    }

    const 更小 = fitMessages(Array.isArray(当前payload.messages) ? 当前payload.messages : [], {
      maxInputTokens: 预算,
      reserveForOutput: 0,
      minKeepMessages: cfg.context?.minKeepMessages ?? 4,
      safetyRatio: 1,
    });
    if (!更小.stats.applied) break; // 压不动了，别再试
    当前payload = { ...当前payload, messages: 更小.messages };
    压缩重试次数++;
    warn(
      `[${site}] ${model} 输入超限（${text.slice(0, 100).replace(/\s+/g, ' ')}），`
      + `已压缩上下文后重试（丢弃 ${更小.stats.dropped} 条，截断 ${更小.stats.truncated} 条，`
      + `${更小.stats.before} → ${更小.stats.after} tokens，目标 ${预算}`
      + (附属 ? `；另有工具定义约 ${附属} tokens 不参与裁剪` : '')
      + '）',
    );
    res = undefined;
  }
  if (!res) {
    clearTimeout(headerTimer);
    cleanup();
    const 原因 = 最后错误?.cause?.code || 最后错误?.message || 最后错误;
    throw new UpstreamError(`[${site}] 上游连接失败（已重试 ${最大尝试} 次）：${原因}`, { status: 504, transport: true, site });
  }
  clearTimeout(headerTimer);

  if (res.status >= 400) {
    const text = res._text !== undefined ? res._text : await res.text().catch(() => '');
    cleanup();
    return { ok: false, status: res.status, text, payload: 当前payload, site, accountId: usedAccount };
  }

  // 偷看第一帧再决定成败。上游会把额度类业务错误放在 200 的流里下发，
  // 一拿到响应头就 markSuccess 会把坏号记成健康号。
  const it = readSSE(res.body, { onActivity: bumpIdle, onEnd: cleanup });
  const 首帧超时 = cfg.timeouts.idleMs;
  let first;
  try {
    first = await 带超时(it.next(), 首帧超时, () => ac.abort(new Error('upstream first-frame timeout')));
  } catch (e) {
    cleanup();
    throw new UpstreamError(
      `[${site}] 读取上游首帧失败（${describeFetchFailure(e, 首帧超时)}）`,
      { status: 504, transport: true, site },
    );
  }

  if (first.done) {
    // 200 但流里什么都没有：既不能算成功（会把坏号洗白），也不该当成账号级失败
    // （可能是上游某个中间层的空响应）。原样交回上层，由它决定是否降级。
    cleanup();
    return {
      ok: false,
      status: 502,
      text: '上游返回空流（HTTP 200 但没有内容帧）',
      payload: 当前payload,
      site,
      accountId: usedAccount,
      empty: true,
    };
  }

  const 首帧判定 = classifyFrame(first.value);
  if (首帧判定.kind === 'error') {
    // 业务错误：这才是「这个账号现在真的不行」的证据。把错误信封原样交给上层，
    // 由 openChatRotating 分类后决定换号 / 换站点 / 直接返回客户端。
    cleanup();
    return {
      ok: false,
      status: Number(首帧判定.code) || 200,
      text: String(首帧判定.message || ''),
      code: 首帧判定.code ?? null,
      payload: 当前payload,
      site,
      accountId: usedAccount,
      fromStream: true,
    };
  }

  // 拿到有效帧 → 现在才能说「这个账号可用」
  markSuccess(site, usedAccount);
  bumpIdle();

  // 把偷看的那一帧接回去，调用方看到的流与未偷看时完全一致
  const frames = (async function* () {
    yield first.value;
    yield* it;
  })();

  return {
    ok: true,
    status: res.status,
    site,
    accountId: usedAccount,
    payload: 当前payload,
    frames,
    close: () => {
      ac.abort(new Error('closed'));
      cleanup();
    },
  };
}

/** 给单个 Promise 套一个超时；超时后调用 onTimeout（通常是 abort 上游）。 */
function 带超时(promise, ms, onTimeout) {
  const limit = Number(ms) > 0 ? Number(ms) : 300_000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout();
      } catch {
        /* 忽略 */
      }
      reject(new Error(`timeout after ${limit}ms`));
    }, limit);
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** 逐行解析上游 SSE，只产出 data: 载荷字符串；[DONE] / 流结束即返回。 */
async function* readSSE(stream, { onActivity, onEnd }) {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      onActivity?.();
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (!line.startsWith('data:')) continue; // 注释/心跳行忽略
        const payload = line.slice(5).trimStart();
        if (payload === '[DONE]') return;
        if (payload) yield payload;
      }
    }
    const tail = (buf + decoder.decode()).trim();
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trimStart();
      if (payload && payload !== '[DONE]') yield payload;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    onEnd?.();
  }
}

/** 判断一帧是错误信封还是正常 chunk。 */
export function classifyFrame(payload) {
  let obj;
  try {
    obj = JSON.parse(payload);
  } catch {
    return { kind: 'garbage' };
  }
  if (obj && typeof obj === 'object' && !obj.choices && (obj.code || obj.error)) {
    const msg = obj.msg || obj.error?.message || JSON.stringify(obj.error) || `上游错误 code=${obj.code}`;
    return { kind: 'error', code: obj.code ?? null, message: String(msg) };
  }
  return { kind: 'chunk', obj };
}

/** 聚合上游流为单个完整回复（供非流式客户端使用）。 */
export async function aggregateFrames(frames) {
  const out = {
    id: null,
    model: null,
    created: null,
    role: 'assistant',
    content: '',
    reasoning: '',
    toolCalls: new Map(),
    finishReason: null,
    usage: null,
    frames: 0,
  };
  for await (const payload of frames) {
    const parsed = classifyFrame(payload);
    if (parsed.kind !== 'chunk') {
      if (parsed.kind === 'error') throw new UpstreamError(parsed.message, { status: 502, code: parsed.code });
      continue;
    }
    out.frames++;
    const c = parsed.obj;
    if (!out.id && c.id) out.id = c.id;
    if (!out.model && c.model) out.model = c.model;
    if (!out.created && c.created) out.created = c.created;
    if (c.usage) out.usage = c.usage;
    const choice = Array.isArray(c.choices) ? c.choices[0] : null;
    if (!choice) continue;
    if (choice.finish_reason) out.finishReason = choice.finish_reason;
    const delta = choice.delta || choice.message || {};
    if (delta.role) out.role = delta.role;
    if (typeof delta.content === 'string') out.content += delta.content;
    if (typeof delta.reasoning_content === 'string') out.reasoning += delta.reasoning_content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc.index) ? tc.index : 0;
        const cur = out.toolCalls.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) cur.id = tc.id;
        if (tc.type) cur.type = tc.type;
        if (tc.function?.name) cur.function.name = tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        out.toolCalls.set(idx, cur);
      }
    }
  }
  out.toolCallList = [...out.toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  return out;
}

/**
 * 描述一次 fetch 失败的原因。
 *
 * 为什么要区分：超时（AbortError）与其他失败（URL 非法、DNS 失败、连接被拒）
 * 是完全不同的问题，混在一句「超时或网络异常」里会把排查方向带偏——
 * 例如站点漏配 billingBase 会拼出 undefined/... 的非法 URL，
 * 那属于配置错误，不是网络抖动。
 */
function describeFetchFailure(e, timeoutMs) {
  const msg = String(e?.message || e);
  const isTimeout = e?.name === 'AbortError' || /timeout|aborted/i.test(msg);
  if (isTimeout) return `${Math.round(timeoutMs / 1000)}s 超时`;
  if (/Failed to parse URL|Invalid URL/i.test(msg)) return `URL 无效（多半是站点配置缺少 apiBase / billingBase）：${msg}`;
  return `网络异常：${msg}`;
}

/**
 * 带超时的 fetch（用于非流式的元数据接口：模型列表 / 额度查询）。
 *
 * 为什么需要：这些接口原先既无 signal 也无超时，上游挂起时请求会永久悬挂，
 * 导致 /v1/models、/status、控制台首屏全部卡死且连接不释放。
 * 注意与 openChat 的区别：聊天接口是流式的，超时按「首字节/流中空闲」分别控制，
 * 不能用单一总时长，因此这里只服务于一次性请求。
 *
 * 返回 { res, text, dispose }：超时定时器要覆盖到 body 读完为止（仅等响应头不够，
 * 上游发完头再挂起同样会卡死），所以由调用方在读完 body 后调 dispose()。
 */
function fetchWithTimeout(url, { timeoutMs, ...init } = {}) {
  const ac = new AbortController();
  const ms = Math.max(1, Number(timeoutMs) || 0);
  const timer = setTimeout(() => ac.abort(new Error(`request timeout after ${ms}ms`)), ms);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
  };
  const p = fetch(url, { ...init, signal: ac.signal }).then(
    (res) => ({
      res,
      text: async () => {
        try {
          return await res.text();
        } finally {
          dispose();
        }
      },
      dispose,
    }),
    (e) => {
      dispose();
      throw e;
    },
  );
  return p;
}

/**
 * 从上游配置文档里抽出「CLI 通道可用的模型清单」。
 *
 * 两个端点的响应结构在模型这一块是**同构**的（2026-11 实测 cn-cli）：
 *
 *   /v3/config                        /console/enterprises/personal/models
 *   ─────────────────────────────     ────────────────────────────────────
 *   { code, msg, requestId, data }    { code, msg, data }
 *   data.models[]                     data.models[]
 *   data.agents[] → name==='cli'      data.agents[] → name==='cli'
 *                     └ models[]         └ models[]（CLI 白名单 id 数组）
 *
 * 两者的筛选方式完全一样：**`data.models` 是全量模型表（33 个），
 * CLI 真正能用的是 `agents[name=cli].models` 这 16 个 id 的白名单**。
 *
 * 抽成独立函数是为了能脱离网络单测：端点拉取失败/结构变化时，
 * 这里的边界处理（缺 agents、缺 cli、白名单为空）才是最容易出错的地方。
 */
/** 「限时免费」徽标标签：旧接口把活动徽标塞在模型的 tags 里，形如 "badge:限时免费:#FF0000"。 */
const 限时免费徽标 = '限时免费';
const 徽标正则 = /^badge:([^:#]+)(?::(#[0-9a-fA-F]{3,8}))?$/;

/** 从 tags 里抽出 badge 标签；craft 这类非徽标标签直接忽略。 */
function parseBadges(tags) {
  const out = [];
  for (const t of Array.isArray(tags) ? tags : []) {
    if (typeof t !== 'string') continue;
    const m = t.match(徽标正则);
    if (m) out.push({ label: m[1], color: m[2] || null });
  }
  return out;
}

/**
 * 活动是否在生效窗口内。
 *
 * 判定顺序：先看 schedule.validFrom / validUntil（带时区的精确时间戳，上游活动都带）；
 * 没给精确时间窗时退回 matchers 里的 date_range（日期粒度，按活动时区的「当天日期」比较，
 * end 含当天）；两者都没有时，enabled 即视为生效。
 *
 * 只判时间窗，不判 matchers 里的 limit_authorized 等授权条件 —— 价格以旧接口实际下发的为准，
 * 这里只决定「要不要挂限免徽标」。
 */
export function promotionActive(promotion, now = Date.now()) {
  if (!promotion || promotion.enabled === false) return false;
  const s = promotion.schedule || {};
  const 起 = Date.parse(s.validFrom || '');
  const 止 = Date.parse(s.validUntil || '');
  if (Number.isFinite(起) && now < 起) return false;
  if (Number.isFinite(止) && now >= 止) return false;
  if (Number.isFinite(起) || Number.isFinite(止)) return true;

  const dr = (Array.isArray(promotion.matchers) ? promotion.matchers : [])
    .map((m) => m && m.date_range)
    .find(Boolean);
  if (!dr || (!dr.start && !dr.end)) return true;
  let 今天;
  try {
    今天 = new Intl.DateTimeFormat('en-CA', {
      timeZone: s.timezone || 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(now));
  } catch {
    // 时区名非法时不判日期，宁可视为生效（真正计费的是上游）
    return true;
  }
  if (dr.start && 今天 < dr.start) return false;
  if (dr.end && 今天 > dr.end) return false;
  return true;
}

/**
 * 在文档的 data.modelPromotions 里找针对某模型的活动。
 * found=false 表示文档根本没下发活动表（或没有一条提到这个模型）；active 是生效中的那条（多条取 priority 最大）。
 */
function pickPromotion(doc, id, now) {
  const list = Array.isArray(doc?.data?.modelPromotions) ? doc.data.modelPromotions : [];
  const 命中 = list.filter((p) => p && p.enabled !== false && Array.isArray(p.modelIds) && p.modelIds.includes(id));
  if (!命中.length) return { found: false, active: null };
  const active = 命中
    .filter((p) => promotionActive(p, now))
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0))[0] || null;
  return { found: true, active };
}

/**
 * fieldOverrides.credits 里 matcher 为 { quota_continue: true } 的值：
 * 每日免费额度用完（续费继续）后的计费倍率，如 "x0.11"。找不到返 null。
 */
function parseAfterQuotaCredits(m) {
  const list = m?.fieldOverrides?.credits;
  if (!Array.isArray(list)) return null;
  for (const o of list) {
    const 续费 = (Array.isArray(o?.matchers) ? o.matchers : []).some((mt) => mt && mt.quota_continue === true);
    if (续费 && o?.value) return String(o.value);
  }
  return null;
}

/**
 * 合并两路模型目录（限时活动「活动价优先」规则）。
 *
 * 规则：同一 id 以第一顺位为准，第二顺位只补第一顺位没有的 id。
 * fetchModels 里第一顺位固定是旧模型接口 `/console/enterprises/personal/models` ——
 * 它的 credits 已按活动改价（限免模型直接给 x0.00），并带 tags 徽标与 fieldOverrides 续费价；
 * `/v3/config` 的 credits 不改价（限免模型仍给原价 x0.11 credits），只适合当补集。
 *
 * 这个顺序曾经反过来（v3 优先，理由是「信息更全」），代价是限免期间
 * deepseek-v4.1-flash 仍显示 x0.11 credits、也没有限免徽标 —— 因为 v3 那一份没按活动改价。
 * 所以规则固定为：**价格与活动信息以旧接口为准，v3 仅补位**；也不在本地自行套 discount，
 * 避免出现两套价格口径。旧接口整路挂掉时退回 v3 原价（降级态），不臆造活动价。
 */
export function mergeModelSources(主, 补) {
  const out = new Map();
  for (const m of Array.isArray(主) ? 主 : []) {
    if (m && m.id && !out.has(m.id)) out.set(m.id, m);
  }
  for (const m of Array.isArray(补) ? 补 : []) {
    if (m && m.id && !out.has(m.id)) out.set(m.id, m);
  }
  return [...out.values()];
}

export function parseModelDocument(json, { now = Date.now() } = {}) {
  const data = json?.data;
  if (!data || typeof data !== 'object') return [];
  const models = Array.isArray(data.models) ? data.models : [];
  const agents = Array.isArray(data.agents) ? data.agents : [];
  const cli = agents.find((a) => a && a.name === 'cli');
  // 白名单为空时**不做过滤**（与旧实现一致）：宁可多列，也不要因为上游少给一个
  // 字段就把整个目录清空 —— 那会表现成「模型全没了」，比多列几个更难排查。
  const cliIds = cli?.models?.length ? new Set(cli.models) : null;
  return models
    .filter((m) => m && m.id && !m.disabled && (!cliIds || cliIds.has(m.id)))
    .map((m) => {
      const badge = parseBadges(m.tags).find((b) => b.label === 限时免费徽标);
      // 活动信息只认旧接口这一份：旧接口的 credits 已按活动改价（限免 x0.00）且有 tags 徽标，
      // 再配上 modelPromotions 的生效窗口才自洽；/v3/config 的 credits 没改价（限免仍 x0.11），
      // 若也挂「限时免费」会变成「徽标免费、倍率收费」的自相矛盾，故它（无 tags）不挂活动。
      let promotion = null;
      if (badge) {
        const { found, active } = pickPromotion(json, m.id, now);
        if (!found) {
          // 有徽标标签但上游没下发活动表：照样标限免，只是没有截止时间
          promotion = { id: null, badge: badge.label, color: badge.color, validFrom: null, validUntil: null, text: null };
        } else if (active) {
          promotion = {
            id: active.id || null,
            badge: badge.label,
            color: badge.color || active.badge?.color || null,
            validFrom: active.schedule?.validFrom || null,
            validUntil: active.schedule?.validUntil || null,
            text: active.hover?.textZh || null,
          };
        }
        // found 但没有生效活动（未开始/已过期）：不挂徽标（badge.display = activeOnly）
      }
      return {
        id: m.id,
        name: m.name || m.id,
        credits: m.credits || null, // 积分倍率，如 "x0.79 credits"；x0.00 表示不扣积分（限免活动价也是 x0.00）
        creditsAfterQuota: parseAfterQuotaCredits(m), // 免费额度耗尽后的续费价，如 "x0.11"
        promotion, // 限时免费活动元数据；非活动模型为 null
        contextWindow: m.maxInputTokens || null,
        maxTokens: m.maxOutputTokens || null,
        supportsImages: Boolean(m.supportsImages),
        supportsToolCall: Boolean(m.supportsToolCall),
        supportsReasoning: Boolean(m.supportsReasoning),
      };
    });
}

/**
 * 把内部活动元数据转成对外返回结构。
 *
 * remaining_ms 必须每次组装响应时现算：模型目录有 5 分钟缓存，
 * 若在缓存时算死，控制台的「剩余时间」会停在旧值。
 */
export function presentPromotion(promotion, now = Date.now()) {
  if (!promotion) return null;
  const out = { badge: promotion.badge, color: promotion.color || null };
  if (promotion.text) out.text = promotion.text;
  if (promotion.validFrom) out.valid_from = promotion.validFrom;
  if (promotion.validUntil) out.valid_until = promotion.validUntil;
  const 起 = Date.parse(promotion.validFrom || '');
  const 止 = Date.parse(promotion.validUntil || '');
  if (Number.isFinite(止)) out.remaining_ms = Math.max(0, 止 - now);
  if (Number.isFinite(起) && now < 起) out.starts_in_ms = 起 - now;
  return out;
}

/**
 * 拉取站点可用模型清单（含积分倍率、限免活动、续费价）。
 *
 * 返回 `{ models, accountId, sources }`：
 *   - `accountId` 必带 —— 目录是按账号下发的，缓存只按站点做键会把 A 号的目录命中给 B 号；
 *   - `sources` 记录这次用了哪个端点，出问题时光看日志就知道是哪一路坏的。
 *
 * **为什么两个端点都要读、然后合并且旧接口优先**：
 * 实测（2026-12，cn-cli，同一账号）两者的模型集合**互不包含**：
 *   - 旧接口 `/console/enterprises/personal/models` 有 `auto` 等虚拟路由，`/v3/config` 没有；
 *   - `/v3/config` 有旧接口那天没给的模型（如 `glm-5.0-turbo`）。
 * 所以不是「v3 主源、旧接口兜底」；两路都读，坏了一路不影响另一路。
 *
 * **合并顺序（活动价优先）**：旧接口在前作为第一顺位，`/v3/config` 只补它没有的 id。
 * 原因是价格口径：旧接口的 credits 已按限时活动改价（限免模型给 `x0.00`，附带 tags 徽标与
 * fieldOverrides 续费价），`/v3/config` 不改价（限免模型仍是原价 `x0.11 credits`）。
 * 合并规则本身见 `mergeModelSources`。
 */
export async function fetchModels(cfg, site) {
  const siteCfg = cfg.sites[site];
  // 与 openChat 一致：用请求级快照，不走 getAuth 读全局「当前账号」
  const { accountId, token, account } = await ensureToken(cfg, site);
  const auth = account || { accessToken: token };
  const timeoutMs = cfg.timeouts?.metaMs ?? 30000;

  const getJson = async (pathname, label) => {
    let res, text;
    try {
      const r = await fetchWithTimeout(siteCfg.apiBase + pathname, {
        timeoutMs,
        headers: { ...chatHeaders(siteCfg, auth), Accept: 'application/json' },
      });
      res = r.res;
      text = await r.text();
    } catch (e) {
      throw new UpstreamError(
        `[${site}] ${label}请求失败（${describeFetchFailure(e, timeoutMs)}）`,
        { status: 504, transport: true, site },
      );
    }
    if (res.status !== 200) {
      throw new UpstreamError(`[${site}] ${label} HTTP ${res.status}：${text.slice(0, 200)}`, { status: res.status, site });
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpstreamError(`[${site}] ${label}返回无法解析（HTTP ${res.status}）`, { status: 502, site });
    }
    // 两个端点的信封都是 code===0 为成功（v3 多一个 requestId，不影响判断）
    if (json.code !== 0) {
      throw new UpstreamError(`[${site}] ${label} code=${json.code}：${String(json.msg || '').slice(0, 200)}`, { status: 502, site });
    }
    return json;
  };

  const sources = [];
  const 失败 = []; // { label, error }
  let 旧接口模型 = null;
  let 配置接口模型 = null;

  // 第一顺位：旧模型接口。它下发的是**按限时活动改价后的** credits（限免 x0.00 + 徽标 + 续费价），
  // 是「活动价优先」规则的价格与活动信息来源（规则见 mergeModelSources）。
  try {
    const j = await getJson('/console/enterprises/personal/models', '模型接口');
    旧接口模型 = parseModelDocument(j);
    sources.push('personal-models');
  } catch (e) {
    warn(`[${site}] 旧模型接口不可用，改用 /v3/config 补位：${e.message}`);
    失败.push({ label: '模型接口', error: e });
  }

  // 第二顺位：/v3/config。只补旧接口没有的模型（实测差集如 glm-5.0-turbo）；
  // 它不改价，不能让它覆盖旧接口那一份（否则限免模型会退回原价 x0.11）。
  try {
    const j = await getJson('/v3/config', '配置接口');
    配置接口模型 = parseModelDocument(j);
    sources.push('v3-config');
  } catch (e) {
    warn(`[${site}] /v3/config 不可用（仅用旧模型接口目录）：${e.message}`);
    失败.push({ label: '配置接口', error: e });
  }

  // 两路都失败才算真失败：否则单端点抖动会让整个目录退回内置清单。
  // 聚合错误要把**两边的具体原因**都带上 —— 只说「都不可用」会让排查者
  // 不知道是超时、鉴权还是结构变了，等于把已有信息丢掉。
  if (!sources.length) {
    const 明细 = 失败.map((f) => `${f.label}：${f.error?.message || f.error}`).join('；');
    // 两路都是传输层失败时，整个请求也应按传输层错误对待（上层据此判断是否降级站点）
    const 全是传输 = 失败.length > 0 && 失败.every((f) => f.error?.transport === true);
    throw new UpstreamError(`[${site}] 两个模型目录接口都不可用（${明细}）`, {
      status: 全是传输 ? 504 : 502,
      transport: 全是传输,
      site,
    });
  }

  // 规则：同一 id 取第一顺位（旧接口/活动价），v3 只补缺
  const models = mergeModelSources(旧接口模型 || [], 配置接口模型 || []);
  return { accountId: accountId || null, models, sources };
}

/**
 * 该站点是否支持额度查询。
 *
 * 没有配置 billingBase 的站点不使用 CodeBuddy 的计费接口，
 * 站点预设里本就没有该字段。此时不应发起查询——否则会拼出
 * "undefined/v2/billing/meter/get-user-resource" 这种无效 URL，
 * 还会被当作网络故障上报，把「该站点不适用」误报成「超时」。
 */
export function supportsCreditQuery(cfg, site) {
  const b = cfg.sites?.[site]?.billingBase;
  return typeof b === 'string' && b.trim().length > 0;
}

/**
 * 查询站点剩余积分（免费额度）。国际版计费口径不同，失败时静默返回错误信息。
 * accountId 指定时查该账号——控制台要逐个账号看余额。
 */
export async function queryCredit(cfg, site, accountId = null) {
  const siteCfg = cfg.sites[site];
  if (!supportsCreditQuery(cfg, site)) {
    throw new UpstreamError(
      `[${site}] 该站点不支持额度查询（协议与 CodeBuddy 不同，未配置 billingBase）`,
      { status: 501, site },
    );
  }
  const { token, account } = await ensureToken(cfg, site, { accountId });
  const auth = account || { accessToken: token };
  const now = new Date();
  const end = new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000);
  const fmt = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
  const body = {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: fmt(now),
    PackageEndTimeRangeEnd: fmt(end),
  };
  const timeoutMs = cfg.timeouts?.metaMs ?? 30000;
  let res, text;
  try {
    const r = await fetchWithTimeout(siteCfg.billingBase + '/v2/billing/meter/get-user-resource', {
      timeoutMs,
      method: 'POST',
      headers: billingHeaders(siteCfg, auth),
      body: JSON.stringify(body),
    });
    res = r.res;
    text = await r.text();
  } catch (e) {
    throw new UpstreamError(`[${site}] 额度接口请求失败（${describeFetchFailure(e, timeoutMs)}）`, { status: 504, transport: true, site });
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UpstreamError(`[${site}] 额度接口返回无法解析（HTTP ${res.status}）`, { status: 502, site });
  }
  if (json.code !== 0) throw new UpstreamError(`[${site}] 额度接口 code=${json.code}：${String(json.msg || '').slice(0, 160)}`, { status: 502, site });
  const accounts = json.data?.Response?.Data?.Accounts || [];
  let remain = 0;
  const detail = [];
  for (const a of accounts) {
    const r = a.CycleCapacitySize > 0 ? a.CycleCapacityRemain : a.CapacityRemain;
    const n = Math.max(0, Number(r) || 0);
    remain += n;
    detail.push({ package: a.PackageName, remain: n, used: a.CycleCapacityUsed ?? a.CapacityUsed ?? null });
  }
  return { remain, detail };
}

/**
 * 带「账号轮换」的上游调用，三个协议入口（OpenAI / Anthropic / Responses）共用。
 *
 * 处理顺序（每一步都只在「还没成功」时继续）：
 *   1) 正常发一次（openChat 内部已按号池选号）
 *   2) 401 → 原地强刷该账号 token 重试一次（可能只是 token 过期，不必换号）
 *   3) 仍然失败 → 把该账号上报号池（额度耗尽/冷却），换一个账号重试
 *   4) 号池里没有别的可用账号了 → 原样返回最后一次的错误，交给上层做站点降级
 *
 * 返回 { up, tried }：tried 是本次已经用过的账号 id 列表。
 */
export async function openChatRotating(cfg, site, body, { signal, maxAccounts = 0 } = {}) {
  const tried = [];
  const 上限 = maxAccounts > 0 ? maxAccounts : Math.max(1, Number(cfg.pool?.maxAccountsPerRequest ?? 3));
  let up = null;

  for (let i = 0; i < 上限; i++) {
    up = await openChat(cfg, site, body, { signal, exclude: tried });
    if (up.ok) return { up, tried };
    if (!up.accountId) return { up, tried }; // 兼容模式（单账号），没有可换的
    if (tried.includes(up.accountId)) return { up, tried }; // 池里只剩它，别死循环

    // 401：先原地刷 token。很多情况下只是 token 过期，换号反而浪费一个账号。
    if (up.status === 401 && i === 0) {
      warn(`[${site}] 上游 401，强制刷新账号 ${up.accountId} 的 token 后重试`);
      try {
        await ensureToken(cfg, site, { force: true, accountId: up.accountId });
        const retry = await openChat(cfg, site, body, { signal, accountId: up.accountId });
        if (retry.ok) return { up: retry, tried };
        up = retry;
      } catch (e) {
        warn(`[${site}] 刷新 token 失败：`, e.message);
      }
    }

    // 上报号池：由 applyFailure 按语义分类决定「耗尽 / 冷却 / 不动」。
    markFailure(site, up.accountId, { status: up.status, message: up.text });
    tried.push(up.accountId);

    // 只有账号级失败才值得换号。请求无效（400）、内容策略、模型不存在、
    // 模型繁忙/排队这些换号也没用 —— 换过去只是让另一个号白记一次失败，
    // 还把错误信息掩盖成「所有账号都失败了」。
    if (!shouldRotateAccount(up.status, up.text)) {
      warn(`[${site}] 账号 ${up.accountId} ${explainFailure(up.status, up.text)}，换号无益，原样返回给客户端`);
      return { up, tried };
    }

    const 还有号 = usableCount(site, undefined, tried) > 0;
    if (!还有号) return { up, tried };
    warn(`[${site}] 账号 ${up.accountId} ${explainFailure(up.status, up.text)}，切换下一个账号重试`);
  }
  return { up, tried };
}

export function upstreamErrorMessage(status, text, site = '') {  let msg = text || '';
  try {
    const j = JSON.parse(text);
    msg = j.msg || j.error?.message || j.message || text;
  } catch {
    if (status === 500 && /<html/i.test(msg)) msg = '上游网关 500（该接口在该站点不可用或临时故障）';
    else if (/<html/i.test(msg)) msg = msg.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const prefix = site ? `[${site}] ` : '';
  const map = {
    401: '上游 401：登录态失效，请重新登录',
    402: '上游 402：额度/积分不足',
    404: '上游 404：接口偶发不可用，稍后重试',
    429: '上游 429：触发限流，稍后重试',
  };
  const head = map[status] || `上游 HTTP ${status}`;
  warn(`${prefix}上游返回 ${status}：${String(msg).slice(0, 200)}`);
  return `${prefix}${head}：${String(msg).slice(0, 500)}`;
}

export function newId(prefix = 'chatcmpl') {
  return `${prefix}-${crypto.randomBytes(12).toString('hex')}`;
}
