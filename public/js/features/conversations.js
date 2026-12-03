// Conversations dialog: restore, remove or start a conversation.
import { teamOptions } from './teams.js';
import { $, closeDialog, h } from '../core/dom.js';
import { roleOf, store } from '../core/store.js';
import { api } from '../core/api.js';
let emptyScreen = false;
let requested = null;
function hasWork() {
  const state = store.state;
  return Boolean(
    state?.pendingWork?.length || state?.tasks?.length || state?.team?.some((a) => a.busy || a.compacting || a.waitingApproval),
  );
}
function openEmptyScreen() {
  if (emptyScreen && !$('setupDialog').open && !$('convDialog').open && !$('folderRequestDialog').open) void showConversations();
}
$('setupDialog').addEventListener('close', openEmptyScreen);
export function onConversationState(state) {
  const empty = state.conversationId === null;
  if (empty !== emptyScreen) {
    emptyScreen = empty;
    for (const el of document.querySelectorAll('#workspacePanel,.composer,.conversation-bar,#toggleControls')) el.inert = empty;
    $('conversationStart').querySelector('p').textContent = empty
      ? 'Open Conversations to choose a project or restore earlier work.'
      : 'Send a task to your team, or use @Name to address one agent.';
    if (empty) openEmptyScreen();
  }
  if (requested) $('folderRequestWarning').hidden = !hasWork();
}
export function showFolderRequest(request) {
  requested = { ...request, conversationId: store.state?.conversationId ?? null };
  $('requestedFolderPath').textContent = request.folder;
  $('folderRequestWarning').hidden = !hasWork();
  $('folderRequestError').textContent = '';
  if (!$('folderRequestDialog').open) $('folderRequestDialog').showModal();
}
async function answerFolder(accept) {
  const item = requested;
  if (!item) return;
  const cancel = $('cancelFolderRequest'),
    open = $('acceptFolderRequest');
  cancel.disabled = open.disabled = true;
  try {
    if (accept) await api('new', { folderRequestId: item.id, workDir: item.folder, conversationId: item.conversationId });
    else await api('dismissFolder', { requestId: item.id });
    if (requested === item) {
      requested = null;
      $('folderRequestDialog').close();
      if (accept && $('convDialog').open) $('convDialog').close();
      else if (!accept) openEmptyScreen();
    }
  } catch (error) {
    $('folderRequestError').textContent = error.message;
    if (!accept) {
      requested = null;
      $('folderRequestDialog').close();
      openEmptyScreen();
    }
  } finally {
    cancel.disabled = open.disabled = false;
  }
}
$('cancelFolderRequest').onclick = () => answerFolder(false);
$('acceptFolderRequest').onclick = () => answerFolder(true);
$('folderRequestDialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  if (!$('cancelFolderRequest').disabled) void answerFolder(false);
});
function notice(message) {
  $('convNotice').textContent = message || '';
  $('convNotice').hidden = !message;
}
$('browseWorkDir').onclick = async () => {
  const button = $('browseWorkDir');
  button.disabled = true;
  try {
    const { folder } = await api('chooseFolder');
    if (folder) $('newWorkDir').value = folder;
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
};
$('recentFolders').onchange = () => {
  if ($('recentFolders').value) $('newWorkDir').value = $('recentFolders').value;
};
export async function showConversations() {
  const list = $('convList');
  list.textContent = 'Loading…';
  $('newWorkDir').value = store.state?.workDir || '';
  notice(store.state?.startupNotice);
  $('browseWorkDir').hidden = !store.catalog.canBrowseFolders;
  if (!$('convDialog').open) $('convDialog').showModal();
  try {
    const [{ current, conversations, recentFolders = [] }, teams] = await Promise.all([api('conversations'), api('teams')]);
    teamOptions(teams, $('newTeam'));
    $('recentFolders').replaceChildren(
      new Option('Choose a recent folder', ''),
      ...recentFolders.map((folder) => new Option(folder, folder)),
    );
    $('recentFolderField').hidden = !recentFolders.length;
    list.textContent = '';
    if (!conversations.length) list.appendChild(h('div', 'hint', 'No earlier conversations yet.'));
    for (const c of conversations) {
      const row = h('div', `conv${c.id === current ? ' current' : ''}`);
      const info = h('div', 'info');
      info.appendChild(h('div', 'title', c.title || '(no message)'));
      const when = c.lastAt ? new Date(c.lastAt).toLocaleString() : '';
      const team = (c.team || []).map((a) => `${a.name} (${roleOf(a.role)?.name || a.role})`).join(', ');
      const count = `${c.userMessages} ${c.userMessages === 1 ? 'message' : 'messages'}`;
      info.appendChild(h('div', 'meta', [when, c.workDir, count].filter(Boolean).join(' · ')));
      if (team) info.appendChild(h('div', 'meta', team));
      row.appendChild(info);
      if (c.id === current) row.appendChild(h('span', 'pill', 'open now'));
      else {
        const b = h('button', 'btn', 'Restore');
        b.onclick = async () => {
          if (
            store.state &&
            store.state.team.some((a) => a.busy) &&
            !confirm('An agent is still working. Stop it and switch conversation?')
          )
            return;
          b.disabled = true;
          b.textContent = 'Restoring…';
          try {
            await api('restore', { id: c.id });
            closeDialog('convDialog');
          } catch (e) {
            notice(`Restore failed: ${e.message}`);
            b.disabled = false;
            b.textContent = 'Restore';
          }
        };
        const rm = h('button', 'danger', 'Remove');
        rm.title = 'Take this conversation off the list (its log is moved to logs\\.removed, not deleted)';
        rm.onclick = async () => {
          if (!confirm(`Remove "${c.title.slice(0, 60)}" from the list?`)) return;
          try {
            await api('remove', { id: c.id });
            row.remove();
          } catch (e) {
            alert(e.message);
          }
        };
        const actions = h('div', 'conv-actions');
        actions.append(b, rm);
        row.appendChild(actions);
      }
      list.appendChild(row);
    }
  } catch (e) {
    list.textContent = `Could not load conversations: ${e.message}`;
  }
}

$('openConversations').onclick = showConversations;
$('newConversation').onclick = async () => {
  if (store.state && store.state.team.some((a) => a.busy) && !confirm('An agent is still working. Stop it and start a new conversation?'))
    return;
  try {
    await api('new', { workDir: $('newWorkDir').value.trim(), teamName: $('newTeam').value });
    closeDialog('convDialog');
  } catch (e) {
    alert(e.message);
  }
};
