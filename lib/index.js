import z from '@deepseek-ai/schemastery';
import { Bridge } from './bridge.js';

/** Stable Cordis plugin name (row id in the bundle patch). */
export const name = 'dsh-wecom';

/**
 * Core services the bridge needs before it can drive turns. `loader` is
 * awaited at start so the whole tree is mounted before the first message.
 */
export const inject = ['agentDefaultModel', 'agents', 'sessions', 'loader'];

/** Configuration schema (validated by the Cordis loader). */
export const Config = z.object({
  /** Master switch: when false the whole gateway stays dormant. */
  enabled: z.boolean().default(true),

  /** WeCom Smart Robot bot ID (企业微信智能机器人 ID). */
  botId: z.string().default(''),
  /** WeCom Smart Robot secret (企业微信智能机器人密钥). */
  secret: z.string().role('secret').default(''),
  /** WebSocket gateway URL. */
  websocketUrl: z.string().default('wss://openws.work.weixin.qq.com'),
  /** WeCom userids allowed to talk to the bot; empty = everyone. */
  allowedUserIds: z.array(z.string()).default([]),

  agent: z.object({
    /** Agent preset to mount (defaults to the taibai assistant). */
    preset: z.string().default('taibai'),
    /** Working directory for agent sessions (defaults to the dsh process cwd). */
    cwd: z.string().default(''),
    /** Override provider/model; empty = use the deployment default selection. */
    provider: z.string().default(''),
    model: z.string().default(''),
    /** Maximum chars per outbound message; longer replies are split. */
    maxMessageLength: z.number().default(4000),
    /** Idle ms before a chat's agent is disposed (memory reclamation). 0 = never. */
    idleTimeoutMs: z.number().default(30 * 60 * 1000)
  }).default({})
});

let activeBridge;

/** Mount the WeCom gateway: start the bridge, own its lifecycle. */
export function apply(ctx, config) {
  if (!config.enabled) return;
  const bridge = new Bridge(ctx, config);
  activeBridge = bridge;
  bridge.start().catch((error) => {
    console.error('[dsh-wecom] start failed: ' + (error instanceof Error ? error.message : String(error)));
    ctx.logger?.warn?.(`dsh-wecom: failed to start: ${error instanceof Error ? error.message : String(error)}`);
  });
  return () => {
    bridge.stop();
    if (activeBridge === bridge) activeBridge = undefined;
  };
}
