import { api, getSocket, mediaUrl, session } from './api.js';
import { uploader } from './uploader.js';
import { h, icon, clear, toast, formatTime, formatBytes, popupMenu, prompt, confirmDialog, debounce, PLAY_MARK } from './ui.js';

const VIDEO_ACCEPT = 'video/*,.mkv,.avi,.wmv,.flv,.ts,.m2ts,.mpg,.mpeg,.m4v,.webm,.mov,.mp4';

let openDrawer = null;

/** Our shared library: everyone's uploads, ready to watch together. */
export function openLibrary({ onPlay } = {}) {
  if (openDrawer) return openDrawer;
  let items = [];
  let query = '';

  const grid = h('div.media-grid');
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
      h('div.stack', { style: { gap: '0' } }, h('h2', 'Our Library ', countEl), h('div.hint', 'Anyone can upload — everyone can watch. MKV, AVI, MOV are converted automatically.')),
      h('div.grow'),
      search,
      h('button.btn.primary', { onclick: () => fileInput.click() }, icon('upload'), 'Upload'),
      h('button.btn.icon.ghost', { title: 'Close (Esc)', onclick: () => close() }, icon('x')),
      fileInput
    ),
    h('div', { style: { flex: '1', display: 'flex', flexDirection: 'column', minHeight: '0', position: 'relative' } }, bodyEl, dropzone),
    uploadsEl
  );
  bodyEl.append(grid);
  const backdrop = h('div.drawer-backdrop', { onclick: () => close() });
  document.body.append(backdrop, drawer);

  // drag & drop
  let dragDepth = 0;
  drawer.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    dropzone.classList.remove('hidden');
  });
  drawer.addEventListener('dragleave', () => {
    if (--dragDepth <= 0) dropzone.classList.add('hidden');
  });
  drawer.addEventListener('dragover', (e) => e.preventDefault());
  drawer.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropzone.classList.add('hidden');
    addFiles(e.dataTransfer.files);
  });

  function addFiles(fileList) {
    const files = [...fileList].filter((f) => /^video\//.test(f.type) || /\.(mkv|avi|wmv|flv|ts|m2ts|mpg|mpeg|m4v|webm|mov|mp4)$/i.test(f.name));
    if (!files.length) return toast('Pick video files (mp4, mkv, mov, avi…)', 'error');
    uploader.add(files);
    fileInput.value = '';
    toast(`Uploading ${files.length} file${files.length > 1 ? 's' : ''} — you can keep watching meanwhile`, 'success');
  }

  function card(m) {
    const thumb = h('div.thumb', { style: m.hasThumb ? { backgroundImage: `url("${mediaUrl(m.id, 'thumb')}")` } : {} });
    if (m.status === 'ready') {
      if (onPlay) thumb.append(h('button.play', { title: 'Watch together', html: PLAY_MARK, onclick: () => play(m) }));
      if (m.duration) thumb.append(h('span.dur', formatTime(m.duration)));
    } else if (m.status === 'failed') {
      thumb.append(h('div.processing', h('span.tag.bad', 'Failed'), h('span', { style: { padding: '0 12px', textAlign: 'center' } }, (m.error || '').slice(0, 120))));
    } else {
      const pct = Math.round((m.progress || 0) * 100);
      thumb.append(
        h('div.processing', h('div.spinner', { style: { width: '28px', height: '28px' } }), h('span', m.status === 'queued' ? 'Waiting to convert…' : `Converting for streaming… ${pct}%`), h('div.progress', { style: { width: '140px' } }, h('div', { style: { width: `${pct}%` } })))
      );
    }
    const canEdit = session.user?.isAdmin || m.uploader?.id === session.user?.id;
    const meta = [m.height ? `${m.height}p` : null, m.size ? formatBytes(m.size) : null].filter(Boolean).join(' · ');
    return h(
      'div.media-card',
      thumb,
      h(
        'div.info',
        h('div.t', { title: m.title }, m.title),
        h('div.s', m.uploader ? `by ${m.uploader.displayName}` : 'Imported', meta && h('span', '·'), meta, m.hasSubtitles && h('span.tag', 'CC')),
        h(
          'div.actions',
          m.status === 'ready' && onPlay ? h('button.btn.sm.primary', { onclick: () => play(m) }, icon('play'), 'Watch together') : null,
          h('div.grow'),
          canEdit
            ? h(
                'button.btn.sm.icon.ghost',
                {
                  title: 'More',
                  onclick: (e) =>
                    popupMenu(e.currentTarget, [
                      { label: 'Rename', icon: 'edit', onClick: () => rename(m) },
                      { label: 'Add subtitles (.srt / .vtt)', icon: 'subtitles', onClick: () => addSubtitles(m) },
                      '-',
                      { label: 'Delete from library', icon: 'trash', danger: true, onClick: () => remove(m) },
                    ]),
                },
                icon('more')
              )
            : null
        )
      )
    );
  }

  function render() {
    const shown = items.filter((m) => !query || m.title.toLowerCase().includes(query));
    countEl.textContent = String(items.length);
    if (!items.length) {
      clear(
        grid,
        h(
          'div.empty',
          { style: { gridColumn: '1 / -1' } },
          h('div.big', '🎞️'),
          h('h3', 'The library is empty'),
          h('p', 'Upload a movie or an episode and everyone in the group can watch it together.'),
          h('button.btn.primary.lg', { onclick: () => fileInput.click() }, icon('upload'), 'Upload a video')
        )
      );
      return;
    }
    clear(grid, shown.length ? shown.map(card) : h('div.empty', { style: { gridColumn: '1 / -1' } }, 'Nothing matches your search.'));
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
                : it.error || `${formatBytes(it.sent)} of ${formatBytes(it.size)}${it.speed ? ` · ${formatBytes(it.speed)}/s` : ''}${eta ? ` · ${formatTime(eta)} left` : ''}`;
        return h(
          'div.upload-item',
          h('div', h('div.name', it.name), h('div.meta', status)),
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

  async function load() {
    try {
      items = (await api('/api/media')).items;
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function play(m) {
    onPlay?.(m);
    close();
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
    if (!(await confirmDialog({ title: `Delete “${m.title}”?`, description: 'It will be removed from the server for everyone. This cannot be undone.', confirm: 'Delete', danger: true }))) return;
    try {
      await api(`/api/media/${m.id}`, { method: 'DELETE' });
      toast('Deleted', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  const socket = getSocket();
  const onUpdated = (m) => {
    if (!m) return;
    const i = items.findIndex((x) => x.id === m.id);
    if (i >= 0) items[i] = m;
    else items.unshift(m);
    render();
  };
  const onDeleted = ({ id }) => {
    items = items.filter((m) => m.id !== id);
    render();
  };
  socket?.on('media:updated', onUpdated);
  socket?.on('media:deleted', onDeleted);
  uploader.addEventListener('change', renderUploads);
  const onKey = (e) => {
    if (e.key === 'Escape' && !document.querySelector('.modal-backdrop')) close();
  };
  document.addEventListener('keydown', onKey);

  function close() {
    socket?.off('media:updated', onUpdated);
    socket?.off('media:deleted', onDeleted);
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
