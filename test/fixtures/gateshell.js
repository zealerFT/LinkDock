// Cursor/erase/SGR/OSC frames from the reported GateShell redraw, with no
// credentials or real host names. Preserve zero coordinates and large moves.
const menu = [
  '" =============================================================================',
  '"     Quit: Use ":q<Enter>".',
  '"     Move: Use the cursor keys, or "j" to go down, "k" to go up',
  '"   Search: Use "/{patten}<Enter>" and then "n"/"N" to search',
  '"           Or use "ls" in "[Search]" to search result.',
  '"     Jump: Use ":{number}<Enter>" to jump to line {number}.',
  '" Password: Use ":passwd<Enter>" to change your password.',
  '"  Refresh: Use "reload" and "ls" in "[Search]" to refresh',
  '" Language: Use "e" to change language encoding',
  '"  Sorting: Use "ctrl+s" to change sorting mode',
  '" =============================================================================',
];
const header = '\x1b[0;0H\x1b[H\x1b[J' + menu.map(line => `\x1b[1024D\x1b[K\x1b[36m${line}\x1b[0m\x1b[1B`).join('');
const listing = '\x1b[1024D\x1b[K  [Search]\x1b[1B\x1b[1024D\x1b[K  No more instances';
const footer = '\x1b[23;1H\x1b[1024D\x1b[K\x1b[7;32m' + ' '.repeat(79) + '\x1b[0m\x1b[24;1H\x1b[1024D\x1b[K0/0, name-asc\x1b[14;20H';
const frames = [
  '\x1b]0;GateShell\x07\x1b]0;GateShell\x07\x1b[23;1H\x1b[1024D\x1b[K\x1b[7;32m==>Is getting the instances, please wait patiently ...\x1b[0m',
  header + listing + footer,
  '\x1b[H\x1b[J\x1b[1024D\x1b[K  No more instances\x1b[1;1H\x1b[1024D\x1b[K  \x1b[4mNo more instances\x1b[0m',
  header + listing + footer.replace('name-asc', 'name-desc'),
];
module.exports = { frames };
