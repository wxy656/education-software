import { formatUnitBadge } from './workspace-labels.js';

export function updateWorkspaceNav(overview) {
  const badge = document.getElementById('workspaceUnit');
  badge.textContent = formatUnitBadge(overview);
  badge.hidden = !badge.textContent;
}

if (document.querySelector('script[src="/workspace-nav.js"]')) {
  fetch('/api/workspace/overview')
    .then(response => response.ok ? response.json() : null)
    .then(updateWorkspaceNav)
    .catch(() => {});
}
