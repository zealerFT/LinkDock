(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LinkDockAiStream = factory();
})(typeof window === 'undefined' ? globalThis : window, () => {
  // Both the provider and renderer use SSE. Frames and UTF-8 characters may
  // arrive split across network reads; dispatch only complete frames.
  function createParser(onEvent) {
    let buffer = '';
    function dispatch(frame) {
      let event = 'message';
      const data = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) onEvent({ event, data: data.join('\n') });
    }
    return {
      push(chunk) {
        buffer += chunk;
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          dispatch(frame);
        }
      },
      finish() { if (buffer) dispatch(buffer); buffer = ''; },
    };
  }

  async function readReply(response, onDelta) {
    if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
      const data = await response.json();
      if (!response.ok || data.error) throw new Error(data.error || `请求失败（${response.status}）`);
      return data;
    }
    if (!response.body) throw new Error('AI 回复连接未建立，请重试');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let result;
    const parser = createParser(({ event, data }) => {
      if (result) return;
      const value = JSON.parse(data);
      if (event === 'error') throw new Error(value.error || 'AI 回复中断，请重试');
      if (event === 'delta' && typeof value.text === 'string') onDelta(value.text);
      if (event === 'done') result = value;
    });
    try {
      while (!result) {
        const { value, done } = await reader.read();
        if (done) { parser.push(decoder.decode()); parser.finish(); break; }
        parser.push(decoder.decode(value, { stream: true }));
      }
      if (!result) throw new Error('AI 回复连接中断，内容可能不完整，请重试');
      return result;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  return { createParser, readReply };
});
