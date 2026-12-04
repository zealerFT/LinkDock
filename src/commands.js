const COMMANDS = [
  { command: 'pwd', description: '查看当前目录', kinds: ['shell', 'k8s'] },
  { command: 'ls -lah', description: '查看目录详情', kinds: ['shell', 'k8s'] },
  { command: 'cd ', description: '切换目录', kinds: ['shell', 'k8s'] },
  { command: 'df -h', description: '查看磁盘空间', kinds: ['shell', 'k8s'] },
  { command: 'du -sh *', description: '查看目录大小', kinds: ['shell', 'k8s'] },
  { command: 'top', description: '查看进程和资源', kinds: ['shell', 'k8s'] },
  { command: 'ps aux | head', description: '查看进程', kinds: ['shell', 'k8s'] },
  { command: 'tail -f ', description: '跟踪日志文件', kinds: ['shell', 'k8s'] },
  { command: 'grep -R "" .', description: '递归搜索文本', kinds: ['shell', 'k8s'] },
  { command: 'docker ps', description: '查看容器', kinds: ['shell'] },
  { command: 'docker logs -f ', description: '跟踪容器日志', kinds: ['shell'] },
  { command: 'docker exec -it  sh', description: '进入容器', kinds: ['shell'] },
  { command: 'kubectl get pods', description: '查看 Pod', kinds: ['k8s', 'shell'] },
  { command: 'kubectl get deploy', description: '查看 Deployment', kinds: ['k8s', 'shell'] },
  { command: 'kubectl describe pod ', description: '查看 Pod 详情', kinds: ['k8s', 'shell'] },
  { command: 'kubectl logs -f ', description: '跟踪 Pod 日志', kinds: ['k8s', 'shell'] },
  { command: 'kubectl get events --sort-by=.lastTimestamp', description: '查看最近事件', kinds: ['k8s', 'shell'] },
  { command: 'kubectl top pod', description: '查看 Pod 资源', kinds: ['k8s', 'shell'] },
  { command: 'kubectl exec -it  -- sh', description: '进入 Pod 容器', kinds: ['k8s', 'shell'] },
  { command: 'kubectl rollout status deploy/', description: '查看发布状态', kinds: ['k8s', 'shell'] },
  { command: 'git status', description: '查看 Git 状态', kinds: ['shell', 'k8s'] },
  { command: 'git log --oneline -10', description: '查看最近提交', kinds: ['shell', 'k8s'] },
  { command: 'systemctl status ', description: '查看服务状态', kinds: ['shell'] },
  { command: 'journalctl -fu ', description: '跟踪 systemd 日志', kinds: ['shell'] },
];

function complete(query = '', kind = 'shell', custom = []) {
  const normalized = query.trim().toLowerCase();
  const pool = [...COMMANDS, ...custom.map((command) => ({
    command: typeof command === 'string' ? command : command.command,
    description: typeof command === 'string' ? '自定义命令' : (command.description || '自定义命令'),
    kinds: ['shell', 'k8s'],
  }))];
  const candidates = pool
    .filter((item) => !item.kinds || item.kinds.includes(kind))
    .filter((item) => !normalized || item.command.toLowerCase().includes(normalized))
    .sort((a, b) => {
      const aStarts = a.command.toLowerCase().startsWith(normalized) ? 0 : 1;
      const bStarts = b.command.toLowerCase().startsWith(normalized) ? 0 : 1;
      return aStarts - bStarts || a.command.localeCompare(b.command);
    });
  return candidates.slice(0, 12);
}

module.exports = { COMMANDS, complete };
