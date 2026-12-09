// "Ask Helsinki" panel: questions to the Claude analyst (server/analyst.js), streamed progress,
// and the daily briefing.
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Minimal markdown → HTML. Everything is escaped first; only these constructs become tags.
function md(src) {
  const lines = esc(src).split('\n');
  const out = [];
  const inline = (s) => s.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*\|.*\|\s*$/.test(l)) { // table
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      i--;
      const cells = (r) => r.trim().slice(1, -1).split('|').map((c) => inline(c.trim()));
      const body = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r));
      out.push(`<table class="ask-table"><thead><tr>${cells(body[0]).map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${body.slice(1).map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    } else if (/^#{1,4}\s/.test(l)) out.push(`<h4>${inline(l.replace(/^#+\s*/, ''))}</h4>`);
    else if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l), items = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ''));
      i--;
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`);
    } else if (l.trim()) out.push(`<p>${inline(l)}</p>`);
  }
  return out.join('');
}

const TOOL_LABEL = { sql: 'Checking the recorded data…', live: 'Looking at the city right now…' };
let session = null, busy = false;

function open() {
  $('ask').hidden = false;
  document.body.classList.add('asking');
  $('ask-input').focus();
  loadBriefing();
}
function close() { $('ask').hidden = true; document.body.classList.remove('asking'); }

function bubble(cls, html) {
  const d = document.createElement('div');
  d.className = `ask-msg ${cls}`;
  d.innerHTML = html;
  $('ask-log').appendChild(d);
  $('ask-log').scrollTop = $('ask-log').scrollHeight;
  return d;
}

async function send(question) {
  if (busy || !question.trim()) return;
  busy = true;
  $('ask-send').disabled = true;
  $('ask-chips').hidden = true;
  bubble('q', esc(question));
  const work = bubble('work', '<span class="ask-spin"></span><span class="ask-now">Thinking…</span>');
  const thoughts = [];
  const status = (html) => { work.querySelector('.ask-now').innerHTML = html; $('ask-log').scrollTop = $('ask-log').scrollHeight; };
  try {
    const r = await fetch('api/ask', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question, session }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error ?? `HTTP ${r.status}`); }
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let k;
      while ((k = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, k); buf = buf.slice(k + 2);
        const ev = /^event: (.+)$/m.exec(chunk)?.[1], data = /^data: (.+)$/m.exec(chunk)?.[1];
        if (!ev || !data) continue;
        const d = JSON.parse(data);
        if (ev === 'thinking') {
          thoughts.push(d.text);
          status(md(d.text)); // the latest thought, as Claude works
        } else if (ev === 'tool') {
          if (!thoughts.length) status(esc(TOOL_LABEL[d.name] ?? 'Checking the data…'));
        } else if (ev === 'answer') {
          session = d.sessionId ?? session;
          work.remove();
          const a = bubble('a', md(d.answer || 'No answer.'));
          if (thoughts.length) {
            const det = document.createElement('details');
            det.className = 'ask-steps';
            det.innerHTML = `<summary>Thinking</summary>${thoughts.map((t) => `<div class="ask-thought">${md(t)}</div>`).join('')}`;
            a.appendChild(det);
          }
        } else if (ev === 'error') throw new Error(d.error);
      }
    }
  } catch (e) {
    work.remove();
    bubble('err', esc(e.message));
  } finally {
    busy = false;
    $('ask-send').disabled = false;
  }
}

async function loadBriefing() {
  try {
    const j = await (await fetch('api/briefing')).json();
    if (!j.enabled) { $('ask-brief').innerHTML = `<div class="muted">Ask ${window.CITY?.name ?? 'Helsinki'} needs a Claude token on the server (CLAUDE_CODE_OAUTH_TOKEN).</div>`; return; }
    const b = j.briefing;
    $('ask-brief').innerHTML = b
      ? `<details${$('ask-log').children.length ? '' : ' open'}><summary>Morning briefing · ${esc(b.date)}</summary><div class="ask-md">${md(b.text)}</div></details>`
      : '<div class="muted">No briefing yet today (written at 07:00). <button class="btn" id="ask-brief-now">Write it now</button></div>';
    $('ask-brief-now')?.addEventListener('click', async (e) => {
      e.target.disabled = true; e.target.textContent = 'Writing… (about a minute)';
      try { const r = await fetch('api/briefing', { method: 'POST' }); if (!r.ok) throw new Error((await r.json()).error); loadBriefing(); }
      catch (err) { e.target.textContent = `Failed: ${err.message}`; }
    });
  } catch { /* offline */ }
}

$('hud-ask').onclick = () => ($('ask').hidden ? open() : close());
$('ask-close').onclick = close;
$('ask-new').onclick = () => { session = null; $('ask-log').innerHTML = ''; $('ask-chips').hidden = false; };
$('ask-form').onsubmit = (e) => { e.preventDefault(); const q = $('ask-input').value; $('ask-input').value = ''; send(q); };
$('ask-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('ask-form').requestSubmit(); } });
for (const b of document.querySelectorAll('#ask-chips button')) b.onclick = () => send(b.textContent);
