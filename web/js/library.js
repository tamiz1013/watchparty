import { api, getSocket, mediaUrl, session } from './api.js';
import { uploader } from './uploader.js';
import { h, icon, clear, toast, formatTime, formatBytes, popupMenu, prompt, confirmDialog, debounce, modal, PLAY_MARK } from './ui.js';
import { sortMedia, compareNames, progressOf, episodeLabel, invalidateLibrary } from './episodes.js';

const VIDEO_ACCEPT = 'video/*,.mkv,.avi,.wmv,.flv,.ts,.m2ts,.mpg,.mpeg,.m4v,.webm,.mov,.mp4';

let openDrawer = null;

/**
 * Our shared library. `onPlay(media)` is what the play buttons do: watch
 * together in a room, or play it yourself (`playLabel` names it).
 */
export function openLibrary({ onPlay, playLabel = 'Watch together' } = {}) {
  if (openDrawer) return openDrawer;
  let items = [];
  let folders = [];
  let folderId = null; // the folder being looked at (null = top level)
  let query = '';
  // Only moderators and admins add, rename, move or delete videos.
  const canManage = !!session.user?.canManageLibrary;
  const folderById = (id) => folders.find((f) => f.id === id);
  const childFolders = (id) => folders.filter((f) => (f.parentId || null) === id).sort((a, b) => compareNames(a.name, b.name));
  const pathTo = (id) => {
    const out = [];
    for (let f = folderById(id), i = 0; f && i < 30; f = folderById(f.parentId), i++) out.unshift(f);
    return out;
  };
  const countIn = (id) => {
    // videos in this folder and everything below it
    const ids = new Set([id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const f of folders) if (ids.has(f.parentId) && !ids.has(f.id)) ids.add(f.id), (grew = true);
    }
    return items.filter((m) => ids.has(m.folderId)).length;
  };

  const grid = h('div.media-grid');
  // Shown when the server mirrors a folder of its own (e.g. its downloads).
  const rescanBtn = h('button.btn.icon.hidden', {
    title: 'Look for new files in the server folder',
    onclick: async () => {
      rescanBtn.disabled = true;
      try {
        const r = await api('/api/media/rescan', { method: 'POST' });
        toast(r.added || r.removed ? `Found ${r.added} new, ${r.removed} removed` : 'Library is up to date', 'success', 2500);
        await load();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        rescanBtn.disabled = false;
      }
    },
  }, icon('reload'));
  if (canManage) api('/api/info').then((info) => rescanBtn.classList.toggle('hidden', !info.sharedFolder)).catch(() => {});
  const crumbs = h('div.crumbs');
  const bodyEl = h('div.drawer-body');
  const dropzone = h('div.dropzone.hidden', 'Drop videos to upload to the group');
  const uploadsEl = h('div.uploads.hidden');
  const countEl = h('span.badge.gray', '0');
  const fileInput = h('input', { type: 'file', accept: VIDEO_ACCEPT, multiple: true, style: { display: 'none' }, onchange: (e) => addFiles(e.target.files) });

  const search = h('input.input.search', {
    placeholder: 'Search the library…',
    oninput: debounce((e) => {
      query = e.target.value.trim().toLowerCase();
      render();
    }, 120),
  });

  const drawer = h(
    'div.drawer',
    h(
      'div.drawer-head',
      h('div.logo.library', { style: { width: '36px', height: '36px', borderRadius: '10px', display: 'grid', placeItems: 'center' } }, icon('library')),
      h('div.stack', { style: { gap: '0' } }, h('h2', 'Our Library ', countEl), h('div.hint', canManage ? `You look after the library${session.user?.isAdmin ? '' : ' as a moderator'}: upload, move and delete. MKV, AVI and MOV play on any device.` : 'Pick something to watch. Moderators add new videos.')),
      h('div.grow'),
      search,
      rescanBtn,
      canManage ? h('button.btn', { onclick: () => newFolder() }, icon('folderPlus'), 'New folder') : null,
      canManage ? h('button.btn.primary', { onclick: () => fileInput.click() }, icon('upload'), 'Upload') : null,
      h('button.btn.icon.ghost', { title: 'Close (Esc)', onclick: () => close() }, icon('x')),
      fileInput
    ),
    h('div', { style: { flex: '1', display: 'flex', flexDirection: 'column', minHeight: '0', position: 'relative' } }, bodyEl, dropzone),
    uploadsEl
  );
  bodyEl.append(crumbs, grid);
  const backdrop = h('div.drawer-backdrop', { onclick: () => close() });
  document.body.append(backdrop, drawer);

  // drag & drop
  let dragDepth = 0;
  drawer.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (!canManage) return;
    dragDepth++;
    dropzone.classList.remove('hidden');
  });
  drawer.addEventListener('dragleave', () => {
    if (--dragDepth <= 0) dropzone.classList.add('hidden');
  });
  drawer.addEventListener('dragover', (e) => e.preventDefault());
  drawer.addEventListener('drop', (e) => {
    e.preventDefault();
    if (!canManage) return;
    dragDepth = 0;
    dropzone.classList.add('hidden');
    addFiles(e.dataTransfer.files);
  });

  function addFiles(fileList) {
    const files = [...fileList].filter((f) => /^video\//.test(f.type) || /\.(mkv|avi|wmv|flv|ts|m2ts|mpg|mpeg|m4v|webm|mov|mp4)$/i.test(f.name));
    if (!files.length) return toast('Pick video files (mp4, mkv, mov, avi…)', 'error');
    uploader.add(files, { folderId });
    fileInput.value = '';
    const where = folderId ? ` to “${folderById(folderId)?.name}”` : '';
    toast(`Uploading ${files.length} file${files.length > 1 ? 's' : ''}${where} — you can keep watching meanwhile`, 'success');
  }

  function card(m) {
    const thumb = h('div.thumb', { style: m.hasThumb ? { backgroundImage: `url("${mediaUrl(m.id, 'thumb')}")` } : {} });
    if (m.status === 'ready') {
      if (onPlay) thumb.append(h('button.play', { title: playLabel, html: PLAY_MARK, onclick: () => play(m) }));
      if (m.duration) thumb.append(h('span.dur', formatTime(m.duration)));
      const seen = progressOf(m.id);
      if (seen?.d) thumb.append(h('div.watched', h('div', { style: { width: `${seen.done ? 100 : Math.min(100, (seen.t / seen.d) * 100)}%` } })));
      const ep = episodeLabel(m.title);
      if (ep) thumb.append(h('span.ep-badge', ep));
    } else if (m.status === 'failed') {
      thumb.append(h('div.processing', h('span.tag.bad', 'Failed'), h('span', { style: { padding: '0 12px', textAlign: 'center' } }, (m.error || '').slice(0, 120))));
    } else {
      const pct = Math.round((m.progress || 0) * 100);
      thumb.append(
        h('div.processing', h('div.spinner', { style: { width: '28px', height: '28px' } }), h('span', m.shared ? 'Reading the file…' : m.status === 'queued' ? 'Waiting to convert…' : `Converting for streaming… ${pct}%`), h('div.progress', { style: { width: '140px' } }, h('div', { style: { width: `${pct}%` } })))
      );
    }
    const menu = [];
    if (canManage) menu.push({ label: 'Rename', icon: 'edit', onClick: () => rename(m) }, { label: 'Move to folder…', icon: 'move', onClick: () => moveMedia(m) });
    if (canManage) menu.push({ label: 'Add subtitles (.srt / .vtt)', icon: 'subtitles', onClick: () => addSubtitles(m) }, '-', { label: m.shared ? 'Remove from library' : 'Delete from library', icon: 'trash', danger: true, onClick: () => remove(m) });
    const meta = [m.height ? `${m.height}p` : null, m.size ? formatBytes(m.size) : null].filter(Boolean).join(' · ');
    return h(
      'div.media-card',
      thumb,
      h(
        'div.info',
        h('div.t', { title: m.title }, m.title),
        h('div.s', m.uploader ? `by ${m.uploader.displayName}` : m.shared ? 'On the server' : 'Imported', meta && h('span', '·'), meta, m.height >= 2000 && h('span.tag.src', '4K'), m.hasSubtitles && h('span.tag', 'CC')),
        h(
          'div.actions',
          m.status === 'ready' && onPlay ? h('button.btn.sm.primary', { onclick: () => play(m) }, icon('play'), playLabel) : null,
          h('div.grow'),
          menu.length ? h('button.btn.sm.icon.ghost', { title: 'More', onclick: (e) => popupMenu(e.currentTarget, menu) }, icon('more')) : null
        )
      )
    );
  }

  function folderCard(f) {
    const n = countIn(f.id);
    // The first episode's picture as the folder's cover.
    const first = sortMedia(items.filter((m) => m.folderId === f.id && m.hasThumb))[0];
    const subs = childFolders(f.id).length;
    return h(
      'div.folder-card',
      {
        onclick: () => openFolder(f.id),
        ondragover: (e) => canManage && e.dataTransfer.types.includes('text/x-media') && (e.preventDefault(), e.currentTarget.classList.add('drop')),
        ondragleave: (e) => e.currentTarget.classList.remove('drop'),
        ondrop: (e) => {
          const id = e.dataTransfer.getData('text/x-media');
          e.currentTarget.classList.remove('drop');
          if (!id) return;
          e.preventDefault();
          e.stopPropagation();
          setFolder(id, f.id);
        },
      },
      first ? h('div.folder-icon.cover', { style: { backgroundImage: `url("${mediaUrl(first.id, 'thumb')}")` } }, icon('folder')) : h('div.folder-icon', icon('folder')),
      h('div.info', h('div.t', { title: f.name }, f.name), h('div.s', [n ? `${n} video${n > 1 ? 's' : ''}` : 'Empty', subs ? ` · ${subs} folder${subs > 1 ? 's' : ''}` : ''].join(''))),
      canManage
        ? h(
            'button.btn.sm.icon.ghost',
            {
              title: 'Folder options',
              onclick: (e) => {
                e.stopPropagation();
                popupMenu(e.currentTarget, [
                  { label: 'Rename folder', icon: 'edit', onClick: () => renameFolder(f) },
                  { label: 'Move folder…', icon: 'move', onClick: () => moveFolder(f) },
                  '-',
                  { label: 'Delete folder (keeps videos)', icon: 'trash', danger: true, onClick: () => deleteFolder(f) },
                ]);
              },
            },
            icon('more')
          )
        : null
    );
  }

  function renderCrumbs() {
    if (query) return clear(crumbs, h('span.crumb.on', `Search results for “${query}”`));
    const trail = pathTo(folderId);
    const parts = [h('button.crumb' + (folderId ? '' : '.on'), { onclick: () => openFolder(null) }, icon('home'), 'All videos')];
    for (const f of trail) parts.push(h('span.sep', '›'), h('button.crumb' + (f.id === folderId ? '.on' : ''), { onclick: () => openFolder(f.id) }, f.name));
    clear(crumbs, parts);
    crumbs.querySelectorAll('button.crumb').forEach((el, i) => {
      const target = i === 0 ? null : trail[i - 1].id;
      el.ondragover = (e) => canManage && e.dataTransfer.types.includes('text/x-media') && e.preventDefault();
      el.ondrop = (e) => {
        const id = e.dataTransfer.getData('text/x-media');
        if (id) (e.preventDefault(), setFolder(id, target));
      };
    });
  }

  function openFolder(id) {
    folderId = id && folderById(id) ? id : null;
    render();
  }

  function render() {
    if (folderId && !folderById(folderId)) folderId = null;
    renderCrumbs();
    // Searching looks through every folder; otherwise show this folder only.
    const shown = sortMedia(query ? items.filter((m) => m.title.toLowerCase().includes(query)) : items.filter((m) => (m.folderId || null) === folderId));
    const subFolders = query ? folders.filter((f) => f.name.toLowerCase().includes(query)).sort((a, b) => compareNames(a.name, b.name)) : childFolders(folderId);
    countEl.textContent = String(items.length);
    if (!items.length && !folders.length) {
      clear(
        grid,
        h(
          'div.empty',
          { style: { gridColumn: '1 / -1' } },
          h('div.big', '🎞️'),
          h('h3', 'The library is empty'),
          h('p', canManage ? 'Upload a movie or an episode and everyone can watch it together.' : 'A moderator or the admin adds videos here. Check back soon.'),
          canManage ? h('button.btn.primary.lg', { onclick: () => fileInput.click() }, icon('upload'), 'Upload a video') : null
        )
      );
      return;
    }
    const cards = [...subFolders.map(folderCard), ...shown.map((m) => {
      const el = card(m);
      if (canManage) {
        el.draggable = true;
        el.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/x-media', m.id));
      }
      return el;
    })];
    if (cards.length) return clear(grid, cards);
    clear(
      grid,
      h(
        'div.empty',
        { style: { gridColumn: '1 / -1' } },
        query ? 'Nothing matches your search.' : [h('div.big', '📁'), h('h3', 'This folder is empty'), canManage ? h('p', 'Upload videos here, or drag videos onto a folder to move them.') : null, canManage ? h('button.btn.primary', { onclick: () => fileInput.click() }, icon('upload'), 'Upload here') : null]
      )
    );
  }

  function renderUploads() {
    const list = uploader.items;
    uploadsEl.classList.toggle('hidden', !list.length);
    clear(
      uploadsEl,
      list.map((it) => {
        const pct = it.size ? (it.sent / it.size) * 100 : 0;
        const eta = it.speed ? Math.round((it.size - it.sent) / it.speed) : null;
        const status =
          it.status === 'done'
            ? 'Uploaded — converting on the server'
            : it.status === 'failed'
              ? it.error
              : it.status === 'waiting'
                ? 'Waiting…'
                : it.error || `${it.lan ? '⚡ Local network · ' : ''}${formatBytes(it.sent)} of ${formatBytes(it.size)}${it.speed ? ` · ${formatBytes(it.speed)}/s` : ''}${eta ? ` · ${formatTime(eta)} left` : ''}`;
        return h(
          'div.upload-item',
          h('div', h('div.name', it.name, it.folderId && folderById(it.folderId) ? h('span.dim', `  → ${folderById(it.folderId).name}`) : null), h('div.meta', status)),
          h(
            'div.row',
            it.status === 'failed' ? h('button.btn.sm', { onclick: () => uploader.retry(it) }, 'Retry') : null,
            it.status !== 'done' ? h('button.btn.sm.ghost', { onclick: () => uploader.cancel(it) }, 'Cancel') : h('span.tag.ok', 'Done')
          ),
          h('div.progress', h('div', { style: { width: `${pct}%`, background: it.status === 'failed' ? 'var(--danger)' : '' } }))
        );
      })
    );
  }

  async function loadFolders() {
    try {
      folders = (await api('/api/folders')).items;
      render();
    } catch {
      /* older server without folders */
    }
  }

  async function load() {
    try {
      const [media] = await Promise.all([api('/api/media'), loadFolders()]);
      items = media.items;
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function play(m) {
    onPlay?.(m);
    close();
  }

  async function newFolder() {
    const where = folderId ? ` inside “${folderById(folderId)?.name}”` : '';
    const name = await prompt({ title: 'New folder', description: `Group videos by series, season or genre${where}.`, label: 'Folder name', placeholder: 'e.g. Breaking Bad · Season 1', confirm: 'Create folder' });
    if (!name) return;
    try {
      const { item } = await api('/api/folders', { method: 'POST', body: { name, parentId: folderId } });
      folders.push(item);
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function renameFolder(f) {
    const name = await prompt({ title: 'Rename folder', label: 'Folder name', value: f.name });
    if (!name) return;
    api(`/api/folders/${f.id}`, { method: 'PATCH', body: { name } }).then(loadFolders).catch((err) => toast(err.message, 'error'));
  }

  async function deleteFolder(f) {
    const parent = f.parentId ? `“${folderById(f.parentId)?.name}”` : 'the top level';
    if (!(await confirmDialog({ title: `Delete folder “${f.name}”?`, description: `Its videos and sub-folders are kept and moved to ${parent}.`, confirm: 'Delete folder', danger: true }))) return;
    try {
      await api(`/api/folders/${f.id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  /** Ask for a destination folder. Resolves to undefined when cancelled. */
  function pickFolder(title, exclude = null) {
    const blocked = new Set();
    if (exclude) {
      blocked.add(exclude);
      for (let grew = true; grew; ) {
        grew = false;
        for (const f of folders) if (blocked.has(f.parentId) && !blocked.has(f.id)) blocked.add(f.id), (grew = true);
      }
    }
    const label = (f) => pathTo(f.id).map((x) => x.name).join(' › ');
    const options = folders.filter((f) => !blocked.has(f.id)).sort((a, b) => label(a).localeCompare(label(b)));
    const select = h('select.input', h('option', { value: '' }, 'All videos (top level)'), options.map((f) => h('option', { value: f.id }, label(f))));
    return new Promise((resolve) =>
      modal({
        title,
        body: h('div.field', h('label', 'Folder'), select),
        actions: [
          { label: 'Cancel', value: undefined },
          { label: 'Move', kind: 'primary', submit: true, onClick: (close) => close(select.value || null) },
        ],
        onClose: (v) => resolve(v === null || typeof v === 'string' ? v : undefined),
      })
    );
  }

  async function setFolder(mediaId, target) {
    const m = items.find((x) => x.id === mediaId);
    if (!m || (m.folderId || null) === target) return;
    try {
      await api(`/api/media/${mediaId}`, { method: 'PATCH', body: { folderId: target } });
      m.folderId = target;
      render();
      toast(`Moved to ${target ? folderById(target)?.name : 'All videos'}`, 'success', 2000);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function moveMedia(m) {
    const target = await pickFolder(`Move “${m.title}”`);
    if (target !== undefined) setFolder(m.id, target);
  }

  async function moveFolder(f) {
    const target = await pickFolder(`Move folder “${f.name}”`, f.id);
    if (target === undefined) return;
    api(`/api/folders/${f.id}`, { method: 'PATCH', body: { parentId: target } }).then(loadFolders).catch((err) => toast(err.message, 'error'));
  }

  async function rename(m) {
    const title = await prompt({ title: 'Rename video', label: 'Title', value: m.title });
    if (!title) return;
    try {
      await api(`/api/media/${m.id}`, { method: 'PATCH', body: { title } });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function addSubtitles(m) {
    const input = h('input', {
      type: 'file',
      accept: '.srt,.vtt',
      onchange: async () => {
        const file = input.files[0];
        if (!file) return;
        try {
          await api(`/api/media/${m.id}/subtitles`, { method: 'PUT', body: await file.text(), headers: { 'Content-Type': 'text/plain' } });
          toast('Subtitles added', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    });
    input.click();
  }

  async function remove(m) {
    const ask = m.shared
      ? { title: `Remove “${m.title}” from the library?`, description: 'Nobody will see it in the library any more. The file itself stays in the server’s folder.', confirm: 'Remove', danger: true }
      : { title: `Delete “${m.title}”?`, description: 'It will be removed from the server for everyone. This cannot be undone.', confirm: 'Delete', danger: true };
    if (!(await confirmDialog(ask))) return;
    try {
      await api(`/api/media/${m.id}`, { method: 'DELETE' });
      toast(m.shared ? 'Removed from the library' : 'Deleted', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  const socket = getSocket();
  const onUpdated = (m) => {
    if (!m) return;
    invalidateLibrary();
    const i = items.findIndex((x) => x.id === m.id);
    if (i >= 0) items[i] = m;
    else items.unshift(m);
    render();
  };
  const onDeleted = ({ id }) => {
    invalidateLibrary();
    items = items.filter((m) => m.id !== id);
    render();
  };
  socket?.on('media:updated', onUpdated);
  socket?.on('media:deleted', onDeleted);
  socket?.on('folders:updated', loadFolders);
  uploader.addEventListener('change', renderUploads);
  const onKey = (e) => {
    if (e.key === 'Escape' && !document.querySelector('.modal-backdrop')) close();
  };
  document.addEventListener('keydown', onKey);
  // Made (or no longer) a moderator while the library is open: rebuild it.
  const onRole = () => {
    close();
    openLibrary({ onPlay, playLabel });
  };
  window.addEventListener('role-changed', onRole);

  function close() {
    window.removeEventListener('role-changed', onRole);
    socket?.off('media:updated', onUpdated);
    socket?.off('media:deleted', onDeleted);
    socket?.off('folders:updated', loadFolders);
    uploader.removeEventListener('change', renderUploads);
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
    drawer.remove();
    openDrawer = null;
  }

  renderUploads();
  load();
  openDrawer = { close };
  return openDrawer;
}
