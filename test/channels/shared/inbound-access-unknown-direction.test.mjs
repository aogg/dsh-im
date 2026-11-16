import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createAccessPolicy,
  createAccessPolicyScope,
} from '../../../src/channels/shared/access-policy.mjs';
import { evaluateInboundAccess } from '../../../src/channels/shared/inbound-access.mjs';

function owner(id) {
  return { id, canExecuteCommands: true };
}

function openScope() {
  return createAccessPolicyScope({
    mode: 'open',
    open: { defaultCanExecuteCommands: false, commandPermissionOverrides: [] },
    allowlist: { users: [] },
  });
}

function allowlistScope(users = []) {
  return createAccessPolicyScope({
    mode: 'allowlist',
    open: { defaultCanExecuteCommands: false, commandPermissionOverrides: [] },
    allowlist: { users },
  });
}

function provider(direct, group, { privileged = [] } = {}) {
  const settings = createAccessPolicy({ direct, group });
  const privilegedIds = new Set(privileged);
  return {
    getSettings: () => settings,
    isPrivileged: (senderIds) => (Array.isArray(senderIds) ? senderIds : [senderIds])
      .some((id) => privilegedIds.has(id)),
  };
}

// 未知方向（notify:<botId>:<targetId> 这类合成键上的提问卡）不能因为
// 「判不出私聊还是群聊」就直接拒绝：按访问策略判定，且只有当 direct 与
// group 两个方向都放行时才放行——取交集，判定结果永不宽于任一方向。
test('an unknown conversation direction is allowed only when both scopes allow the sender', () => {
  const operator = 'ou_operator';
  assert.deepEqual(evaluateInboundAccess(provider(openScope(), openScope()), {
    conversationType: null, senderIds: operator, isCommand: false,
  }), { allowed: true, reason: 'allowed' });

  // 两个方向同一 allowlist：放行。
  assert.deepEqual(evaluateInboundAccess(provider(allowlistScope([owner(operator)]), allowlistScope([owner(operator)])), {
    conversationType: null, senderIds: operator, isCommand: false,
  }), { allowed: true, reason: 'allowed' });

  // 只有私聊开放：交集拒绝（不能凭「某个方向放行」推断这个方向）。
  assert.deepEqual(evaluateInboundAccess(provider(openScope(), allowlistScope()), {
    conversationType: null, senderIds: operator, isCommand: false,
  }), { allowed: false, reason: 'sender-not-allowed' });

  // 只有群聊开放：同样拒绝。
  assert.deepEqual(evaluateInboundAccess(provider(allowlistScope(), openScope()), {
    conversationType: null, senderIds: operator, isCommand: false,
  }), { allowed: false, reason: 'sender-not-allowed' });

  // 未知方向不再返回「上下文非法」——这是作答按钮被误判为无权限的来源。
  const unknown = evaluateInboundAccess(provider(openScope(), allowlistScope()), {
    conversationType: undefined, senderIds: operator, isCommand: false,
  });
  assert.notEqual(unknown.reason, 'invalid-context');
});

test('an unknown conversation direction still honours each scope command permission', () => {
  const operator = 'ou_operator';
  const commandDenied = createAccessPolicyScope({
    mode: 'allowlist',
    open: { defaultCanExecuteCommands: false, commandPermissionOverrides: [] },
    allowlist: { users: [{ id: operator, canExecuteCommands: false }] },
  });
  // 命令权限按两个方向分别判定：任一方向不允许执行命令就不放行。
  assert.deepEqual(evaluateInboundAccess(provider(commandDenied, commandDenied), {
    conversationType: null, senderIds: operator, isCommand: true,
  }), { allowed: false, reason: 'command-not-allowed' });
  // 普通回答（isCommand=false）不受命令权限影响。
  assert.deepEqual(evaluateInboundAccess(provider(commandDenied, commandDenied), {
    conversationType: null, senderIds: operator, isCommand: false,
  }), { allowed: true, reason: 'allowed' });
});

test('an unknown direction keeps the privileged bypass and the damaged-policy fail-closed', () => {
  const privileged = provider(allowlistScope(), allowlistScope(), { privileged: ['ou_owner'] });
  // 特权在两个方向都是旁路，都旁路即放行（汇总结果的原因记为 allowed）。
  assert.equal(evaluateInboundAccess(privileged, {
    conversationType: null, senderIds: 'ou_owner', isCommand: true,
  }).allowed, true);
  // 损坏/缺失的策略依旧拒（fail-closed），不因方向未知而放宽。
  assert.deepEqual(evaluateInboundAccess({ getSettings: () => null }, {
    conversationType: null, senderIds: 'ou_owner', isCommand: false,
  }), { allowed: false, reason: 'policy-unavailable' });
  // 没有统一策略的旧部署维持放行（既有兼容口径）。
  assert.deepEqual(evaluateInboundAccess(null, {
    conversationType: null, senderIds: 'ou_owner', isCommand: false,
  }), { allowed: true, reason: 'policy-not-configured' });
});

test('a known conversation direction still reads only its own scope', () => {
  // 已知方向不进入未知分支：群聊名单里的人不会被私聊设置连带放行，反之亦然。
  const policy = provider(openScope(), allowlistScope());
  assert.deepEqual(evaluateInboundAccess(policy, {
    conversationType: 'direct', senderIds: 'ou_operator', isCommand: false,
  }), { allowed: true, reason: 'allowed' });
  assert.deepEqual(evaluateInboundAccess(policy, {
    conversationType: 'group', senderIds: 'ou_operator', isCommand: false,
  }), { allowed: false, reason: 'sender-not-allowed' });
});
