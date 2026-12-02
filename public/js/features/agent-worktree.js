import { h } from '../core/dom.js';
import { agentOf, roleOf, store } from '../core/store.js';
import { api } from '../core/api.js';

export function sharedEditorWarning(role, except) {
  if (role?.canEdit !== 'all') return '';
  const editors = store.state.team.filter((a) => a.id !== except && !a.worktree && roleOf(a.role)?.canEdit === 'all');
  if (!editors.length) return '';
  return `${editors.map((a) => a.name).join(', ')} already edit${editors.length === 1 ? 's' : ''} this folder. Use separate worktrees or assign different files to avoid conflicting changes.`;
}

export function worktreeControl(id) {
  const box = h('div', 'agent-details__workspace');
  const label = h('label');
  const toggle = h('input');
  toggle.type = 'checkbox';
  label.append(toggle, document.createTextNode(' Own git worktree'));
  const folder = h('div', 'hint');
  const feedback = h('output', 'hint');
  feedback.setAttribute('aria-live', 'polite');
  box.append(label, folder, feedback);
  let pending = false;
  function update(agent) {
    if (!agent) return;
    toggle.checked = Boolean(agent.worktree);
    toggle.disabled =
      pending ||
      agent.busy ||
      agent.compacting ||
      Boolean(agent.waitingApproval) ||
      ['starting', 'switching_provider'].includes(agent.status?.availability);
    folder.textContent = agent.worktree ? agent.cwd + ' · ' + agent.worktree.branch : 'Project folder';
  }
  toggle.onchange = async () => {
    const agent = agentOf(id);
    const input = { agent: id, on: toggle.checked, conversationId: store.state.conversationId };
    pending = true;
    toggle.disabled = true;
    feedback.textContent = '';
    try {
      const warning = !input.on && sharedEditorWarning(roleOf(agent.role), id);
      if (warning && !confirm(warning + ' Return to the project folder?')) return;
      const result = await api('worktree', input);
      if (result.confirmBranch && confirm(result.message + ' Return to the project folder?'))
        await api('worktree', { ...input, confirmBranch: result.confirmBranch });
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      pending = false;
      update(agentOf(id));
    }
  };
  return { box, update };
}
