// Bridge core: inbound WeCom messages -> dsh agents -> outbound replies.
//
// The driving pattern mirrors @deepseek-ai/dsh-headless and dsh-im-hub:
// create one agent per chat, followup a user message, wait for quiescence,
// and read the assistant text back from the session log. Agents are kept
// alive per chat so multi-turn conversations retain context.

import { randomUUID } from 'node:crypto';
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { WeComAdapter } from './wecom-adapter.js';

/** Aggregate the plain-text content of an assistant message. */
function assistantText(message) {
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

/** Chunk a long text into <= maxLen pieces on newline boundaries when possible. */
export function splitText(text, maxLen) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n', maxLen);
    if (cut < maxLen / 2) cut = rest.lastIndexOf(' ', maxLen);
    if (cut < maxLen / 2) cut = maxLen;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export class Bridge {
  constructor(ctx, config) {
    this.ctx = ctx;
    this.config = config;
    /** key (wecom:chatId) -> chat state. */
    this.chats = new Map();
    /** sessionId -> pending reply collector for in-flight turns. */
    this.pending = new Map();
    this.adapter = undefined;
    this.disposeListener = undefined;
    this.stopped = false;
    this.idleTimer = undefined;
  }

  // ------------------------------------------------------------------ life

  async start() {
    const loader = this.ctx.get('loader');
    if (loader?.await) await loader.await();
    this.disposeListener = this.ctx.on('session/event', (session, event) => {
      const collector = this.pending.get(session.id);
      if (collector === undefined) return;
      if (event.type === 'assistant/message') {
        const text = assistantText(event.data.message);
        if (text !== '') collector.parts.push(text);
      } else if (event.type === 'turn/end') {
        collector.reason = event.data.reason;
      }
    });

    this.adapter = new WeComAdapter({
      botId: this.config.botId,
      secret: this.config.secret,
      websocketUrl: this.config.websocketUrl,
      onMessage: (input) => this.handleMessage(input),
      logger: this.ctx.logger
    });
    await this.adapter.start();

    if (this.config.agent.idleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => this.reapIdle(), Math.min(this.config.agent.idleTimeoutMs, 60_000));
      this.idleTimer.unref?.();
    }
  }

  stop() {
    this.stopped = true;
    if (this.disposeListener !== undefined) this.disposeListener();
    if (this.idleTimer !== undefined) clearInterval(this.idleTimer);
    try {
      this.adapter?.stop();
    } catch {
      /* containment */
    }
    this.adapter = undefined;
    for (const chat of this.chats.values()) {
      chat.dispose().catch(() => {});
    }
    this.chats.clear();
  }

  // -------------------------------------------------------------- messaging

  /**
   * Entry point called by the adapter for an inbound user message.
   * @param input - { chatId, userId, text, reply(content) }.
   */
  async handleMessage(input) {
    const { chatId, userId, text } = input;
    if (typeof text !== 'string' || text.trim() === '') return;

    if (!this.isAllowed(userId)) {
      await input.reply('⛔ 你没有权限使用此助手 / You are not allowed to use this assistant.');
      return;
    }

    if (text.startsWith('/')) {
      await this.handleCommand(chatId, text, input);
      return;
    }

    const key = `wecom:${chatId}`;
    const chat = await this.getOrCreateChat(key);
    const run = chat.busy.then(() => this.runTurn(chat, input));
    chat.busy = run.catch(() => {});
    await run;
  }

  isAllowed(userId) {
    const allow = this.config.allowedUserIds || [];
    return allow.length === 0 || allow.includes(String(userId));
  }

  async handleCommand(chatId, text, input) {
    const [cmd, ...rest] = text.split(/\s+/);
    switch (cmd) {
      case '/help':
        await input.reply(
          [
            '📖 可用命令:',
            '  /help   - 显示帮助',
            '  /reset  - 清空当前会话上下文，重新开始',
            '  /status - 显示运行状态',
            '直接发送消息即可与太白对话。'
          ].join('\n')
        );
        break;
      case '/reset': {
        const key = `wecom:${chatId}`;
        const chat = this.chats.get(key);
        if (chat !== undefined) {
          this.chats.delete(key);
          await chat.dispose();
          await input.reply('🔄 已清空上下文，开始新的会话。');
        } else {
          await input.reply('当前没有活跃会话。');
        }
        break;
      }
      case '/status': {
        const agents = this.ctx.get('agents');
        await input.reply(
          [
            '📊 状态:',
            `  活跃 IM 会话: ${this.chats.size}`,
            `  活跃 dsh 智能体: ${agents?.list?.().length ?? '未知'}`,
            '  通道: 企业微信 (WebSocket)'
          ].join('\n')
        );
        break;
      }
      default:
        await input.reply(`未知命令: ${cmd} (输入 /help 查看可用命令)`);
    }
  }

  // ----------------------------------------------------------------- chats

  async getOrCreateChat(key) {
    let chat = this.chats.get(key);
    if (chat === undefined) {
      chat = await this.createChat(key);
      this.chats.set(key, chat);
    }
    chat.lastUsed = Date.now();
    return chat;
  }

  async createChat(key) {
    const ctx = this.ctx;
    const defaultModel = ctx.get('agentDefaultModel');
    const selection = defaultModel?.currentSelection?.();
    if (selection === undefined) throw new Error('agentDefaultModel service is unavailable');
    const provider = this.config.agent.provider || selection.provider;
    const model = this.config.agent.model || selection.model;
    const cwd = this.config.agent.cwd || process.cwd();
    const presetId = this.config.agent.preset || undefined;

    // Resolve + mount the preset inside setup, exactly like the host api-proxy
    // does for browser-created sessions (`meta.agentPreset` alone is not
    // consumed; the caller must call presets.mount in setup).
    const presets = ctx.get('agentPresets');
    let resolvedPresetId;
    if (presets !== undefined && presetId) {
      resolvedPresetId = (await presets.resolve(presetId)).id;
    }

    const sessionId = SessionId(`wecom-${randomUUID()}`);
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd, agentPreset: resolvedPresetId },
      agentOptions: { provider, model },
      setup: async (agentCtx) => {
        installModelSelection(agentCtx, {
          current: { provider, model },
          assembled: undefined
        });
        if (presets !== undefined && resolvedPresetId) {
          await presets.mount(agentCtx, resolvedPresetId);
        }
      }
    });
    await handle.agent.whenIdle();
    return {
      key,
      agent: handle.agent,
      dispose: handle.dispose,
      busy: Promise.resolve(),
      lastUsed: Date.now()
    };
  }

  async runTurn(chat, input) {
    const { text, reply } = input;
    const sessionId = chat.agent.session.id;
    const collector = { parts: [], reason: undefined };
    this.pending.set(sessionId, collector);
    try {
      chat.agent.followup(
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'plugin', plugin: 'dsh-wecom', form: 'relay' }
        })
      );
      await chat.agent.whenIdle();
      await this.ctx.sessions.flush(chat.agent.session);
      const answer = collector.parts.join('\n\n').trim();
      const reason = collector.reason;
      if (reason?.kind === 'error') {
        const err = reason.error;
        await reply(`⚠️ 出错了: ${err.code}: ${err.message}`);
        return;
      }
      if (answer === '') {
        await reply('(无文本回复)');
        return;
      }
      for (const chunk of splitText(answer, this.config.agent.maxMessageLength)) {
        await reply(chunk);
      }
    } catch (error) {
      try {
        await reply(`❌ 执行失败: ${error instanceof Error ? error.message : String(error)}`);
      } catch {
        /* containment */
      }
    } finally {
      this.pending.delete(sessionId);
    }
  }

  reapIdle() {
    const now = Date.now();
    const timeout = this.config.agent.idleTimeoutMs;
    for (const [key, chat] of this.chats) {
      if (now - chat.lastUsed > timeout) {
        this.chats.delete(key);
        chat.dispose().catch(() => {});
      }
    }
  }
}
