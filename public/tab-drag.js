(function (root) {
  function bind(list, move) {
    let dragging = '', target = '', after = false;
    function clear() {
      list.querySelectorAll('.drop-before, .drop-after, .dragging').forEach(node => node.classList.remove('drop-before', 'drop-after', 'dragging'));
      dragging = ''; target = '';
    }
    list.addEventListener('dragstart', event => {
      const button = event.target.closest('[data-session-select]');
      if (!button) { event.preventDefault(); return; }
      dragging = button.dataset.sessionSelect;
      event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', dragging);
      button.closest('.session-tab').classList.add('dragging');
    });
    list.addEventListener('dragover', event => {
      if (!dragging) return;
      event.preventDefault(); event.dataTransfer.dropEffect = 'move';
      const box = list.getBoundingClientRect();
      if (event.clientX < box.left + 36) list.scrollLeft -= 18;
      if (event.clientX > box.right - 36) list.scrollLeft += 18;
      list.querySelectorAll('.drop-before, .drop-after').forEach(node => node.classList.remove('drop-before', 'drop-after'));
      const node = event.target.closest('.session-tab');
      target = node?.dataset.tabId || '';
      if (!target || target === dragging) return;
      const rect = node.getBoundingClientRect(); after = event.clientX > rect.left + rect.width / 2;
      node.classList.add(after ? 'drop-after' : 'drop-before');
    });
    list.addEventListener('drop', event => { if (!dragging) return; event.preventDefault(); const id = dragging, to = target, insertAfter = after; clear(); if (to) move(id, to, insertAfter); });
    list.addEventListener('dragend', clear);
  }
  root.LinkDockTabDrag = { bind };
})(window);
