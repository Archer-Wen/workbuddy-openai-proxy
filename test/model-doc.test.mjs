// 模型目录解析测试。
//
// 这里的夹具不是编的：它按 2026-11 对 cn-cli 真实响应的结构裁剪而来
// （见 test/helpers/config-doc-cn-cli.json）。真实响应里 data.models 有 33 个模型，
// 但 CLI 真正能用的是 agents[name=cli].models 这 16 个 id 的白名单 ——
// "全量模型表 + CLI 白名单二次筛选" 是这两个端点共同的形状，也是最容易写错的地方。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseModelDocument, promotionActive, mergeModelSources, presentPromotion } from '../src/upstream.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'helpers', 'config-doc-cn-cli.json'), 'utf8'));

describe('parseModelDocument：CLI 白名单筛选', () => {
  test('只保留 agents[name=cli].models 里的模型', () => {
    const list = parseModelDocument(fixture);
    const ids = list.map((m) => m.id);
    assert.ok(ids.includes('deepseek-v4-pro'), '白名单内的应保留');
    assert.ok(ids.includes('minimax-m2.7'), '白名单内的应保留');
    assert.equal(ids.includes('no-whitelist-model'), false, '不在 CLI 白名单里的应被剔除');
    assert.equal(ids.includes('default'), false, '/v3/config 里有 default 但 CLI 白名单不含它');
  });

  test('disabled 的模型即使进了白名单也被剔除', () => {
    const ids = parseModelDocument(fixture).map((m) => m.id);
    assert.equal(ids.includes('disabled-one'), false, 'disabled 优先级高于白名单');
  });

  test('字段映射：倍率 / 上下文 / 输出上限 / 能力位', () => {
    const m = parseModelDocument(fixture).find((x) => x.id === 'deepseek-v4-pro');
    assert.equal(m.credits, 'x0.51 credits');
    assert.equal(m.contextWindow, 1000000);
    assert.equal(m.maxTokens, 128000);
    assert.equal(m.supportsImages, true);
    assert.equal(m.supportsToolCall, true);
    assert.equal(m.name, 'DeepSeek V4 Pro');
  });

  test('x0.00 的免费模型倍率原样保留（不能被当成 falsy 丢掉）', () => {
    const doc = {
      data: {
        models: [{ id: 'free', credits: 'x0.00 credits', maxInputTokens: 1000 }],
        agents: [{ name: 'cli', models: ['free'] }],
      },
    };
    const [m] = parseModelDocument(doc);
    assert.equal(m.credits, 'x0.00 credits', 'x0.00 表示不扣积分，是有意义的值');
  });
});

describe('parseModelDocument：结构缺失时的边界', () => {
  test('白名单为空时不做过滤（宁可多列，也不要清空整个目录）', () => {
    const doc = {
      data: {
        models: [{ id: 'a' }, { id: 'b' }],
        agents: [{ name: 'cli', models: [] }],
      },
    };
    assert.equal(parseModelDocument(doc).length, 2, '空白名单视作「不限」而不是「全禁」');
  });

  test('没有 agents 字段时同样不过滤', () => {
    const doc = { data: { models: [{ id: 'a' }] } };
    assert.equal(parseModelDocument(doc).length, 1);
  });

  test('agents 里没有 name=cli 的项时不过滤', () => {
    const doc = { data: { models: [{ id: 'a' }], agents: [{ name: 'app', models: ['zzz'] }] } };
    assert.equal(parseModelDocument(doc).length, 1, '只有 app 通道不应把 CLI 目录清空');
  });

  test('结构完全不对时返回空数组而不抛错', () => {
    for (const bad of [null, undefined, {}, { data: null }, { data: 'x' }, { data: {} }]) {
      assert.deepEqual(parseModelDocument(bad), [], `应安全返回空数组：${JSON.stringify(bad)}`);
    }
  });

  test('models 里的脏元素被跳过（缺 id / 为 null）', () => {
    const doc = { data: { models: [{ id: 'ok' }, null, {}, { name: '没有 id' }] } };
    assert.deepEqual(parseModelDocument(doc).map((m) => m.id), ['ok']);
  });
});

describe('parseModelDocument：两个端点结构相同', () => {
  test('同一份 data 结构既能解析 /v3/config 也能解析旧接口', () => {
    // 实测两个端点的 data.models / data.agents 形状完全一致，
    // 差别只在 v3 顶层多一个 requestId。这里锁住「同一解析器可用」这个事实。
    const v3 = { ...fixture, requestId: 'abc' };
    const legacy = { ...fixture };
    assert.deepEqual(parseModelDocument(v3), parseModelDocument(legacy));
  });
});

// ---- 限时免费活动（2026-12-31 实测 cn-cli 的 deepseek-v4.1-flash 结构裁剪） ----
const NOW = Date.parse('2026-12-31T09:00:00+08:00'); // 活动期内

const 活动 = {
  id: 'deepseek-v4.1-flash-free-202612',
  kind: 'discount',
  enabled: true,
  priority: 200,
  modelIds: ['deepseek-v4.1-flash'],
  badge: { label: '限时免费', color: '#FF0000', display: 'activeOnly' },
  discount: { factor: 0, discountedCredits: '0x', displayMode: 'replace' },
  hover: { textZh: '12月31日–1月14日，每日赠送免费额度，订阅用户享更高配额。' },
  matchers: [{ date_range: { start: '2026-12-31', end: '2027-01-14' } }, { limit_authorized: false }],
  schedule: { timezone: 'Asia/Shanghai', validFrom: '2026-12-31T08:00:00+08:00', validUntil: '2027-01-15T00:00:00+08:00' },
};

/** 旧接口那份：已按活动改价（x0.00），带 tags 徽标与 fieldOverrides 续费价。 */
function 旧文档(over = {}) {
  return {
    code: 0,
    data: {
      models: [{
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek-V4.1-Flash',
        credits: 'x0.00',
        tags: ['craft', 'badge:限时免费:#FF0000'],
        fieldOverrides: { credits: [{ matchers: [{ quota_continue: true }], value: 'x0.11' }] },
        maxInputTokens: 1000000,
        maxOutputTokens: 128000,
        ...over,
      }],
      agents: [{ name: 'cli', models: ['deepseek-v4.1-flash'] }],
      modelPromotions: [活动],
    },
  };
}

/** /v3/config 那份：credits 没按活动改价（仍是 x0.11 credits），没有 tags / fieldOverrides，但带活动表。 */
function v3文档(over = {}) {
  return {
    code: 0,
    requestId: 'r1',
    data: {
      models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11 credits', maxInputTokens: 1000000, ...over }],
      agents: [{ name: 'cli', models: ['deepseek-v4.1-flash'] }],
      modelPromotions: [活动],
    },
  };
}

describe('parseModelDocument：限时免费活动（旧接口那份）', () => {
  test('解析活动价 / 限免徽标 / 截止时间 / 续费价', () => {
    const [m] = parseModelDocument(旧文档(), { now: NOW });
    assert.equal(m.credits, 'x0.00', '旧接口的 credits 已是活动价');
    assert.equal(m.creditsAfterQuota, 'x0.11', 'fieldOverrides 里 quota_continue 的值是续费价');
    assert.ok(m.promotion, '应带活动元数据');
    assert.equal(m.promotion.badge, '限时免费');
    assert.equal(m.promotion.color, '#FF0000');
    assert.equal(m.promotion.validFrom, '2026-12-31T08:00:00+08:00');
    assert.equal(m.promotion.validUntil, '2027-01-15T00:00:00+08:00');
    assert.equal(m.promotion.text, '12月31日–1月14日，每日赠送免费额度，订阅用户享更高配额。');
  });

  test('/v3/config 那份（无 tags、未改价）不挂限免徽标，避免「徽标免费、倍率收费」', () => {
    const [m] = parseModelDocument(v3文档(), { now: NOW });
    assert.equal(m.credits, 'x0.11 credits', 'v3 的 credits 原样保留');
    assert.equal(m.promotion, null, 'v3 文档没有 tags 徽标，不应挂活动');
    assert.equal(m.creditsAfterQuota, null);
  });

  test('活动未开始 / 已过期时不挂徽标，但 credits 仍用上游下发的值', () => {
    const 未开始 = parseModelDocument(旧文档(), { now: Date.parse('2026-12-30T00:00:00+08:00') })[0];
    const 已过期 = parseModelDocument(旧文档(), { now: Date.parse('2027-01-15T00:00:00+08:00') })[0];
    assert.equal(未开始.promotion, null);
    assert.equal(已过期.promotion, null);
    assert.equal(已过期.credits, 'x0.00', '价格以旧接口实际下发为准，不因本地判过期而改价');
  });

  test('有徽标标签但上游没下发活动表：仍标限免，只是没有截止时间', () => {
    const doc = 旧文档();
    delete doc.data.modelPromotions;
    const [m] = parseModelDocument(doc, { now: NOW });
    assert.ok(m.promotion);
    assert.equal(m.promotion.badge, '限时免费');
    assert.equal(m.promotion.validUntil, null);
  });

  test('只有 not-quota_continue 的 override 时不当成续费价', () => {
    const [m] = parseModelDocument(旧文档({
      fieldOverrides: { credits: [{ matchers: [{ not: { quota_continue: true } }], value: 'x0.11' }] },
    }), { now: NOW });
    assert.equal(m.creditsAfterQuota, null);
  });

  test('非「限时免费」的徽标标签（如夜间折扣）不挂活动', () => {
    const [m] = parseModelDocument(旧文档({
      credits: 'x0.08', tags: ['craft', 'badge:夜间折扣:#1E90FF'], fieldOverrides: null,
    }), { now: NOW });
    assert.equal(m.promotion, null);
    assert.equal(m.creditsAfterQuota, null);
  });
});

describe('promotionActive：生效窗口判定', () => {
  test('schedule 时间窗内为生效，前后各差 1ms 即不生效', () => {
    const 起 = Date.parse(活动.schedule.validFrom);
    const 止 = Date.parse(活动.schedule.validUntil);
    assert.equal(promotionActive(活动, 起), true);
    assert.equal(promotionActive(活动, 起 - 1), false);
    assert.equal(promotionActive(活动, 止 - 1), true);
    assert.equal(promotionActive(活动, 止), false);
  });

  test('enabled=false 一律不生效', () => {
    assert.equal(promotionActive({ ...活动, enabled: false }, NOW), false);
  });

  test('没有 schedule 时退回 date_range（按活动时区的当天日期，end 含当天）', () => {
    const p = { ...活动, schedule: undefined };
    // 2027-01-14 是 end 当天 → 生效；2027-01-15 00:30+08:00 已过 end → 不生效
    assert.equal(promotionActive(p, Date.parse('2027-01-14T23:59:00+08:00')), true);
    assert.equal(promotionActive(p, Date.parse('2027-01-15T00:30:00+08:00')), false);
    assert.equal(promotionActive(p, Date.parse('2026-12-30T23:59:00+08:00')), false);
  });
});

describe('mergeModelSources：活动价优先规则', () => {
  test('同一 id 取第一顺位（旧接口活动价），v3 只补旧接口没有的 id', () => {
    const 旧 = parseModelDocument(旧文档(), { now: NOW });
    const v3 = parseModelDocument(v3文档(), { now: NOW });
    const 补 = { ...v3[0], id: 'glm-5.0-turbo', credits: 'x0.30 credits', promotion: null };
    const merged = mergeModelSources(旧, [...v3, 补]);
    const ds = merged.find((m) => m.id === 'deepseek-v4.1-flash');
    const turbo = merged.find((m) => m.id === 'glm-5.0-turbo');
    assert.equal(merged.length, 2, '同 id 不重复，v3 独有的补进来');
    assert.equal(ds.credits, 'x0.00', '应取旧接口的活动价而不是 v3 的原价');
    assert.equal(ds.creditsAfterQuota, 'x0.11');
    assert.equal(ds.promotion?.badge, '限时免费');
    assert.equal(turbo.credits, 'x0.30 credits');
  });

  test('第一顺位为空（旧接口失败）时完全退回第二顺位', () => {
    const v3 = parseModelDocument(v3文档(), { now: NOW });
    const merged = mergeModelSources([], v3);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].credits, 'x0.11 credits');
  });

  test('两路都为空时返回空数组', () => {
    assert.deepEqual(mergeModelSources([], []), []);
    assert.deepEqual(mergeModelSources(null, undefined), []);
  });
});

describe('presentPromotion：对外字段', () => {
  test('remaining_ms 按传入的当前时间现算', () => {
    const [m] = parseModelDocument(旧文档(), { now: NOW });
    const p = presentPromotion(m.promotion, NOW);
    assert.equal(p.badge, '限时免费');
    assert.equal(p.color, '#FF0000');
    assert.equal(p.valid_until, '2027-01-15T00:00:00+08:00');
    assert.equal(p.remaining_ms, Date.parse('2027-01-15T00:00:00+08:00') - NOW);
    // 同一份目录缓存换个时刻再组装，剩余时间必须跟着变
    const p2 = presentPromotion(m.promotion, NOW + 3600_000);
    assert.equal(p2.remaining_ms, p.remaining_ms - 3600_000);
  });

  test('已过期时 remaining_ms 归零而不是负数；无 validUntil 时不出该字段', () => {
    const [m] = parseModelDocument(旧文档(), { now: NOW });
    const p = presentPromotion(m.promotion, Date.parse('2027-02-01T00:00:00+08:00'));
    assert.equal(p.remaining_ms, 0);
    assert.equal('remaining_ms' in presentPromotion({ badge: '限时免费', color: null, validUntil: null }), false);
    assert.equal(presentPromotion(null), null);
  });
});
