// 校验 赛事中心.html 内嵌 script 块语法（重建版）
const fs = require('fs');
const file = process.argv[2] || '赛事中心.html';
const src = fs.readFileSync(file, 'utf8');
const re = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
let m, n = 0, err = 0;
while ((m = re.exec(src))) {
  const attrs = m[1] || '';
  if (/type\s*=\s*["']?(application\/(ld\+json|json)|text\/template)/i.test(attrs)) continue;
  const code = m[2] || '';
  if (!code.trim()) continue;
  n++;
  try { new Function(code); } catch (e) { err++; console.log('block#' + n + ' ERROR: ' + e.message); }
}
console.log('script blocks:', n, 'errors:', err);
