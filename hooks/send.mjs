#!/usr/bin/env node
// A hook for shells without curl (Windows): POSTs the hook's JSON from stdin to the office and prints the reply (the
// approval hooks read it). It never fails the hook: when the office isn't running it just exits.
//   node hooks/send.mjs http://127.0.0.1:4310/event --async      (events: fire and forget, 2 s at most)
//   node hooks/send.mjs http://127.0.0.1:4310/hook/permission --wait 600   (waits up to 600 s for your answer; 55 s without --wait)
//   node hooks/send.mjs http://127.0.0.1:4310/hook/loop --fast    (every step: the office's answer within 0.3 s, else none)
//   … --wait 86400   (waits that many seconds: a background session the office started, server/bg-sessions.mjs)
//   … --job          (says which session the office started it is: the name of its CLAUDE_JOB_DIR, and its inbox)
import http from 'node:http';
import path from 'node:path';

const [url, ...flags] = process.argv.slice(2), quick = flags.includes('--async'), fast = flags.includes('--fast');
const wantJson = flags.includes('--response-json');
const waitIdx = flags.indexOf('--wait'), wait = (waitIdx >= 0 ? Number(flags[waitIdx + 1]) : 0) || 55;
const headers = { 'Content-Type': 'application/json' };
if (!quick && !fast) headers['X-Office-Wait'] = String(wait);   // (how long this hook waits: the office holds a request no longer)
if (flags.includes('--job') && process.env.CLAUDE_JOB_DIR) headers['X-Office-Job'] = path.basename(process.env.CLAUDE_JOB_DIR);
if (flags.includes('--job') && process.env.CLAUDE_CODE_MESSAGING_SOCKET) headers['X-Office-Inbox'] = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
try {
  let body = Buffer.concat(chunks);
  const agent = flags.find((f) => f.startsWith('--agent='))?.slice(8);
  const event = flags.find((f) => f.startsWith('--event='))?.slice(8);
  if (agent) body = Buffer.from(JSON.stringify({ ...JSON.parse(body.toString('utf8')), agent, ...(event ? { hook_event_name: event } : {}) }), 'utf8');
  headers['Content-Length'] = String(body.length);
  const timeoutMs = Math.min(quick ? 2000 : fast ? 300 : wait * 1000, 2_147_483_647);
  const r = await new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers, timeout: 0 }, (res) => {
      const out = [];
      if (quick || wantJson) res.resume();
      else res.on('data', (c) => out.push(c));
      res.on('end', () => { clearTimeout(timer); resolve({ ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, text: Buffer.concat(out).toString('utf8') }); });
      res.on('close', () => { if (!res.complete) { clearTimeout(timer); reject(new Error('aborted')); } });
      res.on('error', (err) => { clearTimeout(timer); reject(err); });
    });
    req.setTimeout(0);
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    timer.unref?.();
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.end(body);
  });
  if (!quick && !wantJson && r.ok) process.stdout.write(r.text);   // (half an answer, or an error page, is no answer)
} catch { /* the office is closed: Claude Code carries on as usual */ }
if (wantJson) {
  const ev = flags.find((f) => f.startsWith('--event='))?.slice(8);
  if (ev === 'Stop') process.stdout.write('{"decision":""}');
  else process.stdout.write('{}');
}
