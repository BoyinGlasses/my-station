import { el } from '../core/env.js';
import { TOKEN } from '../net/live.js';
import { t as tr } from '../../i18n/index.js';

export function modelChoices(input) {
  const filter = el('input', 'zc-model-filter');
  filter.type = 'search'; filter.hidden = true; filter.autocomplete = 'off';
  filter.placeholder = tr('chat.task.modelFilter'); filter.setAttribute('aria-label', tr('chat.task.modelFilterLabel'));
  const select = el('select', 'zc-model-list'); select.hidden = true; select.setAttribute('aria-label', tr('chat.task.selectModel'));
  const element = el('div', 'zc-model-choices'), status = el('small', 'zc-model-status'), retry = el('button', 'zc-model-retry', tr('chat.task.modelRetry'));
  status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite'); retry.type = 'button'; retry.hidden = true;
  element.append(filter, select, status, retry);
  select.addEventListener('change', () => { input.value = select.value; input.dispatchEvent(new Event('input')); });
  let current = '', lastTarget, allModels = [], baseStatus = '';
  const drawOptions = (q = '') => {
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = terms.length ? allModels.filter((m) => {
      const hay = `${m.id} ${m.name || ''}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    }) : allModels;
    const first = el('option', null, terms.length ? `${tr('chat.task.selectModel')} (${list.length}/${allModels.length})` : tr('chat.task.selectModel'));
    first.value = '';
    const groups = new Map();
    const ungrouped = [];
    for (const m of list) {
      const slash = m.id.indexOf('/');
      if (slash > 0 && allModels.length > 6) {
        const prov = m.id.slice(0, slash);
        if (!groups.has(prov)) groups.set(prov, []);
        groups.get(prov).push(m);
      } else ungrouped.push(m);
    }
    const makeOpt = (m) => {
      const o = el('option', null, m.name === m.id ? m.id : `${m.name} (${m.id})`);
      o.value = m.id;
      return o;
    };
    const nodes = [first, ...ungrouped.map(makeOpt)];
    for (const [prov, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const og = el('optgroup'); og.label = `${prov} (${items.length})`;
      og.append(...items.map(makeOpt));
      nodes.push(og);
    }
    select.replaceChildren(...nodes);
    select.value = input.value;
    if (select.selectedIndex < 0) select.selectedIndex = 0;
    status.textContent = terms.length ? `${list.length}/${allModels.length}` : baseStatus;
  };
  filter.addEventListener('input', () => drawOptions(filter.value));
  filter.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { filter.value = ''; drawOptions(''); } });
  retry.addEventListener('click', () => load(lastTarget, true));
  async function load(target, force = false) {
    lastTarget = target;
    const query = new URLSearchParams();
    if (target?.sid) query.set('sid', target.sid);
    else if (target?.dir && target?.agent) { query.set('dir', target.dir); query.set('agent', target.agent); }
    else { filter.hidden = true; select.hidden = true; status.textContent = ''; retry.hidden = true; current = ''; allModels = []; return; }
    if (TOKEN) query.set('k', TOKEN);
    const key = query.toString(); if (!force && key === current) return; current = key; filter.hidden = true; filter.value = ''; select.hidden = true; retry.hidden = true; allModels = [];
    status.textContent = tr('chat.task.modelLoading');
    const result = await fetch(`/api/models?${query}`).then((r) => r.ok ? r.json() : null).catch(() => null);
    if (current !== key) return;
    if (!result?.ok || !Array.isArray(result.models)) { status.textContent = tr('chat.task.modelFailed'); retry.hidden = false; return; }
    if (!result.models.length) { status.textContent = tr('chat.task.modelEmpty'); retry.hidden = false; return; }
    allModels = result.models;
    baseStatus = result.source === 'cli-aliases' ? tr('chat.task.modelAliases') : allModels.length > 12 ? tr('chat.task.modelCount', { n: allModels.length }) : '';
    filter.hidden = allModels.length <= 12;
    drawOptions('');
    select.hidden = false;
  }
  return { select, element, load };
}
