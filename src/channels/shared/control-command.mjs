import { enhanceContextContent } from './context-enhancement.mjs';
import { t } from './i18n.mjs';
import manifest from '../../../package.json' with { type: 'json' };

const CONTROL_COMMAND = /^\/(?:stop|steer|version)(?=$|\s)/iu;
const STOP_COMMAND = /^\/stop(?=$|\s)/iu;
const VERSION_COMMAND = /^\/version(?=$|\s)/iu;
const STOP_USAGE = '用法：/stop（不带参数）';
const VERSION_USAGE = '用法：/version（不带参数）';
const STEER_USAGE = '用法：/steer <补充指令>';
const TEXT_ONLY = '控制命令仅支持纯文字，请移除图片后重试。';

function commandResult(message, extra = {}) {
  return { message, ...extra };
}

function requestOptions(signal) {
  return signal ? { signal } : {};
}

function boundSession(harness, state, key) {
  if (typeof state?.sessionFor !== 'function') return null;
  const sessionId = state.sessionFor(key);
  if (typeof sessionId !== 'string' || !sessionId) return null;
  if (typeof harness?.workspaceSession !== 'function') {
    throw new TypeError('Harness does not support workspace sessions');
  }
  const session = harness.workspaceSession(sessionId, key);
  if (!session || typeof session !== 'object') {
    throw new TypeError('Harness returned an invalid workspace session');
  }
  return session;
}

export function isControlCommand(text) {
  return typeof text === 'string' && CONTROL_COMMAND.test(text.trim());
}

// Shared by explicit /steer and ordinary messages configured to steer. A null
// result guarantees no submission; exceptions must never trigger a second ask.
// A truthy result carries the accepted submission's identity so the channel can
// settle the user's receipt only when the turn really consumes the input:
// `{ accepted: true, sessionId, turn, rpcId }` (`rpcId` is null on a Harness
// that does not report it, and the channel then keeps the old "accepted means
// done" behavior).
export async function steerMessage(text, harness, state, key, {
  signal, control, enhancement, pendingInteraction = false, onAccepted,
} = {}) {
  if (pendingInteraction) return null;
  const session = boundSession(harness, state, key);
  if (!session) return null;
  if (typeof session.steerActiveTurn !== 'function') {
    throw new TypeError('Harness session does not support steering active turns');
  }
  const steering = enhancement
    ? enhanceContextContent(text, enhancement.snapshot, enhancement.source)
    : text;
  const options = requestOptions(signal);
  let accepted = null;
  if (typeof onAccepted === 'function') {
    options.onAccepted = (info) => {
      if (info && typeof info === 'object') accepted = info;
      onAccepted(info);
    };
  }
  const steered = await session.steerActiveTurn(steering, control, options);
  if (!steered) return null;
  const boundId = accepted?.sessionId ?? (typeof state?.sessionFor === 'function'
    ? state.sessionFor(key)
    : null);
  return {
    accepted: true,
    sessionId: typeof boundId === 'string' && boundId ? boundId : null,
    turn: Number.isSafeInteger(accepted?.turn) ? accepted.turn : null,
    rpcId: typeof accepted?.rpcId === 'string' && accepted.rpcId ? accepted.rpcId : null,
  };
}

/**
 * Stop the conversation's active turn, shared by `/stop` and the queued
 * message's "stop current and run now" button. Returns true when a stop was
 * requested; false when there is nothing running. Throws only when the
 * Harness session cannot stop turns at all.
 */
export async function stopActiveTurnFor(harness, state, key, control, signal) {
  const session = boundSession(harness, state, key);
  if (!session) return false;
  if (typeof session.stopActiveTurn !== 'function') {
    throw new TypeError('Harness session does not support stopping active turns');
  }
  return session.stopActiveTurn(control, requestOptions(signal));
}

// A5：stopActiveTurn 返回 false 只说明「所有权账本认为没有可停的 turn」，
// turn 实际可能活着（例如正阻塞在后台工具调用上）。用既有探测确认：
// hasActiveTurn（带 control 权限口径）优先，退回 isRunning（会话级口径）。
// 探测异常按未知处理，不改变 /stop 的答复语义。
async function probeSessionStillRunning(session, control, signal) {
  const options = requestOptions(signal);
  if (typeof session.hasActiveTurn === 'function') {
    return session.hasActiveTurn(control, options);
  }
  if (typeof session.isRunning === 'function') {
    return session.isRunning(options);
  }
  return null;
}

export async function runControlCommand(text, harness, state, key, {
  signal,
  hasImages = false,
  pendingInteraction = false,
  control,
  deferredDelivery,
  enhancement,
  // A channel that can observe Harness events passes this in to settle its
  // receipt only when the running turn really consumes the input. Without it
  // the command behaves exactly as before (one reply, reaction settled at once).
  onSteerAccepted,
} = {}) {
  if (!isControlCommand(text)) return null;
  const command = text.trim();
  const stop = STOP_COMMAND.test(command);
  const version = VERSION_COMMAND.test(command);

  if (hasImages) return commandResult(t(TEXT_ONLY));

  if (version) {
    return /^\/version$/iu.test(command)
      ? commandResult(`dsh-im v${manifest.version}`)
      : commandResult(t(VERSION_USAGE));
  }

  if (stop) {
    if (!/^\/stop$/iu.test(command)) return commandResult(t(STOP_USAGE));
    const session = boundSession(harness, state, key);
    if (!session) return commandResult(t('当前聊天没有正在运行的任务。'));
    if (typeof session.stopActiveTurn !== 'function') {
      throw new TypeError('Harness session does not support stopping active turns');
    }
    const stopped = await session.stopActiveTurn(control, requestOptions(signal));
    if (!stopped && deferredDelivery) {
      const background = await deferredDelivery.stop(key);
      if (background === 'stopped') return commandResult(t('已请求停止后台任务。'), { stopped: true });
      if (background === 'unavailable') {
        return commandResult(t('无法安全停止后台任务，请在 Harness 中查看并停止对应任务。'));
      }
    }
    if (!stopped) {
      // A5 假阴性兜底：所有权账本说没有可停的 turn，但 turn 实际可能活着。
      // 先用既有探测确认（hasActiveTurn → isRunning），探测到仍在运行而停止
      // 未生效时如实告知，绝不说「没有正在运行的任务」误导用户。
      let stillRunning = null;
      try {
        stillRunning = await probeSessionStillRunning(session, control, signal);
      } catch (probeError) {
        console.warn(`[dsh-im] /stop liveness probe failed [${JSON.stringify({
          event: 'stop-probe-failed', scene: 'control-command', stage: 'stop',
          conversationKey: key, error: probeError?.message ?? String(probeError),
          time: new Date().toISOString(),
        })}]`);
        stillRunning = null;
      }
      if (stillRunning === true) {
        console.warn(`[dsh-im] /stop reported nothing running but the session still looks active [${JSON.stringify({
          event: 'stop-ineffective', scene: 'control-command', stage: 'stop',
          conversationKey: key, sessionId: typeof session?.sessionId === 'string' ? session.sessionId : null,
          time: new Date().toISOString(),
        })}]`);
        return commandResult(t('检测到任务仍在运行，本次停止请求未生效，请稍后重试或到 DSH 手动停止。'));
      }
    }
    return stopped
      ? commandResult(t('已请求停止当前任务。'), { stopped: true })
      : commandResult(t('当前聊天没有正在运行的任务。'));
  }

  const match = /^\/steer(?:\s+([\s\S]*))?$/iu.exec(command);
  const instruction = match?.[1]?.trim() ?? '';
  if (!instruction) return commandResult(t(STEER_USAGE));
  if (pendingInteraction) {
    return commandResult([
      t('当前任务正在等待你的回答或审批。'),
      '',
      t('请先处理当前请求，或者发送 /stop 停止任务。'),
    ].join('\n'));
  }

  const session = boundSession(harness, state, key);
  if (!session) {
    return commandResult(t('当前聊天没有绑定会话，无法补充指令。请先绑定会话。'));
  }
  // A mid-turn correction carries the same provenance as the message that
  // opened the turn, so a group member who steers is identified too.
  const steered = await steerMessage(instruction, harness, state, key, {
    signal,
    control,
    enhancement,
    ...(typeof onSteerAccepted === 'function' ? { onAccepted: onSteerAccepted } : {}),
  });
  if (!steered) {
    return commandResult(t('任务已结束，没有正在运行的任务，无法补充指令。请直接发送消息开始新任务。'));
  }
  // `/steer` already answers with one reply; the reaction stays in the queue
  // state until the running turn consumes the input, so the caller must not
  // settle it on this return. `steered` is only flagged when the channel can
  // actually observe that consumption.
  return commandResult(
    t('已提交补充指令，Agent 会在下一步读取。'),
    steered.rpcId ? { steered: true } : {},
  );
}
