import { api, session, IS_WEB, DOWNLOAD_URL } from '../api.js';
import { h, icon, modal, toast, copyText, confirmDialog } from '../ui.js';
import { updatesSection } from '../updates.js';

export async function openSettings({ onSignOut, onProfileChange }) {
  const info = (await window.desktop?.info?.()) || {};
  const nameInput = h('input.input', { value: session.user?.displayName || '', maxlength: 32 });

  let inviteBox = null;
  if (session.user?.isAdmin) {
    inviteBox = h('div.code-box', h('span', 'Loading…'));
    api('/api/auth/invite')
      .then(({ inviteCode }) => {
        const message = inviteMessage(inviteCode);
        inviteBox.replaceChildren(
          h('span', inviteCode),
          h('button.btn.sm', { type: 'button', onclick: () => copyText(inviteCode, 'Invite code copied') }, icon('copy'), 'Code'),
          h('button.btn.sm.primary', { type: 'button', onclick: () => copyText(message, 'Invite message copied — paste it to your friends') }, icon('share'), 'Invite message')
        );
      })
      .catch(() => inviteBox.replaceChildren(h('span', 'Could not load the invite code')));
  }

  const wv = info.widevine?.status;
  const isGuest = !!session.user?.isGuest;
  const body = h(
    'div',
    h(
      'section',
      h('h4', 'Profile'),
      h(
        'div.row',
        h('div.field.grow', h('label', 'Display name'), nameInput),
        h(
          'button.btn',
          {
            type: 'button',
            style: { alignSelf: 'flex-end', height: '42px' },
            onclick: async () => {
              try {
                const { user } = await api('/api/auth/me', { method: 'PATCH', body: { displayName: nameInput.value } });
                session.user = user;
                session.save();
                onProfileChange?.();
                toast('Saved — rejoin the room for others to see the new name', 'success');
              } catch (err) {
                toast(err.message, 'error');
              }
            },
          },
          'Save'
        )
      ),
      h('p.hint', { style: { margin: '8px 0 0' } }, isGuest ? 'You joined as a guest. Ask a friend for an invite code to get a full account.' : `Signed in as @${session.user?.username}${session.user?.isAdmin ? ' · admin' : ''}`)
    ),
    isGuest ? null : h(
      'section',
      h('h4', 'Invite friends'),
      h('div.code-box', h('span', session.server), h('button.btn.sm', { type: 'button', onclick: () => copyText(session.server, 'Server address copied') }, icon('copy'), 'Copy')),
      inviteBox ? h('div', { style: { marginTop: '8px' } }, inviteBox) : h('p.hint', 'Ask the admin for the invite code to give to new friends.')
    ),
    IS_WEB
      ? h('section', h('h4', 'Desktop app'), h('p.hint', { style: { marginTop: 0 } }, 'You are using WatchParty in the browser. Our Library and YouTube work here; Netflix needs the desktop app.'), h('a.btn', { href: DOWNLOAD_URL, target: '_blank', rel: 'noopener' }, icon('upload'), 'Get the desktop app'))
      : h(
      'section',
      h('h4', 'Streaming accounts'),
      h('p.hint', { style: { marginTop: 0 } }, 'Netflix and YouTube logins are stored only on this Mac, inside WatchParty.'),
      h(
        'button.btn.danger',
        {
          type: 'button',
          onclick: async () => {
            if (!(await confirmDialog({ title: 'Sign out of Netflix & YouTube?', description: 'This clears all streaming logins and cookies stored in WatchParty on this computer.', confirm: 'Sign out', danger: true }))) return;
            await window.desktop?.clearStreamingData?.();
            toast('Streaming logins cleared', 'success');
          },
        },
        'Sign out of streaming sites'
      )
    ),
    IS_WEB ? null : h('section', h('h4', 'Updates'), updatesSection()),
    IS_WEB ? null : h(
      'section',
      h('h4', 'About'),
      h(
        'dl.kv',
        h('dt', 'Version'),
        h('dd', info.version || '—'),
        h('dt', 'Engine'),
        h('dd', `Electron ${info.electron || '?'} · Chrome ${info.chrome || '?'}`),
        h('dt', 'Netflix DRM'),
        h('dd', h(`span.tag.${wv === 'ready' ? 'ok' : wv === 'error' ? 'bad' : 'warn'}`, wv === 'ready' ? 'Widevine ready' : wv === 'error' ? 'Widevine error' : 'Not available'))
      )
    )
  );

  modal({
    title: 'Settings',
    wide: true,
    body,
    actions: [
      {
        label: 'Sign out',
        kind: 'danger',
        onClick: (close) => {
          close();
          onSignOut();
        },
      },
      { label: 'Done', kind: 'primary', submit: true },
    ],
  });
}

export function inviteMessage(inviteCode) {
  return [
    '🎬 Join our WatchParty!',
    '',
    `Quickest: open ${session.server} in your browser (our videos + YouTube).`,
    '',
    `For Netflix too, get the app: ${DOWNLOAD_URL}`,
    '   On Mac: drag it to Applications. First launch: right-click the app → Open.',
    `   Server: ${session.server}`,
    '',
    `Choose "Create account" and use the invite code: ${inviteCode}`,
    '',
    'Then join a room: we watch together in sync, with chat and voice.',
  ].join('\n');
}
