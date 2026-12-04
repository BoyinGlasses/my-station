// Shell commands that deserve a second look before "allow": on the Mac a red warning, a second click and no "always";
// from a phone, not at all (deny or leave it to the Mac). Used by the page (ui/permissions.js) and by the server, which
// checks what a phone may answer. Patterns adapted from cubicle-crew (MIT, public/util.js). The key names the reason,
// under perm.danger in the locales.
const GIT_VAL_OPT = String.raw`(?:[Cc]|-(?:git-dir|work-tree|namespace|super-prefix|config-env))`;
const GIT_VAL = String.raw`(?:"[^"]*"|'[^']*'|[^\s"']\S*)`;
const GIT_FLAGS = String.raw`(?:\s+(?:-${GIT_VAL_OPT}\s+${GIT_VAL}|-(?!${GIT_VAL_OPT}(?:\s|$))-?[a-zA-Z][a-zA-Z0-9-]*(?:=${GIT_VAL})?))*`;
const SCAN_TYPES = new Set(['bash', 'mcp', 'other']);

export const DANGER = [
  [/\brm\b[^|;&\n]*\s-(?:r[a-z]*|[fivd]+r[fivd]*|-recursive)\b|\bfind\b[^|;&\n]*\s-delete\b|\b(?:remove-item|ri|rd|rmdir|del|erase)\b[^|;&\n]*\s-(?:r\b|rec\w*\b)|\b(?:rmdir|rd)(?:(?:\s+[^|;&\n]*)?\s|(?=\/))(?:\/[a-z](?::[^\s/]+)?)*\s*\/s\b|\b(?:del|erase)(?:(?:\s+[^|;&\n]*)?\s|(?=\/))(?:\/[a-z](?::[^\s/]+)?)*\s*\/[fsq]\b/i, 'rmRf'],
  [new RegExp(`\\bgit${GIT_FLAGS}\\s+push\\b[^|;&\\n]*(?:\\s(?:--force(?:-with-lease)?|-f\\b|--delete\\b)|\\s\\+[^\\s]+)`, 'i'), 'gitPush'],
  [new RegExp(`\\bgit${GIT_FLAGS}\\s+(?:reset\\s+--hard|clean\\s+-\\w*f|branch\\s+-D\\b|filter-(?:branch|repo)\\b|checkout\\s+--\\s+\\.|restore\\s+(?:--worktree\\s+|--staged\\s+)*\\.)`), 'gitReset'],
  [/\b(?:terraform|tofu|pulumi)\s+(?:apply|destroy|up)\b/i, 'infra'],
  [/\bkubectl\s+(?:delete|apply|drain)\b|\bhelm\s+(?:uninstall|delete)\b/i, 'kube'],
  [/\bdocker\s+(?:system\s+prune|volume\s+(?:rm|prune))\b/i, 'docker'],
  [/\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i, 'sql'],
  [/\b(?:npm|pnpm|yarn|cargo)\s+publish\b|\bgh\s+(?:repo|release)\s+delete\b/i, 'publish'],
  [/\b(?:curl|wget|irm|iwr|invoke-webrequest|invoke-restmethod|downloadstring)\b[^|\n]*\|\s*(?:sudo\s+|env\s+)?(?:[^\s|]*[\\/])?(?:(?:ba|z|da|k)?sh|pwsh|powershell(?:\.exe)?|python\d*(?:\.\d+)?|node|iex|invoke-expression)\b|\b(?:iex|invoke-expression)\b[^|;&\n]*\b(?:irm|iwr|invoke-webrequest|invoke-restmethod|downloadstring)\b|\b(?:pwsh|powershell)(?:\.exe)?\b[^|;&\n]*\s-(?:enc(?:odedcommand)?|ec)\b/i, 'pipeSh'],
  [/\bchmod\s+-R\s+777\b|\bmkfs\b|\bdd\s+if=/i, 'system'],
  [/\bsudo\b/, 'sudo'],
  [/\bprod(?:uction)?\b/i, 'prod'],
];
/** The reason a permission request is risky (a key under perm.danger), or null. p: { kind, type, detail }. */
export function dangerKey(p) {
  if ((p?.kind || 'perm') !== 'perm' || !SCAN_TYPES.has(p.type)) return null;
  return DANGER.find(([re]) => re.test(p.detail || ''))?.[1] || null;
}
