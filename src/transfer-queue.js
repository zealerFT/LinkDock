const DEFAULT_TRANSFERS = Object.freeze({ maxConcurrent: 3 });

function transferSettings(input = {}, existing = DEFAULT_TRANSFERS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('文件传输设置格式无效');
  const maxConcurrent = Object.hasOwn(input, 'maxConcurrent') ? input.maxConcurrent : existing.maxConcurrent;
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) throw new Error('同时传输数量必须是 1–8 的整数');
  return { maxConcurrent };
}

class TransferQueue {
  constructor(getLimit = () => DEFAULT_TRANSFERS.maxConcurrent) { this.getLimit = getLimit; this.waiting = []; this.active = new Set(); }
  run(job, work) {
    return new Promise((resolve, reject) => { this.waiting.push({ job, work, resolve, reject }); this.pump(); });
  }
  cancel(job, error = new Error('传输已取消')) {
    const index = this.waiting.findIndex(item => item.job === job);
    if (index >= 0) this.waiting.splice(index, 1)[0].reject(error);
  }
  pump() {
    while (this.waiting.length && this.active.size < this.getLimit()) {
      const item = this.waiting.shift();
      if (item.job.cancelled) { item.reject(new Error('传输已取消')); continue; }
      this.active.add(item.job);
      Promise.resolve().then(item.work).then(item.resolve, item.reject).finally(() => { this.active.delete(item.job); this.pump(); });
    }
  }
}

module.exports = { TransferQueue, transferSettings, DEFAULT_TRANSFERS };
