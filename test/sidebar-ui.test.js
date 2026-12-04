const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const styles = fs.readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8');

test('connection groups start collapsed and the all-groups control reflects its action', () => {
  assert.match(app, /if \(!state\.expandedGroupsInitialized\) \{\s*\/\/ Keep the tree compact on first launch\.[\s\S]*?state\.expandedGroups\.clear\(\);/);
  assert.match(app, /expandAllButton\.title = allExpanded \? '收起全部分组' : '展开全部分组';/);
});

test('search surface does not receive an inner light-theme fill or focus halo', () => {
  assert.match(styles, /\.search-box \{[\s\S]*?background: var\(--panel-solid\);[\s\S]*?box-shadow: none;/);
  assert.match(styles, /\.search-box:focus-within \{[\s\S]*?box-shadow: none;/);
  assert.match(styles, /:root\[data-theme="light"\] \.search-box input \{ background: transparent; \}/);
});

test('xterm viewport uses the themed terminal surface instead of its default black gutter', () => {
  assert.match(styles, /--terminal-bg:\s*#090f1c;/);
  assert.match(styles, /:root\[data-theme="light"\][\s\S]*?--terminal-bg:\s*#fcfdff;/);
  assert.match(styles, /#terminalOutput \.xterm,[\s\S]*?#terminalOutput \.xterm-viewport,[\s\S]*?#terminalOutput \.xterm-screen \{ background-color: var\(--terminal-bg\); \}/);
});
