import { api, session } from '../api.js';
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
      h('p.hint', { style: { margin: '8px 0 0' } }, `Signed in as @${session.user?.username}${session.user?.isAdmin ? ' · admin' : ''}`)
    ),
    h(
      'section',
      h('h4', 'Invite friends'),
      h('div.code-box', h('span', session.server), h('button.btn.sm', { type: 'button', onclick: () => copyText(session.server, 'Server address copied') }, icon('copy'), 'Copy')),
      inviteBox ? h('div', { style: { marginTop: '8px' } }, inviteBox) : h('p.hint', 'Ask the admin for the invite code to give to new friends.')
    ),
    h(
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
    h('section', h('h4', 'Updates'), updatesSection()),
    h(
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
    '1. Install the WatchParty app (I will send you the file).',
    '   On Mac: drag it to Applications. First launch: right-click the app → Open.',
    `2. Server: ${session.server}`,
    `3. Choose "Create account" and use the invite code: ${inviteCode}`,
    '',
    'Then join a room and we can watch Netflix, YouTube and our own videos together with voice chat.',
  ].join('\n');
}
