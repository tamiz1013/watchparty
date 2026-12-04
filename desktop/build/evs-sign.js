// electron-builder afterPack hook: Widevine VMP signing via castLabs EVS.
//
// Netflix only plays in builds whose Widevine CDM host is "VMP signed".
// castLabs signs it for free:  https://github.com/castlabs/electron-releases/wiki/EVS
//
//   python3 -m pip install --upgrade castlabs-evs
//   python3 -m castlabs_evs.account signup     # once
//
// On macOS VMP signing must happen BEFORE Apple code signing, which is why
// this runs in afterPack. If EVS is not set up the build still succeeds
// (YouTube, YouTube Music and the library work), with a loud warning —
// unless EVS_REQUIRED=1, which makes it fail instead.
'use strict';
const { execFileSync } = require('node:child_process');

exports.default = async function evsSign(context) {
  const required = process.env.EVS_REQUIRED === '1';
  const python = process.env.PYTHON || 'python3';
  try {
    execFileSync(python, ['-m', 'castlabs_evs.vmp', 'sign-pkg', context.appOutDir], { stdio: 'inherit' });
    console.log('  • Widevine VMP signature applied (Netflix ready)');
  } catch (err) {
    const msg = [
      '',
      '  ⚠  Widevine VMP signing skipped — Netflix will refuse to play in this build.',
      '     Set it up once:  python3 -m pip install castlabs-evs && python3 -m castlabs_evs.account signup',
      '     then rebuild.  (YouTube, YouTube Music and your library work without it.)',
      '',
    ].join('\n');
    if (required) throw new Error(msg);
    console.warn(msg);
  }
};
