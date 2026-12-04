function uiPatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('界面设置格式无效');
  const result = {};
  if (Object.hasOwn(input, 'theme')) {
    if (!['dark', 'light', 'system'].includes(input.theme)) throw new Error('外观模式无效');
    result.theme = input.theme;
  }
  for (const key of ['aiDockMinimized', 'sidebarCollapsed', 'terminalFocus', 'recentCommandsEnabled', 'logHighlights']) {
    if (!Object.hasOwn(input, key)) continue;
    if (typeof input[key] !== 'boolean') throw new Error('界面开关必须为布尔值');
    result[key] = input[key];
  }
  if (Object.hasOwn(input, 'windowOpacity')) {
    if (!Number.isInteger(input.windowOpacity) || input.windowOpacity < 40 || input.windowOpacity > 100) throw new Error('窗口不透明度应为 40–100');
    result.windowOpacity = input.windowOpacity;
  }
  for (const [key, choices] of Object.entries({ colorPreset: ['default', 'mint', 'custom'], terminalTheme: ['auto', 'tokyo', 'dracula', 'solarized'] })) {
    if (!Object.hasOwn(input, key)) continue;
    if (!choices.includes(input[key])) throw new Error('配色方案无效');
    result[key] = input[key];
  }
  if (Object.hasOwn(input, 'customColors')) {
    if (!input.customColors || typeof input.customColors !== 'object' || Array.isArray(input.customColors)) throw new Error('自定义颜色格式无效');
    result.customColors = {};
    for (const key of ['background', 'foreground', 'accent', 'terminalBackground', 'terminalForeground']) {
      const color = input.customColors[key];
      if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) throw new Error('请选择有效的六位颜色');
      result.customColors[key] = color.toLowerCase();
    }
  }
  if (Object.hasOwn(input, 'aiOrbPosition')) {
    const value = input.aiOrbPosition;
    if (value === null) result.aiOrbPosition = null;
    else if (value && ['left', 'top'].every(key => Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 100000)) {
      result.aiOrbPosition = { left: Math.round(value.left), top: Math.round(value.top) };
    } else throw new Error('AI 图标位置无效');
  }
  return result;
}

module.exports = { uiPatch };
