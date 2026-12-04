import { api, session } from '../api.js';
import { h, icon, modal, toast, copyText } from '../ui.js';
import { openAudioSettings, audioPrefs, canChooseOutput } from '../devices.js';

export async function openSettings({ onSignOut, onProfileChange }) {
  // The address to give friends: the public one when the server has it.
  const info = await api('/api/info').catch(() => ({}));
  const address = info.publicUrl || session.server;
  const nameInput = h('input.input', { value: session.user?.displayName || '', maxlength: 32 });

  let inviteBox = null;
  if (session.user?.isAdmin) {
    inviteBox = h('div.code-box', h('span', 'Loading…'));
    api('/api/auth/invite')
      .then(({ inviteCode }) => {
        const message = inviteMessage(inviteCode, address);
        inviteBox.replaceChildren(
          h('span', inviteCode),
          h('button.btn.sm', { type: 'button', onclick: () => copyText(inviteCode, 'Invite code copied') }, icon('copy'), 'Code'),
          h('button.btn.sm.primary', { type: 'button', onclick: () => copyText(message, 'Invite message copied — paste it to your friends') }, icon('share'), 'Invite message')
        );
      })
      .catch(() => inviteBox.replaceChildren(h('span', 'Could not load the invite code')));
  }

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
    h(
      'section',
      h('h4', 'Audio'),
      h(
        'div.row',
        h('p.hint.grow', { style: { margin: 0 } }, audioPrefs.micId || audioPrefs.voiceOutId || audioPrefs.movieOutId ? 'You picked your own microphone or speakers on this device.' : canChooseOutput ? 'Using the system default microphone and speakers.' : 'Using the system default microphone. Sound plays through your device’s output.'),
        h('button.btn', { type: 'button', onclick: () => (dialog.close(), openAudioSettings()) }, icon('mic'), 'Microphone & speakers')
      )
    ),
    isGuest ? null : h(
      'section',
      h('h4', 'Invite friends'),
      h('div.code-box', h('span', address), h('button.btn.sm', { type: 'button', onclick: () => copyText(address, 'Address copied') }, icon('copy'), 'Copy')),
      inviteBox ? h('div', { style: { marginTop: '8px' } }, inviteBox) : h('p.hint', 'Ask the admin for the invite code to give to new friends.')
    )
  );

  const dialog = modal({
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

export function inviteMessage(inviteCode, address = session.server) {
  return [
    '🎬 Join our WatchParty!',
    '',
    `Open ${address} in your browser (phone or computer, nothing to install).`,
    '',
    `Choose "Create account" and use the invite code: ${inviteCode}`,
    '',
    'Then join a room: we watch together in sync, with chat and voice.',
  ].join('\n');
}
