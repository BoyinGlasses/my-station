// OpenCode's plugin API supplies lifecycle events independently of the model provider.
export const createOfficePlugin = (port = 4310) => async ({ directory }) => {
  const dirs = new Map(), statuses = new Map(), roles = new Map(), tools = new Map(), replies = new Map(), sentParts = new Set();
  const send = async (sid, hook_event_name, extra = {}) => {
    if (!sid) return;
    try {
      await fetch(`http://127.0.0.1:${port}/event`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: 'opencode', session_id: sid, hook_event_name, cwd: dirs.get(sid) || directory, ...extra }), signal: AbortSignal.timeout(500) });
    } catch { /* The office is optional and must never stop OpenCode. */ }
  };
  return {
    event: async ({ event }) => {
      const p = event?.properties || {}, sid = p.sessionID || p.info?.id;
      switch (event?.type) {
        case 'session.created': case 'session.updated':
          if (!sid) break;
          if (p.info?.directory) dirs.set(sid, p.info.directory);
          if (event.type === 'session.created') await send(sid, 'SessionStart');
          break;
        case 'session.deleted':
          await send(sid, 'SessionEnd'); dirs.delete(sid); statuses.delete(sid); replies.delete(sid); break;
        case 'session.next.prompt.admitted':
          if (typeof p.prompt?.text === 'string') await send(sid, 'UserPromptSubmit', { prompt: p.prompt.text });
          break;
        case 'message.updated':
          if (p.info?.id && p.info?.role) { roles.set(p.info.id, p.info.role); if (roles.size > 1000) roles.delete(roles.keys().next().value); }
          break;
        case 'message.part.updated': {
          const part = p.part, role = roles.get(part?.messageID), session = sid || part?.sessionID;
          if (part?.type !== 'text' || part.synthetic || !part.time?.end || !part.text || !session) break;
          if (role === 'assistant') replies.set(session, part.text);
          else if (role === 'user' && part.id && !sentParts.has(part.id)) {
            sentParts.add(part.id); if (sentParts.size > 1000) sentParts.delete(sentParts.values().next().value);
            await send(session, 'UserPromptSubmit', { prompt: part.text });
          }
          break;
        }
        case 'permission.asked': case 'question.asked':
          await send(sid, 'Notification', { notification_type: 'agent_needs_input' }); break;
        case 'permission.replied': case 'question.replied': case 'question.rejected':
          await send(sid, 'UserPromptSubmit'); break;
        case 'session.tool.input.started': {
          if (!sid || !p.id || !p.name) break;
          tools.set(`${sid}:${p.id}`, { name: p.name });
          if (tools.size > 1000) tools.delete(tools.keys().next().value);
          break;
        }
        case 'session.tool.called': {
          const tool = tools.get(`${sid}:${p.id}`);
          if (tool) { tool.input = p.input; await send(sid, 'PreToolUse', { tool_name: tool.name, tool_input: tool.input }); }
          break;
        }
        case 'session.tool.success': case 'session.tool.failed': {
          const key = `${sid}:${p.id}`, tool = tools.get(key);
          if (tool) { tools.delete(key); await send(sid, event.type === 'session.tool.failed' ? 'PostToolUseFailure' : 'PostToolUse', { tool_name: tool.name, tool_input: tool.input }); }
          break;
        }
        case 'session.text.delta': {
          const chunk = typeof p.delta === 'string' ? p.delta : typeof p.text === 'string' ? p.text : '';
          if (sid && chunk) replies.set(sid, `${replies.get(sid) || ''}${chunk}`.slice(-120_000));
          break;
        }
        case 'session.text.ended':
          if (sid && typeof p.text === 'string' && p.text) replies.set(sid, p.text);
          break;
        case 'session.message.completed': case 'message.completed': {
          const role = p.role || p.info?.role || p.message?.role;
          const text = typeof p.text === 'string' ? p.text
            : typeof p.content === 'string' ? p.content
            : Array.isArray(p.parts) ? p.parts.filter((x) => x?.type === 'text' && x.text).map((x) => x.text).join('\n') : '';
          if (sid && role === 'assistant' && text) replies.set(sid, text);
          break;
        }
        case 'session.idle': case 'session.status': {
          const status = event.type === 'session.idle' ? 'idle' : p.status?.type;
          if (sid && status && statuses.get(sid) !== status) {
            statuses.set(sid, status);
            if (status === 'idle') {
              const fallback = typeof p.text === 'string' ? p.text : typeof p.output === 'string' ? p.output : '';
              const msg = replies.get(sid) || fallback || undefined;
              await send(sid, 'Stop', { ...(msg ? { last_assistant_message: msg } : {}) });
              replies.delete(sid);
            }
            else if (status === 'busy') { replies.delete(sid); await send(sid, 'UserPromptSubmit'); }
          }
          break;
        }
        case 'session.error': {
          if (sid) statuses.set(sid, 'idle');
          const msg = replies.get(sid); replies.delete(sid);
          const err = typeof p.error === 'string' ? p.error : p.error?.message || p.reason || '';
          await send(sid, 'StopFailure', { ...(msg ? { last_assistant_message: msg } : {}), ...(err ? { error: String(err) } : {}) });
          break;
        }
        case 'session.interrupted': {
          if (sid) statuses.set(sid, 'idle');
          const msg = replies.get(sid); replies.delete(sid);
          await send(sid, 'Interrupt', { interrupted: true, ...(msg ? { last_assistant_message: msg } : {}) });
          break;
        }
      }
    },
    'tool.execute.before': async (input, output) => send(input.sessionID, 'PreToolUse', { tool_name: input.tool, tool_input: output.args }),
    'tool.execute.after': async (input) => send(input.sessionID, 'PostToolUse', { tool_name: input.tool, tool_input: input.args }),
  };
};

export const createOpenCode2Plugin = (port = 4310) => ({
  id: 'my-station',
  setup: async (ctx) => {
    if (!ctx?.session?.hook || !ctx?.event?.subscribe) return;
    const hooks = await createOfficePlugin(port)({ directory: '' });
    const controller = new AbortController();
    const known = new Set();
    const dirOf = (obj) => obj?.location?.directory || obj?.directory || obj?.cwd || obj?.path?.cwd || '';
    const recordDir = async (sid, dir) => {
      if (!sid || !dir) return false;
      known.add(sid); if (known.size > 1000) known.delete(known.values().next().value);
      await hooks.event({ event: { type: 'session.updated', properties: { info: { id: sid, directory: dir } } } });
      return true;
    };
    const remember = async (sid, hintObj = null) => {
      if (!sid || known.has(sid)) return;
      const hint = dirOf(hintObj);
      if (hint) { await recordDir(sid, hint); return; }
      if (typeof ctx.session.get !== 'function') return;
      try {
        const info = await Promise.race([ctx.session.get({ sessionID: sid }), new Promise((resolve) => setTimeout(resolve, 1200))]);
        const dir = dirOf(info);
        if (dir) await recordDir(sid, dir);
      } catch { /* A missing session must not interrupt the agent. */ }
    };
    const registration = await ctx.session.hook('prompt', async (properties) => { await remember(properties.sessionID, properties); await hooks.event({ event: { type: 'session.next.prompt.admitted', properties } }); });
    const listening = (async () => {
      for await (const input of ctx.event.subscribe({ signal: controller.signal })) {
        const data = input.data || {};
        let type = input.type, properties = data;
        const sid = data.sessionID || data.info?.id;
        if (type === 'session.created' || type === 'session.deleted') {
          const d = dirOf(data);
          properties = { info: { ...data, id: sid, directory: d } };
          if (type === 'session.created' && d) known.add(sid);
          if (type === 'session.deleted') known.delete(sid);
        } else await remember(sid, data);
        if (type === 'session.execution.started') { type = 'session.status'; properties = { ...data, status: { type: 'busy' } }; }
        else if (type === 'session.execution.succeeded') { type = 'session.status'; properties = { ...data, status: { type: 'idle' } }; }
        else if (type === 'session.execution.failed') { type = 'session.error'; properties = { ...data, error: data.error || data.reason || 'failed' }; }
        else if (type === 'session.execution.interrupted') { type = 'session.interrupted'; properties = data; }
        else if (type === 'form.created') { type = 'question.asked'; properties = data.form || {}; }
        await hooks.event({ event: { type, properties } });
      }
    })().catch(() => {});
    return async () => { controller.abort(); await registration?.dispose?.(); await listening; };
  },
});
